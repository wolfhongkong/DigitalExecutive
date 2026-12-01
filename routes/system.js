import { InputError } from '../lib/input.js';
import { VIDEO_LIMITS } from '../lib/video.js';
import { AUDIO_EXTENSIONS } from '../lib/media.js';
import { DOCUMENT_LIMITS, DOCUMENT_EXTENSIONS, IMAGE_EXTENSIONS } from '../lib/documents.js';
import { SOUL_LIMIT } from '../lib/soul.js';
import { MEMORY_LIMIT, MEMORY_CATEGORIES } from '../lib/executive-memory.js';
import { CHAT_MEMORY_KINDS } from '../lib/chat-memory.js';
import { setupStatus } from '../lib/setup-status.js';
import { COMPANY_FIELDS, filledCompanyFields } from '../lib/company-profile.js';

export function systemRoutes(app) {
  const { store, provider, apiKey, model, fingerprints, semanticSearch, embedding, authentication, aiReady } = app;

  function state(account) {
    return {
      ...store.state(), auth: { enabled: Boolean(authentication), account }, aiConfigured: aiReady(), model: apiKey ? model : null,
      executiveManagement: true,
      providerName: provider.name, configurationError: provider.configurationError,
      video: { enabled: aiReady() && Boolean(provider.transcriptionMode === 'gemini' ? provider.chatUrl : provider.transcriptionUrl), ...VIDEO_LIMITS },
      media: { audioExtensions: AUDIO_EXTENSIONS, participantLabels: true, speakerReview: true,
        voiceFingerprints: { enabled: fingerprints.enabled },
        speakerTracking: aiReady() && provider.transcriptionMode === 'gemini' && Boolean(provider.chatUrl) },
      documents: { ...DOCUMENT_LIMITS, extensions: DOCUMENT_EXTENSIONS },
      images: { enabled: aiReady(), extensions: IMAGE_EXTENSIONS },
      soul: { maxCharacters: SOUL_LIMIT },
      memory: { maxCharacters: MEMORY_LIMIT, categories: MEMORY_CATEGORIES },
      dreaming: { automatic: true, enabled: aiReady(), status: true },
      chatMemory: { enabled: app.chatMemoryActive(), kinds: CHAT_MEMORY_KINDS },
      semanticSearch: { enabled: semanticSearch.enabled },
      company: { filled: filledCompanyFields(store.companyProfile().profile), total: COMPANY_FIELDS.length },
      builtinKnowledge: { domains: store.builtinCatalog() },
    };
  }

  // POST runs live checks (one tiny provider request, Python imports), so it is never triggered by a page load.
  function setup({ request }) {
    return setupStatus({ ...app.ai, videoModel: app.videoModel, fingerprints, chatMemory: app.chatMemory,
      dreamConcurrency: app.dreamConcurrency, directory: app.directory, startedAt: app.startedAt, live: request.method === 'POST',
      semanticSearch: { ...semanticSearch, indexing: embedding.indexing, lastError: embedding.lastError,
        indexed: semanticSearch.model ? store.embeddingCount(semanticSearch.model) : 0,
        pending: semanticSearch.enabled ? store.missingEmbeddings(semanticSearch.model).length : 0 },
      promptCache: { ...app.promptCache },
      company: { ...store.companyProfile(), filled: filledCompanyFields(store.companyProfile().profile), total: COMPANY_FIELDS.length },
      auth: { ...app.auth, accounts: authentication ? store.accounts.list().length : 0 },
      builtinDocuments: store.builtinCatalog().reduce((sum, domain) => sum + domain.documents.length, 0), ...app.setupOptions });
  }

  return [
    { method: 'GET', path: '/api/state', handler: ({ account }) => state(account) },
    { method: 'GET', path: '/api/dreaming', handler: () => ({ jobs: [...app.dreamJobs], errors: [...app.dreamErrors.values()] }) },
    { method: 'GET', path: '/api/setup', access: 'admin', handler: setup },
    { method: 'POST', path: '/api/setup', access: 'admin', refreshEmbeddings: false, handler: setup },
    { method: 'POST', path: '/api/profiles', access: 'admin', handler: ({ input }) => store.addProfile(input.name) },
    { method: 'GET', path: '/api/admin/accounts', access: 'account-admin', handler: () => store.accounts.list().map(item => ({
      ...authentication.publicAccount(item), createdAt: item.createdAt, lastLoginAt: item.lastLoginAt,
      identities: item.identities.map(({ provider: name, email }) => ({ provider: name, email })) })) },
    { method: 'PATCH', path: '/api/admin/accounts/:id', access: 'account-admin',
      handler: ({ params, input }) => authentication.publicAccount(store.accounts.link(params.id, input.personId)) },
    { method: 'GET', path: '/api/voice-profiles', handler: ({ input }) => store.voiceProfiles(input.profileId) },
    { method: 'DELETE', path: '/api/voice-profiles', handler: ({ input }) => store.forgetVoices(input.profileId) },
  ];
}

export function assertAccess(route, account) {
  // 'admin' only restricts signed-in non-admins (simulated login keeps full access); 'account-admin' needs a real admin account.
  if (route.access === 'admin' && account && !account.isAdmin) throw new InputError('Administrator access required.', 403);
  if (route.access === 'account-admin' && !account?.isAdmin) throw new InputError('Administrator access required.', 403);
}
