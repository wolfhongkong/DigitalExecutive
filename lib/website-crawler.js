import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { InputError } from './input.js';

// Reads a public company website politely (robots.txt, same host, size limits) and returns cleaned page text.
export const CRAWL_LIMITS = { pages: 30, htmlBytes: 2_000_000, textChars: 12_000 };
const USER_AGENT = 'DigitalExecutiveWiki/1.0 (company profile website reader)';
const PRIORITY_PATHS = /about|company|unternehmen|ueber|über|who-we-are|product|produkt|solution|loesung|lösung|service|leistung|industr|branche|team|management|leadership|vorstand|board|history|geschichte|mission|vision|values|werte|strategy|strategie|investor|annual|report|news|press|presse|career|karriere|jobs|sustainab|nachhaltig|location|standort|contact|kontakt|imprint|impressum/i;
const SKIPPED_FILES = /\.(pdf|jpe?g|png|gif|svg|webp|ico|zip|gz|rar|7z|mp4|mov|webm|mp3|wav|docx?|xlsx?|pptx?|css|js|json|xml|rss|atom|txt|woff2?|ttf|eot)$/i;

export function normalizeWebsite(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const raw = value.trim();
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); }
  catch { throw new InputError('Website must be a valid address such as https://www.example.com.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname.includes('.')) {
    throw new InputError('Website must be a public http(s) address such as https://www.example.com.');
  }
  url.hash = '';
  if (url.href.length > 300) throw new InputError('Website allows at most 300 characters.');
  return url.href;
}

const siteHost = hostname => hostname.toLowerCase().replace(/^www\./, '');

function isPrivateAddress(address) {
  if (address.startsWith('::ffff:')) return isPrivateAddress(address.slice(7));
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = address.toLowerCase();
  return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

// The crawler runs on the server, so it refuses internal addresses unless explicitly allowed.
async function assertPublicHost(hostname, resolveHost) {
  if (process.env.COMPANY_WIKI_ALLOW_PRIVATE === 'true') return;
  const name = hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (isIP(name)) addresses = [name];
  else {
    // Behind a corporate proxy external names may not resolve locally; the proxy then decides.
    try { addresses = (await resolveHost(name, { all: true })).map(item => item.address); } catch { return; }
  }
  if (addresses.some(isPrivateAddress)) {
    throw new InputError('The website resolves to an internal network address. Only public websites can be read (set COMPANY_WIKI_ALLOW_PRIVATE=true to allow internal sites).');
  }
}

export function parseRobots(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.replace(/#.*$/, '').trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!match) continue;
    const [, key, value] = match;
    const field = key.toLowerCase();
    if (field === 'user-agent') {
      if (!lastWasAgent || !current) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (current && (field === 'allow' || field === 'disallow')) current.rules.push({ allow: field === 'allow', path: value });
    }
  }
  const group = groups.find(item => item.agents.some(agent => agent && 'digitalexecutivewiki'.includes(agent) && agent !== '*'))
    || groups.find(item => item.agents.includes('*'));
  const rules = (group?.rules || []).filter(rule => rule.path).map(rule => ({ ...rule,
    pattern: new RegExp(`^${rule.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')}`) }));
  return path => {
    let best = null;
    for (const rule of rules) {
      if (!rule.pattern.test(path)) continue;
      if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
    }
    return !best || best.allow;
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', euro: '€' };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      try { return String.fromCodePoint(point); } catch { return ' '; }
    }
    return ENTITIES[code] ?? match;
  });
}
const attribute = (tag, name) => {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : null;
};

// Turns HTML into compact markdown-like text: headings, list items and paragraphs, without scripts or navigation.
export function htmlToPage(html) {
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
  const meta = [...html.matchAll(/<meta\b[^>]*>/gi)].map(match => match[0])
    .find(tag => /\b(name|property)\s*=\s*["']?(description|og:description)\b/i.test(tag));
  const description = meta ? (attribute(meta, 'content') || '').replace(/\s+/g, ' ').trim() : '';
  const links = [...html.matchAll(/<a\b[^>]*>/gi)].map(match => attribute(match[0], 'href')).filter(Boolean);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form|select|button|nav)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => `\n${'#'.repeat(Number(level))} `)
    .replace(/<\/h[1-6]\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<(br|hr)\b[^>]*>|<\/(p|div|section|article|header|footer|main|aside|tr|ul|ol|table|li|dd|dt|blockquote|figure|figcaption)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const lines = decodeEntities(body).split('\n').map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(line => line && !/^[-#|]+$/.test(line) && !/^#+\s*$/.test(line));
  const text = lines.filter((line, index) => line !== lines[index - 1]).join('\n');
  return { title, description, text, links };
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) { await reader.cancel(); break; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function linkPriority(url, depth, language) {
  const path = decodeURIComponent(url.pathname);
  let score = -depth * 4 - path.split('/').filter(Boolean).length;
  if (PRIORITY_PATHS.test(path)) score += 10;
  const prefix = path.match(/^\/([a-z]{2})(?:[-_][a-z]{2})?(?:\/|$)/i)?.[1]?.toLowerCase();
  if (language && prefix && prefix !== language) score -= 25;
  if (url.search) score -= 6;
  return score;
}

// Breadth-first crawl of one site, preferring company-relevant pages and the start page's language.
export async function crawlWebsite(website, { fetcher = fetch, resolveHost = lookup, maxPages = CRAWL_LIMITS.pages, onProgress = () => {} } = {}) {
  let start = new URL(normalizeWebsite(website));
  await assertPublicHost(start.hostname, resolveHost);
  let host = siteHost(start.hostname);
  const language = start.pathname.match(/^\/([a-z]{2})(?:[-_][a-z]{2})?(?:\/|$)/i)?.[1]?.toLowerCase();
  const get = url => fetcher(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000),
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' } });
  let allowed = () => true;
  try {
    const robots = await get(new URL('/robots.txt', start).href);
    if (robots.ok) allowed = parseRobots(await readLimited(robots, 500_000));
  } catch {}
  const key = url => `${siteHost(url.hostname)}${url.pathname.replace(/\/+$/, '') || '/'}${url.search}`;
  const queue = [{ url: start, depth: 0, score: 0 }];
  const seen = new Set([key(start)]);
  const pages = [];
  let attempts = 0;
  let firstError;
  while (queue.length && pages.length < maxPages && attempts < maxPages * 3) {
    queue.sort((a, b) => b.score - a.score);
    const { url, depth } = queue.shift();
    if (!allowed(url.pathname + url.search)) continue;
    attempts++;
    let response;
    try { response = await get(url.href); }
    catch (error) { firstError ??= error; continue; }
    let final;
    try { final = new URL(response.url || url.href); } catch { final = url; }
    // The start page may redirect to the canonical host (example.com -> www.example.de); adopt it.
    if (!pages.length && depth === 0 && siteHost(final.hostname) !== host) {
      await assertPublicHost(final.hostname, resolveHost);
      host = siteHost(final.hostname);
      start = final;
    }
    if (siteHost(final.hostname) !== host || !response.ok || !/html/i.test(response.headers.get('content-type') || '')) {
      if (!response.ok && depth === 0) firstError ??= new Error(`the start page returned HTTP ${response.status}`);
      await response.body?.cancel().catch(() => {});
      continue;
    }
    seen.add(key(final));
    const page = htmlToPage(await readLimited(response, CRAWL_LIMITS.htmlBytes));
    if (page.text.length >= 200) {
      pages.push({ url: final.href, title: page.title || final.pathname, description: page.description, text: page.text });
      onProgress(pages.length);
    }
    if (depth >= 3) continue;
    for (const href of page.links) {
      let link;
      try { link = new URL(href, final); } catch { continue; }
      link.hash = '';
      if (!['http:', 'https:'].includes(link.protocol) || siteHost(link.hostname) !== host || SKIPPED_FILES.test(link.pathname)) continue;
      if (seen.has(key(link))) continue;
      seen.add(key(link));
      queue.push({ url: link, depth: depth + 1, score: linkPriority(link, depth + 1, language) });
    }
  }
  if (!pages.length) {
    throw new Error(firstError ? `The website could not be read: ${firstError.message}` :
      'No readable pages were found. The site may block crawlers, need JavaScript to show content, or disallow access in robots.txt.');
  }
  // Lines repeated on most pages (menus, cookie banners, footers) are boilerplate.
  if (pages.length >= 4) {
    const counts = new Map();
    for (const page of pages) for (const line of new Set(page.text.split('\n'))) counts.set(line, (counts.get(line) || 0) + 1);
    const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
    for (const page of pages) {
      const kept = page.text.split('\n').filter(line => (counts.get(line) || 0) < threshold || /^#/.test(line));
      if (kept.join('\n').length >= 120) page.text = kept.join('\n');
    }
  }
  return pages.map(page => ({ ...page, text: page.text.slice(0, CRAWL_LIMITS.textChars) }));
}
