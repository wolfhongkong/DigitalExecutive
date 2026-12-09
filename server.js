import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createStore, InputError } from './lib/store.js';
import { createLocks } from './lib/concurrency.js';
import { createRouter, HANDLED, ndjsonStream, readJson } from './lib/http.js';
import { isMediaFile } from './lib/media.js';
import { providerConfig } from './lib/provider.js';
import { fingerprintRecording, voiceFingerprintConfig } from './lib/voice-fingerprints.js';
import { dreamingConcurrency } from './lib/dreaming.js';
import { extractGeneralKnowledge } from './lib/general-knowledge.js';
import { extractChatMemories, chatMemoryEnabled } from './lib/chat-memory.js';
import { semanticSearchConfig } from './lib/embeddings.js';
import { authConfig, createAuth } from './lib/auth.js';
import { createWikiBuilder } from './lib/company-wiki.js';
import { createEmbeddingIndex } from './lib/jobs/embedding-index.js';
import { createDreamingJobs } from './lib/jobs/dreaming-jobs.js';
import { createChatMemoryJobs } from './lib/jobs/chat-memory-jobs.js';
import { systemRoutes, assertAccess } from './routes/system.js';
import { documentRoutes } from './routes/documents.js';
import { recordingRoutes } from './routes/recordings.js';
import { executiveRoutes } from './routes/executives.js';
import { conversationRoutes } from './routes/conversations.js';
import { companyRoutes } from './routes/company.js';

const publicDirectory = fileURLToPath(new URL('./public/', import.meta.url));

export function createApp({
  directory = process.env.DATA_DIR || './data',
  provider = providerConfig(),
  apiKey = provider.apiKey,
  model = provider.model,
  videoModel = process.env.VIDEO_VISION_MODEL || model,
  fetcher = fetch,
  fingerprints = voiceFingerprintConfig(),
  fingerprinter = fingerprintRecording,
  generalizer = extractGeneralKnowledge,
  dreamConcurrency = dreamingConcurrency(process.env.DREAMING_CONCURRENCY),
  chatMemory = chatMemoryEnabled(process.env.CHAT_MEMORY),
  chatMemorizer = extractChatMemories,
  semanticSearch = semanticSearchConfig(provider, apiKey),
  setupOptions = {},
  // Authentication is opt-in here so tests and evals keep the simulated login; server startup enables it.
  auth = { enabled: false, providers: [], errors: [] },
  authFetcher = fetch,
  tls,
  // Website reading for the company wiki; injectable for tests.
  webFetcher = fetch,
  resolveHost,
} = {}) {
  const startedAt = Date.now();
  const ai = { apiKey, model, provider, fetcher };
  const aiReady = () => Boolean(apiKey) && !provider.configurationError;
  const store = createStore(directory, { voiceIdentityThreshold: fingerprints.identityThreshold });
  const embeddings = createEmbeddingIndex({ store, semanticSearch, provider, apiKey, fetcher });
  const refreshEmbeddings = embeddings.refresh;
  // Prompt-cache statistics since server start, as reported by the provider.
  const promptCache = { answers: 0, reported: 0, promptTokens: 0, cachedTokens: 0 };
  const authentication = auth.enabled ? createAuth({ config: auth, accounts: store.accounts, fetcher: authFetcher }) : null;
  const companyWiki = createWikiBuilder({ directory, ai, webFetcher,
    ...(resolveHost ? { resolveHost } : {}), onChange: () => { store.reloadCompanyWiki(); refreshEmbeddings(); } });
  // A changed website starts a new wiki; a removed website deletes it.
  function syncCompanyWiki(before, after) {
    if (before === after) return null;
    if (before || companyWiki.status().pages) companyWiki.clear();
    if (!after) return null;
    try { companyWiki.start({ website: after, reset: true }); return null; }
    catch (error) { if (error instanceof InputError) return error.message; throw error; }
  }
  // 'recording' covers every analysis of an uploaded audio/video file; the others guard single ffmpeg or extraction jobs.
  const locks = createLocks();
  async function rememberVoices(id) {
    const review = store.recordingReview(id);
    if (!fingerprints.enabled || !review.hasOriginal || !review.assignments.some(Boolean) ||
        !isMediaFile(review.originalFilename) || !store.missingVoiceFingerprints(id)) return '';
    if (locks.held('recording')) return 'Voice profiles were not updated because another recording is being analyzed. Save again later to update them.';
    return locks.run('recording', '', async () => {
      try {
        const segments = await fingerprinter({ path: store.original(id).path, segments: review.segments, config: fingerprints, preserveGroups: true });
        store.rememberRecordingVoices(id, segments, review);
        return '';
      } catch (error) {
        return `Assignments were saved, but voice profiles could not be updated: ${error.message}`;
      }
    });
  }
  const dreaming = createDreamingJobs({ store, ai, aiReady, concurrency: dreamConcurrency, generalizer, onSettled: refreshEmbeddings });
  const chatMemoryJobs = createChatMemoryJobs({ store, ai, aiReady, enabled: chatMemory, memorizer: chatMemorizer });
  const app = {
    store, ai, aiReady, apiKey, model, provider, videoModel, directory, startedAt, setupOptions, chatMemory, dreamConcurrency,
    fingerprints, fingerprinter, semanticSearch, embedding: embeddings.state, promptCache, auth, authentication, companyWiki, locks,
    executiveQueue: dreaming.queue, dreamJobs: dreaming.jobs, dreamErrors: dreaming.errors, queueDream: dreaming.queueDream,
    dreamingStatus: dreaming.status,
    chatMemoryPending: chatMemoryJobs.pending, chatMemoryErrors: chatMemoryJobs.errors, chatMemoryKey: chatMemoryJobs.key,
    chatMemoryActive: chatMemoryJobs.active, rememberExchange: chatMemoryJobs.remember,
    syncCompanyWiki, semanticQuery: embeddings.query, rememberVoices,
  };
  const matchRoute = createRouter([
    ...systemRoutes(app), ...documentRoutes(app), ...recordingRoutes(app),
    ...executiveRoutes(app), ...conversationRoutes(app), ...companyRoutes(app),
  ]);
  async function handleApi(request, response, url, account, stream) {
    const match = matchRoute(request.method, url.pathname);
    if (!match) throw new InputError('Endpoint not found.', 404);
    const { route, params } = match;
    assertAccess(route, account);
    const input = route.body !== 'stream' && ['POST', 'PATCH'].includes(request.method)
      ? await readJson(request) : Object.fromEntries(url.searchParams);
    // With real login, the acting person always comes from the session, never from the request.
    if (account) input.profileId = account.profileId;
    const result = await route.handler({ request, response, url, params, input, account, stream });
    if (result === HANDLED) return;
    if (request.method !== 'GET' && route.refreshEmbeddings !== false) refreshEmbeddings();
    const dreamIds = route.dreamSources?.(result, input);
    if (dreamIds) result.dreaming = dreaming.dreamAbout(dreamIds);
    if (stream.started) return stream.end({ type: 'result', result });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result));
  }
  async function handleAsset(request, response, url, account) {
    if (request.method !== 'GET') throw new InputError('Method not allowed.', 405);
    const loginPage = ['/login', '/login.js'].includes(url.pathname);
    if (authentication && (url.pathname === '/' ? !account : url.pathname === '/login' && account) || !authentication && loginPage) {
      response.writeHead(302, { Location: url.pathname === '/' && authentication ? '/login' : '/' });
      response.end();
      return;
    }
    const assets = {
      '/': ['index.html', 'text/html; charset=utf-8'],
      '/login': ['login.html', 'text/html; charset=utf-8'],
      '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
      '/icons.js': ['../node_modules/lucide/dist/umd/lucide.js', 'text/javascript; charset=utf-8'],
      '/style.css': ['style.css', 'text/css; charset=utf-8'],
    };
    // The workspace UI is a set of ES modules under public/js/.
    const asset = assets[url.pathname] ||
      (/^\/js\/[a-z-]+\.js$/.test(url.pathname) ? [url.pathname.slice(1), 'text/javascript; charset=utf-8'] : undefined);
    if (!asset) throw new InputError('Page not found.', 404);
    const body = await readFile(join(publicDirectory, asset[0])).catch(error => {
      throw error.code === 'ENOENT' ? new InputError('Page not found.', 404) : error;
    });
    response.writeHead(200, { 'Content-Type': asset[1] });
    response.end(body);
  }
  const server = (tls ? createHttpsServer.bind(null, tls) : createServer)(async (request, response) => {
    const stream = ndjsonStream(response);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'");
    try {
      const url = new URL(request.url, 'http://localhost');
      const account = authentication?.session(request) || null;
      if (authentication) {
        // Apple's login callback is a cross-site form POST, protected by its state cookie instead.
        if (!['GET', 'HEAD'].includes(request.method) && !url.pathname.startsWith('/auth/callback/') && !authentication.sameOrigin(request)) {
          throw new InputError('Cross-site request rejected.', 403);
        }
        if (url.pathname.startsWith('/auth/')) {
          await authentication.handle(request, response, url);
          return;
        }
        if (url.pathname.startsWith('/api/') && !account) throw new InputError('Sign in required.', 401);
      }
      if (url.pathname.startsWith('/api/')) await handleApi(request, response, url, account, stream);
      else await handleAsset(request, response, url, account);
    } catch (error) {
      if (!(error instanceof InputError)) console.error('Request failed:', error);
      const message = error instanceof Error ? error.message : 'Unexpected server error.';
      if (stream.started) return stream.end({ type: 'error', error: message });
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(error instanceof InputError ? error.status : 502, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: message }));
    }
  });
  server.on('close', () => { embeddings.close(); store.close(); });
  server.authentication = auth;
  server.refreshEmbeddings = refreshEmbeddings;
  server.companyWiki = companyWiki;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const auth = authConfig();
  if (auth.errors.length) {
    console.error(`Login configuration error:\n- ${auth.errors.join('\n- ')}`);
    process.exit(1);
  }
  if (!auth.enabled && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    console.error('AUTH=off is only allowed when HOST is 127.0.0.1 or localhost.');
    process.exit(1);
  }
  const tls = process.env.TLS_CERT_FILE || process.env.TLS_KEY_FILE
    ? { cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) } : undefined;
  const server = createApp({ auth, tls });
  server.listen(port, host, () => {
    console.log(`Executive sandbox: ${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`);
    console.log(auth.enabled
      ? `Login required (${[...auth.providers.map(item => item.label), ...(auth.password ? ['email and password'] : [])].join(', ') || 'no login method configured'}); public URL ${auth.publicUrl}.`
      : 'Simulated login (AUTH=off): no access controls. Use only non-sensitive test data.');
    const provider = providerConfig();
    console.log(provider.configurationError || (provider.apiKey ? `AI provider: ${provider.name}; retrieved text is sent to this provider.` : 'Source preview mode. Configure the AI provider in .env to enable AI answers.'));
    server.refreshEmbeddings();
  });
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
}
