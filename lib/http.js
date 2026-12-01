import { InputError } from './input.js';

// Returned by handlers that wrote the response themselves (files, audio, images).
export const HANDLED = Symbol('handled');

// Routes are { method, path, handler, ...options }; ':name' path segments become decoded params.
export function createRouter(routes) {
  const compiled = routes.map(route => ({
    ...route,
    pattern: new RegExp(`^${route.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`),
  }));
  return function match(method, pathname) {
    for (const route of compiled) {
      const found = route.method === method && route.pattern.exec(pathname);
      if (!found) continue;
      try {
        const params = Object.fromEntries(Object.entries(found.groups || {}).map(([key, value]) => [key, decodeURIComponent(value)]));
        return { route, params };
      } catch { throw new InputError('Invalid URL encoding.'); }
    }
    return null;
  };
}

// Switches the response to NDJSON on the first event, so earlier failures can still use their HTTP status.
export function ndjsonStream(response) {
  let started = false;
  return {
    get started() { return started; },
    write(event) {
      if (!started) {
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        started = true;
      }
      response.write(`${JSON.stringify(event)}\n`);
    },
    end(event) { response.end(`${JSON.stringify(event)}\n`); },
  };
}

export async function readJson(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw new InputError('Content-Type must be application/json.', 415);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1_000_000) throw new InputError('Request is too large (maximum 1 MB).', 413);
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Not an object');
    return parsed;
  } catch {
    throw new InputError('Request must contain a JSON object.');
  }
}
