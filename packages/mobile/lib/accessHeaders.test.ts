import { describe, expect, test } from 'bun:test';
import {
  MAX_ACCESS_HEADERS,
  REDACTED,
  accessHeadersFor,
  headerNameError,
  headerValueError,
  headerWebSocket,
  headersFromRows,
  isProxyDenial,
  isProxySocketError,
  originOf,
  parseStoredAccessHeaders,
  redactAccessHeaders,
  sameAccessHeaders,
  serializeAccessHeaders,
  validateAccessHeaders,
  withAccessHeaders,
} from './accessHeaders';
import { accessProxyError, probeServer, sameServer } from './serverUrl';

const SERVER = 'https://convex.example.com';
const CF = [
  { name: 'CF-Access-Client-Id', value: 'abc123.access' },
  { name: 'CF-Access-Client-Secret', value: 's3cr3t-value-0123456789' },
];

describe('header validation', () => {
  test('accepts the Cloudflare Access and Pangolin header names', () => {
    for (const name of ['CF-Access-Client-Id', 'CF-Access-Client-Secret', 'P-Access-Token-Id', 'P-Access-Token', 'X-Custom_1']) {
      expect(headerNameError(name)).toBeNull();
    }
  });

  test('refuses the names Convex auth, cookies and the socket handshake own, in any case', () => {
    for (const name of ['Authorization', 'authorization', 'COOKIE', 'Host', 'origin', 'Connection', 'Upgrade', 'Sec-WebSocket-Key', 'sec-websocket-protocol', 'SEC-WEBSOCKET-VERSION', 'Content-Type', 'Content-Length', 'Transfer-Encoding']) {
      expect(headerNameError(name)).toContain("can't be an access header");
    }
  });

  test('refuses names that are not header tokens', () => {
    for (const name of ['', '  ', 'Bad Name', 'Bad:Name', 'Bad\nName', '\u00dcnicode', 'a(b)', 'x'.repeat(200)]) {
      expect(headerNameError(name)).not.toBeNull();
    }
  });

  test('refuses values with line breaks, control characters or non-ASCII', () => {
    expect(headerValueError('X', 'fine value')).toBeNull();
    for (const value of ['', '   ', 'a\r\nInjected: 1', 'a\nb', 'a\u0000b', 'caf\u00e9', 'x'.repeat(5000)]) {
      expect(headerValueError('X', value)).not.toBeNull();
    }
  });

  test('validateAccessHeaders trims, drops empty rows and refuses duplicates and too many', () => {
    expect(validateAccessHeaders([{ name: ' P-Access-Token ', value: ' tok ' }, { name: '', value: '' }])).toEqual({ ok: true, headers: [{ name: 'P-Access-Token', value: 'tok' }] });
    const dup = validateAccessHeaders([{ name: 'X-A', value: '1' }, { name: 'x-a', value: '2' }]);
    expect(dup.ok).toBe(false);
    const many = validateAccessHeaders(Array.from({ length: MAX_ACCESS_HEADERS + 1 }, (_, i) => ({ name: `X-${i}`, value: 'v' })));
    expect(many.ok).toBe(false);
    expect(validateAccessHeaders([{ name: 'Cookie', value: 'a=b' }]).ok).toBe(false);
    expect(validateAccessHeaders([{ name: 'X-A', value: '' }]).ok).toBe(false);
  });
});

describe('storage', () => {
  test('round-trips for the same server and yields nothing for another one', () => {
    const raw = serializeAccessHeaders(SERVER, CF);
    expect(parseStoredAccessHeaders(raw, 'https://Convex.Example.com/', sameServer)).toEqual(CF);
    expect(parseStoredAccessHeaders(raw, 'https://other.example.com', sameServer)).toEqual([]);
  });

  test('a stored value that is unreadable or fails validation yields nothing', () => {
    expect(parseStoredAccessHeaders(null, SERVER, sameServer)).toEqual([]);
    expect(parseStoredAccessHeaders('{not json', SERVER, sameServer)).toEqual([]);
    expect(parseStoredAccessHeaders(JSON.stringify({ url: SERVER, headers: [{ name: 'Authorization', value: 'x' }] }), SERVER, sameServer)).toEqual([]);
  });

  test('form rows keep a saved value only for the server it was saved for', () => {
    const rows = [{ name: 'P-Access-Token', value: '', saved: 'old' }, { name: 'X-B', value: 'typed', saved: 'older' }];
    expect(headersFromRows(rows, true)).toEqual([{ name: 'P-Access-Token', value: 'old' }, { name: 'X-B', value: 'typed' }]);
    expect(headersFromRows(rows, false)).toEqual([{ name: 'P-Access-Token', value: '' }, { name: 'X-B', value: 'typed' }]);
    expect(sameAccessHeaders(CF, [...CF])).toBe(true);
    expect(sameAccessHeaders(CF, [CF[1], CF[0]])).toBe(false);
  });
});

describe('origin matching', () => {
  test('originOf normalizes scheme, case and default ports, and maps ws to http', () => {
    expect(originOf('https://Convex.Example.com/api/1/sync')).toBe('https://convex.example.com');
    expect(originOf('wss://convex.example.com:443/api/sync')).toBe('https://convex.example.com');
    expect(originOf('ws://localhost:3210/x')).toBe('http://localhost:3210');
    expect(originOf('https://convex.example.com:8443')).toBe('https://convex.example.com:8443');
    expect(originOf('https://user:pw@convex.example.com/')).toBeNull();
    expect(originOf('file:///tmp/a.png')).toBeNull();
    expect(originOf('data:image/png;base64,AAAA')).toBeNull();
  });

  test('headers go only to the exact origin of the server', () => {
    expect(accessHeadersFor(`${SERVER}/api/storage/abc`, SERVER, CF)).toEqual({ 'CF-Access-Client-Id': 'abc123.access', 'CF-Access-Client-Secret': 's3cr3t-value-0123456789' });
    expect(accessHeadersFor('wss://convex.example.com/api/1.36.1/sync', SERVER, CF)).not.toBeNull();
    for (const url of [
      'https://example.com/x',
      'https://evil.convex.example.com/x',
      'https://convex.example.com.evil.com/x',
      'http://convex.example.com/x',
      'https://convex.example.com:8443/x',
      'https://codecast.sh/x',
      'https://convex.example.com@evil.com/x',
    ]) {
      expect(accessHeadersFor(url, SERVER, CF)).toBeNull();
    }
    expect(accessHeadersFor(`${SERVER}/x`, SERVER, [])).toBeNull();
  });
});

type Call = { input: unknown; init?: { headers?: Record<string, string> } };

function fakeFetch(res: { status?: number; contentType?: string; url?: string } = {}) {
  const calls: Call[] = [];
  const fn = async (input: unknown, init?: any) => {
    calls.push({ input, init });
    return {
      status: res.status ?? 200,
      url: res.url ?? (typeof input === 'string' ? input : ''),
      headers: new Headers(res.contentType ? { 'content-type': res.contentType } : {}),
    } as unknown as Response;
  };
  return { fn, calls };
}

describe('withAccessHeaders', () => {
  test('adds the headers on the server origin and keeps the caller own', async () => {
    const { fn, calls } = fakeFetch();
    const wrapped = withAccessHeaders(fn, { serverUrl: SERVER, headers: CF });
    await wrapped(`${SERVER}/api/storage/upload?token=1`, { method: 'POST', headers: { 'Content-Type': 'image/png' } });
    expect(calls[0].init?.headers).toEqual({ 'Content-Type': 'image/png', 'CF-Access-Client-Id': 'abc123.access', 'CF-Access-Client-Secret': 's3cr3t-value-0123456789' });
  });

  test('never replaces a header the caller set', async () => {
    const { fn, calls } = fakeFetch();
    const wrapped = withAccessHeaders(fn, { serverUrl: SERVER, headers: CF });
    await wrapped(`${SERVER}/api/query`, { headers: new Headers({ 'cf-access-client-id': 'mine' }) });
    expect(calls[0].init?.headers?.['cf-access-client-id']).toBe('mine');
    expect(calls[0].init?.headers?.['CF-Access-Client-Id']).toBeUndefined();
  });

  test('passes other origins through untouched', async () => {
    const { fn, calls } = fakeFetch();
    const wrapped = withAccessHeaders(fn, { serverUrl: SERVER, headers: CF });
    const init = { method: 'PUT', headers: { 'Content-Type': 'video/mp4' } };
    await wrapped('https://r2.example.net/upload?sig=x', init);
    await wrapped('file:///var/mobile/a.m4a');
    expect(calls[0].init).toBe(init);
    expect(calls[1].init).toBeUndefined();
  });

  test('reads the url of a Request-like input', async () => {
    const { fn, calls } = fakeFetch();
    const wrapped = withAccessHeaders(fn, { serverUrl: SERVER, headers: CF });
    await wrapped({ url: `${SERVER}/api/action`, headers: new Headers({ 'X-Own': '1' }) });
    expect(calls[0].init?.headers).toMatchObject({ 'x-own': '1', 'CF-Access-Client-Secret': 's3cr3t-value-0123456789' });
  });

  test('reports a proxy denial from the server origin only and throws it as transient', async () => {
    const denied: number[] = [];
    const html = fakeFetch({ status: 403, contentType: 'text/html; charset=utf-8' });
    await expect(withAccessHeaders(html.fn, { serverUrl: SERVER, headers: CF, onDenied: (s) => denied.push(s) })(`${SERVER}/api/query`)).rejects.toThrow(TypeError);
    const elsewhere = fakeFetch({ status: 403, contentType: 'text/html' });
    await withAccessHeaders(elsewhere.fn, { serverUrl: SERVER, headers: CF, onDenied: (s) => denied.push(s) })('https://other.example.com/x');
    const convexAuth = fakeFetch({ status: 401, contentType: 'application/json' });
    await withAccessHeaders(convexAuth.fn, { serverUrl: SERVER, headers: CF, onDenied: (s) => denied.push(s) })(`${SERVER}/api/query`);
    expect(denied).toEqual([403]);
  });

  test('throws a cross-origin login page instead of returning HTML to the auth parser', async () => {
    const denied: number[] = [];
    const login = fakeFetch({ status: 200, contentType: 'text/html', url: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' });
    await expect(withAccessHeaders(login.fn, { serverUrl: SERVER, headers: CF, onDenied: (s) => denied.push(s) })(`${SERVER}/api/action`)).rejects.toThrow(TypeError);
    expect(denied).toEqual([200]);
  });
});

describe('proxy denial classification', () => {
  test('a 401/403/407 without Convex JSON is the proxy', () => {
    expect(isProxyDenial({ status: 403, contentType: 'text/html' }, SERVER)).toBe(true);
    expect(isProxyDenial({ status: 401, contentType: null }, SERVER)).toBe(true);
    expect(isProxyDenial({ status: 407, contentType: 'text/plain' }, SERVER)).toBe(true);
  });

  test('a Convex auth answer is not the proxy', () => {
    expect(isProxyDenial({ status: 401, contentType: 'application/json' }, SERVER)).toBe(false);
    expect(isProxyDenial({ status: 200, contentType: 'application/json' }, SERVER)).toBe(false);
    expect(isProxyDenial({ status: 560, contentType: 'application/json' }, SERVER)).toBe(false);
  });

  test('a login page on another origin is the proxy', () => {
    expect(isProxyDenial({ status: 200, contentType: 'text/html', finalUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' }, SERVER)).toBe(true);
    expect(isProxyDenial({ status: 200, contentType: 'text/html', finalUrl: `${SERVER}/cli/a/page` }, SERVER)).toBe(false);
  });

  test('a redirect that was not followed, by where it points', () => {
    const at = (status: number, location: string | null) => isProxyDenial({ status, contentType: 'text/html', location }, SERVER);
    expect(at(302, 'https://team.cloudflareaccess.com/cdn-cgi/access/login')).toBe(true);
    expect(isProxyDenial({ status: 303, contentType: null, location: '//login.example.org/' }, SERVER)).toBe(true);
    expect(at(302, '/login')).toBe(false);
    expect(at(302, `${SERVER}/login`)).toBe(false);
    expect(at(302, null)).toBe(false);
    expect(at(302, 'http://[')).toBe(false);
    expect(at(201, 'https://team.cloudflareaccess.com/')).toBe(false);
  });

  test('a refused socket handshake is the proxy', () => {
    expect(isProxySocketError('Received bad response code from server: 403.')).toBe(true);
    expect(isProxySocketError('The operation could not be completed. Connection refused')).toBe(false);
    expect(isProxySocketError(undefined)).toBe(false);
  });

  test('the server check says a proxy refused the app instead of "couldn\'t reach"', async () => {
    const proxy = await probeServer(SERVER, async () => { throw accessProxyError(403); });
    expect(proxy.ok).toBe(false);
    if (!proxy.ok) expect(proxy.error).toContain('access proxy');
    const down = await probeServer(SERVER, async () => { throw new TypeError('Network request failed'); });
    if (!down.ok) expect(down.error).toContain("Couldn't reach");
  });
});

describe('headerWebSocket', () => {
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    args: unknown[];
    listeners: Record<string, ((e: unknown) => void)[]> = {};
    constructor(...args: unknown[]) {
      this.args = args;
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
  }

  test('opens the server socket with the headers as React Native options', () => {
    const Ctor = headerWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, headers: CF });
    const ws = new Ctor('wss://convex.example.com/api/1.36.1/sync') as unknown as FakeSocket;
    expect(ws.args[2]).toEqual({ headers: { 'CF-Access-Client-Id': 'abc123.access', 'CF-Access-Client-Secret': 's3cr3t-value-0123456789' } });
    expect((Ctor as unknown as typeof FakeSocket).OPEN).toBe(1);
  });

  test('opens any other socket without them', () => {
    const Ctor = headerWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, headers: CF });
    const ws = new Ctor('wss://elsewhere.example.com/socket') as unknown as FakeSocket;
    expect(ws.args[2]).toBeUndefined();
  });

  test('reports a refused handshake on the server socket', () => {
    let denied = 0;
    const Ctor = headerWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, headers: [], onDenied: () => denied++ });
    const ws = new Ctor('wss://convex.example.com/api/sync') as unknown as FakeSocket;
    for (const fn of ws.listeners.error ?? []) fn({ message: 'Received bad response code from server: 403.' });
    for (const fn of ws.listeners.error ?? []) fn({ message: 'Socket is not connected' });
    expect(denied).toBe(1);
  });
});

describe('redactAccessHeaders', () => {
  test('replaces the values in strings and under header-named keys, deep', () => {
    const event = {
      message: 'failed with CF-Access-Client-Secret: s3cr3t-value-0123456789',
      request: { headers: { 'cf-access-client-id': 'abc123.access', Accept: 'json' } },
      breadcrumbs: [{ data: { url: `${SERVER}/x?t=s3cr3t-value-0123456789` } }],
      count: 3,
    };
    const out = redactAccessHeaders(event, CF);
    expect(out.message).toBe(`failed with CF-Access-Client-Secret: ${REDACTED}`);
    expect(out.request.headers['cf-access-client-id']).toBe(REDACTED);
    expect(out.request.headers.Accept).toBe('json');
    expect(out.breadcrumbs[0].data.url).toBe(`${SERVER}/x?t=${REDACTED}`);
    expect(out.count).toBe(3);
    expect(JSON.stringify(out)).not.toContain('s3cr3t');
    expect(JSON.stringify(out)).not.toContain('abc123.access');
  });

  test('returns the same object when nothing matched and survives cycles', () => {
    const clean = { a: 'x', b: [1, 'y'] };
    expect(redactAccessHeaders(clean, CF)).toBe(clean);
    const cyclic: Record<string, unknown> = { msg: 'abc123.access' };
    cyclic.self = cyclic;
    const out = redactAccessHeaders(cyclic, CF) as Record<string, unknown>;
    expect(out.msg).toBe(REDACTED);
  });

  test('does nothing without headers', () => {
    const event = { message: 'anything' };
    expect(redactAccessHeaders(event, [])).toBe(event);
  });
});

describe('serverSources', () => {
  test('adds the headers only to a uri on the server origin', async () => {
    const { serverImageSource, serverWebSource, setServerSourceHeaders } = await import('./serverSources');
    expect(serverImageSource(`${SERVER}/api/storage/abc`)).toEqual({ uri: `${SERVER}/api/storage/abc` });
    setServerSourceHeaders(SERVER, CF);
    expect(serverImageSource(`${SERVER}/api/storage/abc`).headers).toEqual({ 'CF-Access-Client-Id': 'abc123.access', 'CF-Access-Client-Secret': 's3cr3t-value-0123456789' });
    expect(serverWebSource(`${SERVER}/cli/a/slug?embed=1`).headers).toBeDefined();
    expect(serverImageSource('https://avatars.githubusercontent.com/u/1')).toEqual({ uri: 'https://avatars.githubusercontent.com/u/1' });
    expect(serverImageSource('file:///var/mobile/a.png')).toEqual({ uri: 'file:///var/mobile/a.png' });
    setServerSourceHeaders('', []);
  });

  test('blocks cross-origin top-level WebView redirects before they load', async () => {
    const { serverWebNavigationAllowed } = await import('./serverSources');
    const source = `${SERVER}/cli/a/slug?embed=1`;
    expect(serverWebNavigationAllowed(source, { url: `${SERVER}/cli/a/other` })).toBe(true);
    expect(serverWebNavigationAllowed(source, { url: 'about:blank' })).toBe(true);
    expect(serverWebNavigationAllowed(source, { url: 'https://cdn.example.net/x', isTopFrame: false })).toBe(true);
    for (const url of [
      'https://team.cloudflareaccess.com/cdn-cgi/access/login',
      'https://convex.example.com.evil.com/cli/a/slug',
      'https://convex.example.com@evil.com/cli/a/slug',
      'http://convex.example.com/cli/a/slug',
      'file:///tmp/page.html',
    ]) {
      expect(serverWebNavigationAllowed(source, { url })).toBe(false);
    }
  });
});
