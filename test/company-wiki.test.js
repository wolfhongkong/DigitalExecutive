import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server.js';
import { crawlWebsite, parseRobots } from '../lib/website-crawler.js';
import { createStore } from '../lib/store.js';
import { chatMessages } from '../lib/chat.js';

const publicHost = async () => [{ address: '93.184.216.34', family: 4 }];
const layout = (title, body) => `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="${title} at Northwind"><script>track()</script><style>p{}</style></head>
<body><nav><a href="/">Home</a><a href="/en/about">About</a></nav><div class="cookie">We use cookies to improve your experience.</div>
<main>${body}</main><footer>© 2026 Northwind Analytics GmbH. All rights reserved.</footer></body></html>`;

function site(overrides = {}) {
  const pages = {
    '/robots.txt': 'User-agent: *\nDisallow: /en/private\n',
    '/en/': layout('Northwind', `<h1>Northwind Analytics</h1><p>Northwind builds route planning software for logistics companies across Europe. It serves more than 400 carriers from offices in Hamburg and Lyon.</p>
      <a href="/en/about">About us</a> <a href="/en/products/planner">Planner</a> <a href="/en/private/board">Board</a> <a href="/de/ueber-uns">Deutsch</a>
      <a href="https://other.example/partner">Partner</a> <a href="/files/report.pdf">Annual report</a> <a href="mailto:info@northwind.example">Mail</a>`),
    '/en/about': layout('About Northwind', `<h1>About us</h1><p>Founded in 2019 by Mara Jensen, Northwind Analytics has grown to 120 employees. Our mission is emission-free logistics planning.</p><ul><li>Hamburg headquarters</li><li>Lyon engineering office</li></ul>`),
    '/en/products/planner': layout('Planner', `<h2>Northwind Planner</h2><p>Planner optimizes delivery routes in real time and reduces empty kilometres by up to 18 percent according to the company.</p>`),
    '/en/private/board': layout('Board', '<p>Secret board page that robots.txt disallows for every crawler, so it must never be read.</p>'),
    '/de/ueber-uns': layout('Über uns', '<p>Deutsche Version der Seite über das Unternehmen mit ausreichend Text für einen Eintrag in der Liste.</p>'),
    ...overrides,
  };
  const requested = [];
  const fetcher = async url => {
    const { hostname, pathname } = new URL(url);
    requested.push(`${hostname}${pathname}`);
    const body = hostname === 'www.northwind.example' ? pages[pathname] : undefined;
    if (body === undefined) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/html' } });
    const response = new Response(body, { headers: { 'Content-Type': pathname.endsWith('.txt') ? 'text/plain' : 'text/html; charset=utf-8' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  return { fetcher, requested };
}

test('the crawler follows robots.txt and same-site links, prefers the start language and strips boilerplate', async () => {
  const { fetcher, requested } = site();
  const pages = await crawlWebsite('www.northwind.example/en/', { fetcher, resolveHost: publicHost });
  const urls = pages.map(page => page.url);
  assert.equal(urls[0], 'https://www.northwind.example/en/');
  assert.ok(urls.includes('https://www.northwind.example/en/about'));
  assert.ok(urls.includes('https://www.northwind.example/en/products/planner'));
  // The German page is read last: same site, but a different language than the start page.
  assert.equal(urls.at(-1), 'https://www.northwind.example/de/ueber-uns');
  assert.ok(!requested.some(url => url.includes('/private/') || url.includes('other.example') || url.endsWith('.pdf')));
  const about = pages.find(page => page.url.endsWith('/en/about'));
  assert.match(about.text, /^# About us\nFounded in 2019 by Mara Jensen/m);
  assert.match(about.text, /^- Hamburg headquarters$/m);
  assert.doesNotMatch(about.text, /cookies|All rights reserved|track\(\)/);
  assert.equal(about.description, 'About Northwind at Northwind');

  assert.equal(parseRobots('User-agent: *\nDisallow: /\nAllow: /en/$')('/en/'), true);
  assert.equal(parseRobots('User-agent: *\nDisallow: /\nAllow: /en/$')('/en/about'), false);
  await assert.rejects(crawlWebsite('https://intranet.northwind.example', { fetcher, resolveHost: async () => [{ address: '10.1.2.3', family: 4 }] }),
    /internal network address/);
});

// A fake LLM: plans an overview, a product entity and a history topic, then writes them with links and citations.
function wikiModel(calls) {
  return async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages[0].content;
    const user = body.messages[1]?.content || '';
    calls.push(system.startsWith('You maintain a company wiki') && user.includes('PAGES TO WRITE') ? 'write' : system.startsWith('You maintain') ? 'plan' : 'chat');
    const reply = content => Response.json({ choices: [{ message: { content } }] });
    if (calls.at(-1) === 'plan') {
      return reply(JSON.stringify({ pages: [{ slug: 'Northwind Planner', title: 'Northwind Planner', category: 'entity' }, { slug: 'history', title: 'History', category: 'topic' }] }));
    }
    if (calls.at(-1) === 'write') {
      const changed = user.includes('24 percent');
      return reply(JSON.stringify({ pages: [
        { slug: 'overview', title: 'Northwind Analytics', category: 'overview', summary: 'Route planning software for European logistics.',
          content: `## Profile\nNorthwind builds route planning software and has 120 employees ([source](https://www.northwind.example/en/about)). Its main product is [[northwind-planner]]; see [[history]] and [[leadership]].` },
        { slug: 'northwind-planner', title: 'Northwind Planner', category: 'entity', summary: 'Real-time route optimization.',
          content: `## Product\nPlanner reduces empty kilometres by up to ${changed ? '24' : '18'} percent according to the company ([source](https://www.northwind.example/en/products/planner)) [made-up](https://evil.example/x).`,
          sources: ['https://evil.example/x'] },
        ...(changed ? [] : [{ slug: 'history', title: 'History', category: 'topic', summary: 'Founded 2019 by Mara Jensen.',
          content: '## Founding\nFounded in 2019 by Mara Jensen ([source](https://www.northwind.example/en/about)).' }]),
      ] }));
    }
    return reply('Northwind Planner cuts empty kilometres by up to 18 percent [S1].');
  };
}

test('saving a website builds an LLM wiki with index, log, lint and raw sources that chats can cite', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'company-wiki-'));
  const calls = [];
  let current = site();
  const app = createApp({ directory, apiKey: 'key', chatMemory: false, generalizer: async () => '', fetcher: wikiModel(calls),
    webFetcher: (...args) => current.fetcher(...args), resolveHost: publicHost });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => { await new Promise(resolve => app.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await call('company', 'PATCH', { profileId: 'alex', profile: { website: 'not a url' } })).status, 400);
  const saved = (await call('company', 'PATCH', { profileId: 'alex', profile: { name: 'Northwind', website: 'www.northwind.example/en/' } })).body;
  assert.equal(saved.profile.website, 'https://www.northwind.example/en/');
  assert.equal(saved.wiki.state, 'crawling');
  await app.companyWiki.idle();

  const wiki = (await call('company/wiki')).body;
  assert.equal(wiki.status.state, 'ready');
  assert.deepEqual(wiki.pages.map(page => page.slug).sort(), ['history', 'northwind-planner', 'overview']);
  assert.match(wiki.index, /## Entities\n- \[\[northwind-planner\]\] Northwind Planner — Real-time route optimization\. \(1 source\)/);
  assert.match(wiki.log, /init \| https:\/\/www\.northwind\.example\/en\//);
  assert.match(wiki.log, /lint \| 1 broken link\(s\) removed, 0 orphan page\(s\)/);
  assert.equal(wiki.raw, 4);
  const overview = (await call('documents/wiki:overview')).body;
  assert.match(overview.content, /see \[\[history\]\] and leadership\./);
  // Citations to URLs that were not crawled are not recorded as sources.
  assert.deepEqual(wiki.pages.find(page => page.slug === 'northwind-planner').sources, ['https://www.northwind.example/en/products/planner']);
  assert.equal((await call('documents/wiki:overview', 'DELETE')).status, 400);

  // Every executive retrieves the wiki, and the prompt labels it as AI-compiled website material.
  const reader = createStore(directory);
  t.after(() => reader.close());
  const scope = { executiveId: 'chief-strategy-officer', profileId: 'jordan', mode: 'enriched' };
  const question = 'How much does Planner reduce empty kilometres?';
  const sources = reader.retrieve(scope, question);
  const source = sources.find(item => item.documentId === 'wiki:northwind-planner');
  assert.equal(source.scope, 'wiki');
  assert.match(source.text, /^Company wiki: Northwind Planner\n## Product/);
  const prompt = chatMessages({ executive: reader.context(scope), question, sources, history: [] }).at(-2).content;
  assert.match(prompt, /Company wiki: Northwind Planner \| COMPANY WIKI: AI-compiled from the public website https:\/\/www\.northwind\.example\/en\/; website pages: https:\/\/www\.northwind\.example\/en\/products\/planner \| \d{4}-\d{2}-\d{2} \(wiki compiled\)/);

  // A refresh integrates only the changed page and keeps the rest of the wiki.
  const writesBefore = calls.filter(item => item === 'write').length;
  await call('company/wiki', 'POST', {});
  await app.companyWiki.idle();
  assert.match((await call('company/wiki')).body.log, /refresh \| no changes \| 4 pages read/);
  assert.equal(calls.filter(item => item === 'write').length, writesBefore);
  current = site({ '/en/products/planner': layout('Planner', '<h2>Northwind Planner</h2><p>Planner now reduces empty kilometres by up to 24 percent according to the company, after the 2026 release.</p>') });
  await call('company/wiki', 'POST', {});
  await app.companyWiki.idle();
  const refreshed = (await call('company/wiki')).body;
  assert.match(refreshed.log, /ingest \| 1 source\(s\)/);
  assert.equal(refreshed.raw, 5);
  assert.deepEqual(refreshed.pages.map(page => page.slug).sort(), ['history', 'northwind-planner', 'overview']);
  assert.match((await call('documents/wiki:northwind-planner')).body.content, /24 percent/);
  assert.ok((await readdir(join(directory, 'company-wiki', 'raw'))).some(name => name.startsWith('en-products-planner-')));

  // Removing the website deletes the wiki, so chats stop citing it.
  await call('company', 'PATCH', { profileId: 'alex', profile: { name: 'Northwind' } });
  assert.equal((await call('company/wiki')).body.pages.length, 0);
  assert.equal((await call('documents/wiki:overview')).status, 404);
  await assert.rejects(readFile(join(directory, 'company-wiki', 'index.md')));
});
