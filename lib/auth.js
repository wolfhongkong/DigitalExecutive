import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { SignJWT, createLocalJWKSet, importPKCS8, jwtVerify } from 'jose';
import { InputError } from './input.js';

const scrypt = promisify(scryptCallback);
// OWASP-recommended scrypt parameters (32 MiB); stored with each hash so they can be raised later.
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, keylen: 64 };
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;
const TRANSACTION_MS = 10 * 60_000;
const LOGIN_FAILURE_LIMIT = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
const FACEBOOK_GRAPH = 'https://graph.facebook.com/v21.0';
const MICROSOFT_LOGIN = 'https://login.microsoftonline.com';

// Reads login settings from the environment. Providers are enabled only when their client ID is set.
export function authConfig(env = process.env) {
  const errors = [];
  const port = env.PORT || 3000;
  let publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(publicUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search) throw new Error();
    publicUrl = parsed.origin;
  } catch {
    errors.push('PUBLIC_URL must be an http(s) origin such as https://digital-executive.bosch.com.');
    publicUrl = `http://localhost:${port}`;
  }
  const required = (prefix, names) => {
    const missing = names.filter(name => !env[`${prefix}_${name}`]?.trim());
    if (missing.length) errors.push(`${prefix} login is incomplete: set ${missing.map(name => `${prefix}_${name}`).join(', ')}.`);
    return !missing.length;
  };
  const providers = [];
  if (env.BOSCH_CLIENT_ID && required('BOSCH', ['CLIENT_SECRET', 'TENANT_ID'])) {
    providers.push({ id: 'bosch', label: 'Bosch SSO', type: 'oidc', singleTenant: true, trustedEmail: true,
      discovery: `${MICROSOFT_LOGIN}/${encodeURIComponent(env.BOSCH_TENANT_ID.trim())}/v2.0/.well-known/openid-configuration`,
      clientId: env.BOSCH_CLIENT_ID.trim(), clientSecret: env.BOSCH_CLIENT_SECRET.trim(), scope: 'openid profile email',
      extraParams: { prompt: 'select_account' } });
  }
  if (env.GOOGLE_CLIENT_ID && required('GOOGLE', ['CLIENT_SECRET'])) {
    providers.push({ id: 'google', label: 'Google', type: 'oidc', discovery: 'https://accounts.google.com/.well-known/openid-configuration',
      clientId: env.GOOGLE_CLIENT_ID.trim(), clientSecret: env.GOOGLE_CLIENT_SECRET.trim(), scope: 'openid profile email',
      extraParams: { prompt: 'select_account' } });
  }
  if (env.MICROSOFT_CLIENT_ID && required('MICROSOFT', ['CLIENT_SECRET'])) {
    const tenant = env.MICROSOFT_TENANT?.trim() || 'common';
    providers.push({ id: 'microsoft', label: 'Microsoft', type: 'oidc',
      discovery: `${MICROSOFT_LOGIN}/${encodeURIComponent(tenant)}/v2.0/.well-known/openid-configuration`,
      clientId: env.MICROSOFT_CLIENT_ID.trim(), clientSecret: env.MICROSOFT_CLIENT_SECRET.trim(), scope: 'openid profile email',
      extraParams: { prompt: 'select_account' } });
  }
  if (env.APPLE_CLIENT_ID && required('APPLE', ['TEAM_ID', 'KEY_ID'])) {
    let privateKey = env.APPLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    if (!privateKey && env.APPLE_PRIVATE_KEY_FILE) {
      try { privateKey = readFileSync(env.APPLE_PRIVATE_KEY_FILE, 'utf8'); }
      catch (error) { errors.push(`APPLE_PRIVATE_KEY_FILE could not be read: ${error.message}`); }
    }
    if (!privateKey && !env.APPLE_PRIVATE_KEY_FILE) errors.push('APPLE login is incomplete: set APPLE_PRIVATE_KEY_FILE or APPLE_PRIVATE_KEY.');
    if (privateKey) {
      providers.push({ id: 'apple', label: 'Apple', type: 'oidc', discovery: 'https://appleid.apple.com/.well-known/openid-configuration',
        clientId: env.APPLE_CLIENT_ID.trim(), teamId: env.APPLE_TEAM_ID.trim(), keyId: env.APPLE_KEY_ID.trim(), privateKey,
        scope: 'openid name email', pkce: false, extraParams: { response_mode: 'form_post' } });
    }
  }
  if (env.FACEBOOK_APP_ID && required('FACEBOOK', ['APP_SECRET'])) {
    providers.push({ id: 'facebook', label: 'Facebook', type: 'facebook', clientId: env.FACEBOOK_APP_ID.trim(),
      clientSecret: env.FACEBOOK_APP_SECRET.trim(), scope: 'public_profile,email' });
  }
  const sessionDays = Number(env.SESSION_DAYS || 14);
  if (!Number.isFinite(sessionDays) || sessionDays <= 0 || sessionDays > 365) errors.push('SESSION_DAYS must be between 1 and 365.');
  return {
    enabled: env.AUTH !== 'off',
    publicUrl,
    secure: publicUrl.startsWith('https:'),
    password: env.AUTH_PASSWORD !== 'off',
    providers,
    admins: new Set((env.ADMIN_EMAILS || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean)),
    sessionDays: Number.isFinite(sessionDays) && sessionDays > 0 && sessionDays <= 365 ? sessionDays : 14,
    errors,
  };
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export async function verifyPassword(password, stored) {
  const [kind, N, r, p, salt, expected] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const target = Buffer.from(expected, 'base64url');
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), target.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024 });
  return timingSafeEqual(actual, target);
}

export function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (!(name in cookies)) {
      try { cookies[name] = decodeURIComponent(part.slice(index + 1).trim()); } catch {}
    }
  }
  return cookies;
}

const base64url = buffer => buffer.toString('base64url');
const isEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

function displayName(claims, email, fallback) {
  const name = typeof claims.name === 'string' ? claims.name.trim()
    : [claims.given_name, claims.family_name].filter(item => typeof item === 'string').join(' ').trim();
  return (name || email?.split('@')[0] || fallback).slice(0, 80);
}

async function readBody(request, limit = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new InputError('Request is too large.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new InputError('Content-Type must be application/json.', 415);
  try {
    const parsed = JSON.parse(await readBody(request));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Request must contain a JSON object.');
  }
}

export function createAuth({ config, accounts, fetcher = fetch, now = () => Date.now() }) {
  const providers = new Map(config.providers.map(item => [item.id, item]));
  const pending = new Map();
  const metadata = new Map();
  const keySets = new Map();
  const failures = new Map();
  const prefix = config.secure ? '__Host-' : '';
  const sessionCookie = `${prefix}de_session`;
  const transactionCookie = `${prefix}de_auth`;
  const expectedOrigin = new URL(config.publicUrl).origin;
  let dummyHash;

  const cookie = (name, value, maxAge, sameSite = 'Lax') => [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly',
    `SameSite=${sameSite}`, `Max-Age=${maxAge}`, ...(config.secure ? ['Secure'] : [])].join('; ');
  // Apple returns with a cross-site form POST, so the login transaction cookie must allow that on HTTPS.
  const transactionSameSite = config.secure ? 'None' : 'Lax';
  const redirectUri = provider => `${config.publicUrl}/auth/callback/${provider.id}`;

  function isAdmin(account) {
    return account.identities.some(identity => identity.emailVerified && identity.email && config.admins.has(identity.email.toLowerCase()));
  }
  function publicAccount(account) {
    return { id: account.id, name: account.name, email: account.email, profileId: account.profileId, profileName: account.profileName,
      isAdmin: isAdmin(account), providers: account.identities.map(identity => identity.provider) };
  }
  function session(request) {
    const account = accounts.session(parseCookies(request.headers.cookie)[sessionCookie]);
    return account ? publicAccount(account) : null;
  }
  // Rejects cross-site state-changing requests in addition to SameSite cookies.
  function sameOrigin(request) {
    const origin = request.headers.origin;
    if (!origin || origin === 'null') return request.headers['sec-fetch-site'] ? ['same-origin', 'none'].includes(request.headers['sec-fetch-site']) : true;
    try { return origin === expectedOrigin || new URL(origin).host === request.headers.host; } catch { return false; }
  }

  async function json(url, options = {}) {
    const response = await fetcher(url, { ...options, headers: { Accept: 'application/json', ...options.headers }, signal: AbortSignal.timeout(15_000) });
    let body;
    try { body = await response.json(); } catch { body = {}; }
    if (!response.ok) {
      const detail = body.error_description || body.error?.message || body.error || `HTTP ${response.status}`;
      throw new Error(`The login provider rejected the request: ${typeof detail === 'string' ? detail.split('\n')[0] : `HTTP ${response.status}`}`);
    }
    return body;
  }
  async function discover(provider) {
    if (!metadata.has(provider.id)) {
      const request = json(provider.discovery).then(meta => {
        if (!meta.issuer || !meta.authorization_endpoint || !meta.token_endpoint || !meta.jwks_uri) throw new Error(`${provider.label} discovery document is incomplete.`);
        if (provider.singleTenant && meta.issuer.includes('{tenantid}')) {
          throw new Error(`${provider.label} must use one specific tenant ID, not a multi-tenant endpoint such as "common".`);
        }
        return meta;
      });
      metadata.set(provider.id, request);
      request.catch(() => metadata.delete(provider.id));
    }
    return metadata.get(provider.id);
  }
  async function keySet(provider, meta, refresh = false) {
    if (refresh || !keySets.has(provider.id)) {
      const request = json(meta.jwks_uri).then(jwks => createLocalJWKSet(jwks));
      keySets.set(provider.id, request);
      request.catch(() => keySets.delete(provider.id));
    }
    return keySets.get(provider.id);
  }
  async function verifyIdToken(provider, meta, token, nonce) {
    if (typeof token !== 'string') throw new Error(`${provider.label} did not return an ID token.`);
    const options = { audience: provider.clientId, algorithms: ['RS256', 'ES256'], clockTolerance: 60, requiredClaims: ['sub', 'exp', 'iat'] };
    let result;
    try {
      result = await jwtVerify(token, await keySet(provider, meta), options);
    } catch (error) {
      if (error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error;
      result = await jwtVerify(token, await keySet(provider, meta, true), options);
    }
    const claims = result.payload;
    // Multi-tenant Microsoft discovery documents use an issuer template that must match the token's tenant.
    const issuer = meta.issuer.includes('{tenantid}') && typeof claims.tid === 'string' && /^[0-9a-f-]{36}$/i.test(claims.tid)
      ? meta.issuer.replace('{tenantid}', claims.tid) : meta.issuer;
    if (claims.iss !== issuer) throw new Error(`${provider.label} ID token has an unexpected issuer.`);
    if (claims.nonce !== nonce) throw new Error(`${provider.label} ID token nonce does not match this login.`);
    return claims;
  }
  async function clientSecret(provider) {
    if (provider.id !== 'apple') return provider.clientSecret;
    const key = await importPKCS8(provider.privateKey, 'ES256');
    return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: provider.keyId }).setIssuer(provider.teamId)
      .setIssuedAt().setExpirationTime('5m').setAudience('https://appleid.apple.com').setSubject(provider.clientId).sign(key);
  }

  async function authorizationUrl(provider, transaction) {
    if (provider.type === 'facebook') {
      return `https://www.facebook.com/v21.0/dialog/oauth?${new URLSearchParams({ client_id: provider.clientId,
        redirect_uri: redirectUri(provider), state: transaction.state, response_type: 'code', scope: provider.scope })}`;
    }
    const meta = await discover(provider);
    const params = new URLSearchParams({ client_id: provider.clientId, response_type: 'code', redirect_uri: redirectUri(provider),
      scope: provider.scope, state: transaction.state, nonce: transaction.nonce, ...provider.extraParams });
    if (provider.pkce !== false) {
      params.set('code_challenge', base64url(createHash('sha256').update(transaction.verifier).digest()));
      params.set('code_challenge_method', 'S256');
    }
    return `${meta.authorization_endpoint}${meta.authorization_endpoint.includes('?') ? '&' : '?'}${params}`;
  }

  async function exchange(provider, code, transaction, params) {
    if (provider.type === 'facebook') {
      const token = await json(`${FACEBOOK_GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: provider.clientId,
        client_secret: provider.clientSecret, redirect_uri: redirectUri(provider), code })}`);
      if (typeof token.access_token !== 'string') throw new Error('Facebook did not return an access token.');
      const proof = createHmac('sha256', provider.clientSecret).update(token.access_token).digest('hex');
      const me = await json(`${FACEBOOK_GRAPH}/me?${new URLSearchParams({ fields: 'id,name,email', appsecret_proof: proof })}`,
        { headers: { Authorization: `Bearer ${token.access_token}` } });
      if (typeof me.id !== 'string' || !me.id) throw new Error('Facebook did not return a user ID.');
      const email = typeof me.email === 'string' ? me.email.toLowerCase() : null;
      return { subject: me.id, email, emailVerified: false, name: displayName(me, email, 'Facebook user') };
    }
    const meta = await discover(provider);
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(provider),
      client_id: provider.clientId, client_secret: await clientSecret(provider) });
    if (provider.pkce !== false) body.set('code_verifier', transaction.verifier);
    const tokens = await json(meta.token_endpoint, { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    const claims = await verifyIdToken(provider, meta, tokens.id_token, transaction.nonce);
    let email = typeof claims.email === 'string' ? claims.email : null;
    // Entra ID omits "email" for accounts without a mailbox; the sign-in name is the work address.
    if (!email && provider.singleTenant && typeof claims.preferred_username === 'string' && isEmail(claims.preferred_username)) email = claims.preferred_username;
    email = email?.toLowerCase() || null;
    const emailVerified = provider.trustedEmail ? Boolean(email) : claims.email_verified === true || claims.email_verified === 'true';
    let user = {};
    // Apple sends the user's name only on the very first authorization, outside the ID token.
    try { user = params.get('user') ? JSON.parse(params.get('user')) : {}; } catch {}
    const appleName = [user.name?.firstName, user.name?.lastName].filter(item => typeof item === 'string').join(' ');
    return { subject: claims.sub, email, emailVerified, name: displayName(appleName ? { name: appleName } : claims, email, `${provider.label} user`) };
  }

  function startSession(response, account, location) {
    const token = accounts.createSession(account.id, config.sessionDays);
    const cookies = [cookie(sessionCookie, token, Math.round(config.sessionDays * 86_400)), cookie(transactionCookie, '', 0, transactionSameSite)];
    if (location) {
      response.writeHead(303, { Location: location, 'Set-Cookie': cookies });
      response.end();
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookies });
      response.end(JSON.stringify({ account: publicAccount(accounts.account(account.id)) }));
    }
  }
  function loginError(response, message) {
    response.writeHead(303, { Location: `/login?${new URLSearchParams({ error: message })}`,
      'Set-Cookie': cookie(transactionCookie, '', 0, transactionSameSite) });
    response.end();
  }
  function credentials(input) {
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!isEmail(email) || email.length > 254) throw new InputError('Enter a valid email address.');
    if (typeof input.password !== 'string' || input.password.length < PASSWORD_MIN || input.password.length > PASSWORD_MAX) {
      throw new InputError(`Password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
    }
    return { email, password: input.password };
  }

  async function handle(request, response, url) {
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const loginRoute = url.pathname.match(/^\/auth\/login\/([a-z]+)$/);
    const callbackRoute = url.pathname.match(/^\/auth\/callback\/([a-z]+)$/);
    if (url.pathname === '/auth/providers' && request.method === 'GET') {
      return send(200, { providers: config.providers.map(({ id, label }) => ({ id, label })), password: config.password,
        boschConfigured: providers.has('bosch') });
    }
    if (loginRoute && request.method === 'GET') {
      const provider = providers.get(loginRoute[1]);
      if (!provider) return loginError(response, 'This login provider is not configured.');
      for (const [key, item] of pending) if (item.expires < now()) pending.delete(key);
      if (pending.size > 10_000) return loginError(response, 'Too many logins in progress. Try again in a few minutes.');
      const transaction = { provider: provider.id, state: base64url(randomBytes(24)), nonce: base64url(randomBytes(24)),
        verifier: base64url(randomBytes(32)), expires: now() + TRANSACTION_MS };
      let location;
      try { location = await authorizationUrl(provider, transaction); }
      catch (error) {
        console.error(`Login with ${provider.label} failed:`, error.message);
        return loginError(response, `${provider.label} is currently unavailable: ${error.message}`);
      }
      pending.set(transaction.state, transaction);
      response.writeHead(302, { Location: location,
        'Set-Cookie': cookie(transactionCookie, transaction.state, TRANSACTION_MS / 1000, transactionSameSite) });
      return response.end();
    }
    if (callbackRoute && ['GET', 'POST'].includes(request.method)) {
      const provider = providers.get(callbackRoute[1]);
      if (!provider) return loginError(response, 'This login provider is not configured.');
      let params;
      try {
        params = request.method === 'POST' ? new URLSearchParams(await readBody(request)) : url.searchParams;
      } catch { return loginError(response, 'The login response was invalid.'); }
      const state = params.get('state');
      const transaction = state ? pending.get(state) : undefined;
      if (state) pending.delete(state);
      if (params.get('error')) {
        const cancelled = ['access_denied', 'user_cancelled_authorize', 'user_cancelled_login'].includes(params.get('error'));
        return loginError(response, cancelled ? 'Login was cancelled.' : `${provider.label} login failed: ${(params.get('error_description') || params.get('error')).slice(0, 200)}`);
      }
      const bound = transaction && parseCookies(request.headers.cookie)[transactionCookie] === state;
      if (!bound || transaction.provider !== provider.id || transaction.expires < now() || !params.get('code')) {
        return loginError(response, 'The login session expired or was started in another browser. Please try again.');
      }
      try {
        const identity = await exchange(provider, params.get('code'), transaction, params);
        let account = accounts.identity(provider.id, identity.subject);
        if (account) accounts.updateIdentity(provider.id, identity.subject, identity);
        else account = accounts.create({ provider: provider.id, ...identity });
        return startSession(response, account, '/');
      } catch (error) {
        console.error(`Login with ${provider.label} failed:`, error.message);
        return loginError(response, `${provider.label} login failed. ${error instanceof InputError ? error.message : 'Please try again or contact an administrator.'}`);
      }
    }
    if (url.pathname === '/auth/logout' && request.method === 'POST') {
      accounts.deleteSession(parseCookies(request.headers.cookie)[sessionCookie]);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookie(sessionCookie, '', 0) });
      return response.end(JSON.stringify({ signedOut: true }));
    }
    if (url.pathname === '/auth/password/register' && request.method === 'POST') {
      if (!config.password) throw new InputError('Email and password login is disabled.', 404);
      const input = await readJsonBody(request);
      const { email, password } = credentials(input);
      const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : email.split('@')[0];
      if (name.length > 80) throw new InputError('Name must be at most 80 characters.');
      if (accounts.identity('password', email)) throw new InputError('An account with this email already exists. Sign in instead.', 409);
      const account = accounts.create({ provider: 'password', subject: email, name, email, passwordHash: await hashPassword(password) });
      return startSession(response, account);
    }
    if (url.pathname === '/auth/password/login' && request.method === 'POST') {
      if (!config.password) throw new InputError('Email and password login is disabled.', 404);
      const input = await readJsonBody(request);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      const password = typeof input.password === 'string' ? input.password.slice(0, PASSWORD_MAX) : '';
      const failure = failures.get(email);
      if (failure && failure.since + LOGIN_FAILURE_WINDOW_MS < now()) failures.delete(email);
      if ((failures.get(email)?.count || 0) >= LOGIN_FAILURE_LIMIT) {
        throw new InputError('Too many failed sign-in attempts. Wait 15 minutes and try again.', 429);
      }
      const account = email ? accounts.identity('password', email) : undefined;
      dummyHash ??= await hashPassword(randomBytes(16).toString('hex'));
      // Unknown emails still cost one hash so response timing does not reveal registered addresses.
      const valid = await verifyPassword(password, account?.passwordHash || dummyHash) && Boolean(account?.passwordHash);
      if (!valid) {
        const entry = failures.get(email) || { count: 0, since: now() };
        entry.count++;
        failures.set(email, entry);
        if (failures.size > 50_000) failures.delete(failures.keys().next().value);
        throw new InputError('Email or password is incorrect.', 401);
      }
      failures.delete(email);
      return startSession(response, account);
    }
    throw new InputError('Endpoint not found.', 404);
  }

  return { handle, session, sameOrigin, publicAccount: account => publicAccount(account) };
}
