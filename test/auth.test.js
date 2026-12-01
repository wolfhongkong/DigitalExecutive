import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createApp } from '../server.js';
import { authConfig } from '../lib/auth.js';

const TENANT = '11111111-2222-3333-4444-555555555555';

// A fake Entra ID: discovery, JWKS and a token endpoint that checks PKCE and returns a signed ID token.
async function mockIdentityProvider({ issuer, claims }) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'key-1', alg: 'RS256' };
  const issued = new Map();
  const provider = {
    authorize(location) {
      const url = new URL(location);
      issued.set('code-1', { nonce: url.searchParams.get('nonce'), challenge: url.searchParams.get('code_challenge') });
      return url;
    },
    claims,
    async fetcher(url, options = {}) {
      const reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/.well-known/openid-configuration')) {
        return reply({ issuer, authorization_endpoint: 'https://login.example/authorize', token_endpoint: 'https://login.example/token',
          jwks_uri: 'https://login.example/keys' });
      }
      if (url === 'https://login.example/keys') return reply({ keys: [jwk] });
      if (url === 'https://login.example/token') {
        const body = new URLSearchParams(options.body);
        const grant = issued.get(body.get('code'));
        const challenge = createHash('sha256').update(body.get('code_verifier') || '').digest('base64url');
        if (!grant || grant.challenge !== challenge) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        const token = await new SignJWT({ nonce: grant.nonce, ...provider.claims }).setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
          .setIssuer(provider.claims.iss || issuer).setAudience('client-id').setSubject('entra-user-1').setIssuedAt().setExpirationTime('5m').sign(privateKey);
        return reply({ id_token: token, access_token: 'unused' });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  };
  return provider;
}

async function fixture(t, env, authFetcher) {
  const directory = await mkdtemp(join(tmpdir(), 'auth-test-'));
  const auth = authConfig({ PUBLIC_URL: 'http://127.0.0.1:3000', ...env });
  assert.deepEqual(auth.errors, []);
  const app = createApp({ directory, apiKey: '', chatMemory: false, auth, authFetcher });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    await new Promise(resolve => app.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  async function call(path, { method = 'GET', body, cookie, headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, { method, redirect: 'manual',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() : await response.text() };
  }
  return { call };
}
const sessionCookie = response => response.headers.getSetCookie().find(item => item.startsWith('de_session='))?.split(';')[0];

test('email and password accounts require a session and cannot act as another person', async t => {
  const { call } = await fixture(t, {});
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/auth/providers')).body.boschConfigured, false);
  assert.equal((await call('/')).headers.get('location'), '/login');
  assert.equal((await call('/auth/password/register', { method: 'POST', body: { email: 'a@b.de', password: 'short' } })).status, 400);

  const registered = await call('/auth/password/register', { method: 'POST', body: { name: 'Ada', email: 'Ada@Example.com', password: 'correct horse battery' } });
  assert.equal(registered.status, 200);
  const cookie = sessionCookie(registered);
  assert.match(cookie, /^de_session=/);
  const state = (await call('/api/state', { cookie })).body;
  assert.equal(state.auth.account.email, 'ada@example.com');
  assert.equal(state.auth.account.isAdmin, false);
  assert.ok(state.profiles.some(person => person.id === state.auth.account.profileId && person.name === 'Ada'));

  // A forged profileId is replaced by the session's person.
  await call('/api/projects', { method: 'POST', cookie, body: { profileId: 'alex', name: 'Mine' } });
  assert.deepEqual((await call('/api/projects?profileId=alex', { cookie })).body.map(item => item.profile_id), [state.auth.account.profileId]);
  assert.equal((await call('/api/admin/accounts', { cookie })).status, 403);
  assert.equal((await call('/api/setup', { cookie })).status, 403);
  assert.equal((await call('/api/company', { cookie })).status, 403);
  assert.equal((await call('/api/company', { method: 'PATCH', cookie, body: { profile: {} } })).status, 403);
  assert.equal((await call('/api/projects', { method: 'POST', cookie, body: { name: 'x' }, headers: { Origin: 'https://evil.example' } })).status, 403);

  assert.equal((await call('/auth/password/register', { method: 'POST', body: { email: 'ada@example.com', password: 'another password' } })).status, 409);
  assert.equal((await call('/auth/password/login', { method: 'POST', body: { email: 'ada@example.com', password: 'wrong password!' } })).status, 401);
  assert.equal((await call('/auth/password/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'wrong password!' } })).status, 401);
  const login = await call('/auth/password/login', { method: 'POST', body: { email: 'ADA@example.com', password: 'correct horse battery' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.account.profileId, state.auth.account.profileId);

  assert.equal((await call('/auth/logout', { method: 'POST', cookie })).status, 200);
  assert.equal((await call('/api/state', { cookie })).status, 401);
});

test('Bosch SSO verifies PKCE, state and nonce, and an administrator can link accounts to existing people', async t => {
  const issuer = `https://login.microsoftonline.com/${TENANT}/v2.0`;
  const idp = await mockIdentityProvider({ issuer, claims: { name: 'Erika Mustermann', preferred_username: 'Erika.Mustermann@de.bosch.com', tid: TENANT } });
  const { call } = await fixture(t, { BOSCH_CLIENT_ID: 'client-id', BOSCH_CLIENT_SECRET: 'secret', BOSCH_TENANT_ID: TENANT,
    ADMIN_EMAILS: 'erika.mustermann@de.bosch.com' }, idp.fetcher);
  assert.deepEqual((await call('/auth/providers')).body, { providers: [{ id: 'bosch', label: 'Bosch SSO' }], password: true, boschConfigured: true });

  const start = await call('/auth/login/bosch');
  assert.equal(start.status, 302);
  const authorize = idp.authorize(start.headers.get('location'));
  assert.equal(authorize.searchParams.get('redirect_uri'), 'http://127.0.0.1:3000/auth/callback/bosch');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const state = authorize.searchParams.get('state');

  // A callback without the browser-bound transaction cookie (login CSRF) is rejected.
  const forged = await call(`/auth/callback/bosch?code=code-1&state=${state}`);
  assert.match(new URL(forged.headers.get('location'), 'http://x').searchParams.get('error'), /expired or was started in another browser/);

  const again = await call('/auth/login/bosch');
  const retry = idp.authorize(again.headers.get('location'));
  const callback = await call(`/auth/callback/bosch?code=code-1&state=${retry.searchParams.get('state')}`,
    { cookie: again.headers.getSetCookie()[0].split(';')[0] });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), '/');
  const cookie = sessionCookie(callback);
  const account = (await call('/api/state', { cookie })).body.auth.account;
  assert.deepEqual({ name: account.name, email: account.email, isAdmin: account.isAdmin }, { name: 'Erika Mustermann', email: 'erika.mustermann@de.bosch.com', isAdmin: true });

  assert.equal((await call('/api/company', { cookie })).status, 200);
  const accounts = (await call('/api/admin/accounts', { cookie })).body;
  assert.deepEqual(accounts.map(item => item.identities), [[{ provider: 'bosch', email: 'erika.mustermann@de.bosch.com' }]]);
  assert.equal((await call(`/api/admin/accounts/${account.id}`, { method: 'PATCH', cookie, body: { personId: 'missing' } })).status, 404);
  assert.equal((await call(`/api/admin/accounts/${account.id}`, { method: 'PATCH', cookie, body: { personId: 'alex' } })).body.profileId, 'alex');
  assert.equal((await call('/api/state', { cookie })).body.auth.account.profileId, 'alex');

  // Logging in again reuses the identity instead of creating another account.
  const second = await call('/auth/login/bosch');
  const secondUrl = idp.authorize(second.headers.get('location'));
  await call(`/auth/callback/bosch?code=code-1&state=${secondUrl.searchParams.get('state')}`, { cookie: second.headers.getSetCookie()[0].split(';')[0] });
  assert.equal((await call('/api/admin/accounts', { cookie })).body.length, 1);
});

test('multi-tenant Microsoft login accepts only tokens whose issuer matches their tenant', async t => {
  const idp = await mockIdentityProvider({ issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
    claims: { name: 'Max', email: 'max@contoso.com', tid: TENANT, iss: 'https://login.microsoftonline.com/99999999-2222-3333-4444-555555555555/v2.0' } });
  const { call } = await fixture(t, { MICROSOFT_CLIENT_ID: 'client-id', MICROSOFT_CLIENT_SECRET: 'secret', ADMIN_EMAILS: 'max@contoso.com' }, idp.fetcher);
  const login = async () => {
    const start = await call('/auth/login/microsoft');
    const url = idp.authorize(start.headers.get('location'));
    return call(`/auth/callback/microsoft?code=code-1&state=${url.searchParams.get('state')}`, { cookie: start.headers.getSetCookie()[0].split(';')[0] });
  };
  assert.match((await login()).headers.get('location'), /^\/login\?error=/);
  idp.claims = { ...idp.claims, iss: `https://login.microsoftonline.com/${TENANT}/v2.0` };
  const success = await login();
  assert.equal(success.headers.get('location'), '/');
  // Unverified Microsoft email claims never grant administrator rights.
  assert.equal((await call('/api/state', { cookie: sessionCookie(success) })).body.auth.account.isAdmin, false);
});
