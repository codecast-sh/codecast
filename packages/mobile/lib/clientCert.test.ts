import { describe, expect, test } from 'bun:test';
import {
  type CertDraft,
  type CertInfo,
  EMPTY_CERT_DRAFT,
  certCardLine,
  certChangeOf,
  certDate,
  certExpiry,
  certRefusalMessage,
  certRefusalOf,
  certRefusalOfPage,
  certRefusalWebSocket,
  certRefusedError,
  checkChoice,
  draftInfo,
  effectiveDraft,
  headerRecord,
  nativeCheckFetch,
  importFailureOf,
  importRefusal,
  isCertSocketError,
  withClientCertRefusal,
} from './clientCert';
import { clientCertProbeError, probeServer } from './serverUrl';

const SERVER = 'https://convex.example.com';
const NOW = Date.UTC(2026, 11, 23);
const INFO: CertInfo = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: Date.UTC(2026, 0, 1), notAfter: Date.UTC(2027, 2, 4) };
const NGINX_NONE = '<html><head><title>400 No required SSL certificate was sent</title></head><body><center><h1>400 Bad Request</h1></center><center>No required SSL certificate was sent</center><hr><center>nginx</center></body></html>';
const NGINX_BAD = '<html><head><title>400 The SSL certificate error</title></head><body><center><h1>400 Bad Request</h1></center><center>The SSL certificate error</center><hr><center>nginx</center></body></html>';

const html = (body: string, status = 400) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

describe('import refusals', () => {
  test('each native code has its own sentence', () => {
    expect(importRefusal(importFailureOf({ code: 'ERR_WRONG_PASSPHRASE' }))).toBe('Wrong passphrase');
    expect(importRefusal(importFailureOf({ code: 'ERR_NOT_P12' }))).toBe('That file is not a .p12 certificate');
    expect(importRefusal(importFailureOf({ code: 'ERR_NO_KEY' }))).toBe('That file has no private key');
    expect(importRefusal(importFailureOf({ code: 'ERR_NO_CERT' }))).toBe('That file has no certificate');
    expect(importRefusal(importFailureOf({ code: 'ERR_UNSUPPORTED_P12' }))).toBe("iOS can't read that file's encryption. Export it again in the legacy format");
    expect(importRefusal(importFailureOf({ code: 'ERR_UNREADABLE' }))).toBe("Couldn't read that file");
  });

  test('anything else is a plain failure, and the error text is never used', () => {
    for (const err of [null, undefined, 'boom', new Error('secret-passphrase-123'), { code: 'ERR_SOMETHING' }, { code: 7 }]) {
      expect(importFailureOf(err)).toBe('unavailable');
    }
    expect(importRefusal(importFailureOf(new Error('secret-passphrase-123')))).not.toContain('secret-passphrase-123');
  });
});

describe('the row', () => {
  test('shows the expiry, and says so in red once it is past or not yet valid', () => {
    expect(certDate(Date.UTC(2027, 2, 4))).toBe('4 Mar 2027');
    expect(certExpiry(INFO, NOW)).toEqual({ text: 'Expires 4 Mar 2027', expired: false });
    expect(certExpiry(INFO, Date.UTC(2027, 2, 5))).toEqual({ text: 'Expired 4 Mar 2027', expired: true });
    expect(certExpiry(INFO, Date.UTC(2025, 5, 1))).toEqual({ text: 'Valid from 1 Jan 2026', expired: true });
  });

  test('the connect card names the certificate, and an expired one says so', () => {
    expect(certCardLine(INFO, NOW)).toEqual({ text: 'With certificate Alice Phone', expired: false });
    expect(certCardLine(INFO, Date.UTC(2028, 0, 1))).toEqual({ text: 'With expired certificate Alice Phone', expired: true });
  });
});

describe('what the form holds', () => {
  const saved: CertDraft = { saved: INFO, staged: null, removed: false };
  const staged = { handle: 'h1', info: { ...INFO, subject: 'Bob Laptop' } };

  test('the identity shown is the staged one, else the saved one unless removed', () => {
    expect(draftInfo(EMPTY_CERT_DRAFT)).toBeNull();
    expect(draftInfo(saved)).toEqual(INFO);
    expect(draftInfo({ ...saved, staged })).toEqual(staged.info);
    expect(draftInfo({ ...saved, removed: true })).toBeNull();
  });

  test('connect replaces, removes or leaves the stored identity', () => {
    expect(certChangeOf(saved)).toBeNull();
    expect(certChangeOf(EMPTY_CERT_DRAFT)).toBeNull();
    expect(certChangeOf({ ...saved, staged })).toEqual({ kind: 'set', handle: 'h1' });
    expect(certChangeOf({ ...saved, removed: true })).toEqual({ kind: 'remove' });
    // Nothing stored, nothing to remove.
    expect(certChangeOf({ saved: null, staged: null, removed: true })).toBeNull();
  });

  test('a check presents the staged identity, else the stored one unless removed', () => {
    expect(checkChoice(saved)).toEqual({ handle: null, keepStored: true });
    expect(checkChoice({ ...saved, staged })).toEqual({ handle: 'h1', keepStored: false });
    expect(checkChoice({ ...saved, removed: true })).toEqual({ handle: null, keepStored: false });
    expect(checkChoice(EMPTY_CERT_DRAFT)).toEqual({ handle: null, keepStored: true });
  });

  test('an edited address never inherits the old server\'s removal or saved identity', () => {
    const removed: CertDraft = { saved: INFO, staged: null, removed: true };
    expect(effectiveDraft(removed, true, INFO).removed).toBe(true);
    const other = effectiveDraft(removed, false, null);
    expect(other).toEqual({ saved: null, locked: false, staged: null, removed: false });
    expect(certChangeOf(other)).toBeNull();
    // A server already on the list keeps its own.
    const own: CertInfo = { ...INFO, subject: 'Other Server Cert' };
    expect(effectiveDraft(saved, false, own).saved).toEqual(own);
    // An identity the keychain cannot read yet is stored, not none: removing it is a change, and the row says so.
    const locked = effectiveDraft({ ...saved, removed: true }, true, 'locked');
    expect(locked).toEqual({ saved: null, locked: true, staged: null, removed: true });
    expect(certChangeOf(locked)).toEqual({ kind: 'remove' });
    expect(certChangeOf({ ...locked, removed: false })).toBeNull();
    expect(draftInfo(locked)).toBeNull();
    // A staged identity was picked for the address typed.
    expect(effectiveDraft({ ...saved, staged }, false, null).staged).toEqual(staged);
  });
});

describe('the proxy\'s page', () => {
  test('reads nginx\'s two refusals', () => {
    expect(certRefusalOfPage({ status: 400, contentType: 'text/html', body: NGINX_NONE })).toBe('required');
    expect(certRefusalOfPage({ status: 400, contentType: 'text/html; charset=utf-8', body: NGINX_BAD })).toBe('rejected');
  });

  test('leaves every other 400, and any other status, as it came', () => {
    expect(certRefusalOfPage({ status: 400, contentType: 'text/html', body: '<h1>400 Bad Request</h1>' })).toBeNull();
    expect(certRefusalOfPage({ status: 400, contentType: 'application/json', body: '{"error":"No required SSL certificate was sent"}' })).toBeNull();
    expect(certRefusalOfPage({ status: 403, contentType: 'text/html', body: NGINX_NONE })).toBeNull();
    expect(certRefusalOfPage({ status: 400, contentType: null, body: NGINX_NONE })).toBeNull();
  });
});

describe('a refused request', () => {
  const calls: string[] = [];
  const ok = (body = 'ok') => async (input: any) => {
    calls.push(String(input));
    return new Response(body, { status: 200 });
  };

  test('is a TypeError that names the server and the setting', () => {
    const err = certRefusedError(SERVER, 'required');
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toBe('convex.example.com needs a certificate. See Settings > Servers');
    expect(certRefusalMessage(SERVER, 'rejected')).toBe('convex.example.com refused the certificate. See Settings > Servers');
    expect(certRefusalOf(err)).toBe('required');
    expect(certRefusalOf(new TypeError('Network request failed'))).toBeNull();
    expect(certRefusalOf(null)).toBeNull();
  });

  test('a connection the native layer says the certificate ended is reported', async () => {
    const reported: string[] = [];
    const fetcher = withClientCertRefusal(async () => { throw new TypeError('Network request failed'); }, {
      serverUrl: SERVER,
      takeRefusal: () => 'rejected',
      onRefused: (kind) => reported.push(kind),
    });
    const err = await fetcher(`${SERVER}/api/query`).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(certRefusalOf(err)).toBe('rejected');
    expect(reported).toEqual(['rejected']);
  });

  test('any other failure keeps its own error', async () => {
    const original = new TypeError('Network request failed');
    const fetcher = withClientCertRefusal(async () => { throw original; }, { serverUrl: SERVER, takeRefusal: () => null });
    expect(await fetcher(`${SERVER}/api/query`).catch((e) => e)).toBe(original);
    const broken = withClientCertRefusal(async () => { throw original; }, { serverUrl: SERVER, takeRefusal: () => { throw new Error('native gone'); } });
    expect(await broken(`${SERVER}/api/query`).catch((e) => e)).toBe(original);
  });

  test('nginx\'s page is a refusal, whichever of its two it is', async () => {
    const reported: string[] = [];
    for (const [body, kind] of [[NGINX_NONE, 'required'], [NGINX_BAD, 'rejected']] as const) {
      const fetcher = withClientCertRefusal(async () => html(body), { serverUrl: SERVER, takeRefusal: () => null, onRefused: (k) => reported.push(k) });
      expect(certRefusalOf(await fetcher(`${SERVER}/api/query`).catch((e) => e))).toBe(kind);
    }
    expect(reported).toEqual(['required', 'rejected']);
  });

  test('any other 400, or the same words in a 200, goes through', async () => {
    const other = withClientCertRefusal(async () => html('<h1>400 Bad Request</h1>'), { serverUrl: SERVER, takeRefusal: () => null });
    expect((await other(`${SERVER}/api/query`)).status).toBe(400);
    const fine = withClientCertRefusal(async () => html(NGINX_NONE, 200), { serverUrl: SERVER, takeRefusal: () => null });
    expect((await fine(`${SERVER}/api/query`)).status).toBe(200);
  });

  test('the page is still readable by the caller of a 400 that is not a refusal', async () => {
    const other = withClientCertRefusal(async () => html('<h1>teapot</h1>'), { serverUrl: SERVER, takeRefusal: () => null });
    expect(await (await other(`${SERVER}/x`)).text()).toBe('<h1>teapot</h1>');
  });

  test('requests to another origin pass through untouched, and never ask the native layer', async () => {
    let asked = 0;
    const fetcher = withClientCertRefusal(
      async (input: any) => {
        calls.push(String(input));
        throw new TypeError('Network request failed');
      },
      { serverUrl: SERVER, takeRefusal: () => { asked++; return 'required'; } },
    );
    const err = await fetcher('https://elsewhere.example.com/x').catch((e) => e);
    expect(certRefusalOf(err)).toBeNull();
    expect(asked).toBe(0);
    const page = withClientCertRefusal(async () => html(NGINX_NONE), { serverUrl: SERVER, takeRefusal: () => null });
    expect((await page('https://elsewhere.example.com/x')).status).toBe(400);
    // The same host on another port is another origin.
    expect((await page(`${SERVER}:8443/x`)).status).toBe(400);
  });

  test('a successful request is returned as it came', async () => {
    const fetcher = withClientCertRefusal(ok('hello'), { serverUrl: SERVER, takeRefusal: () => 'required' });
    expect(await (await fetcher(`${SERVER}/api/query`)).text()).toBe('hello');
  });
});

describe('a refused socket', () => {
  class FakeSocket {
    args: unknown[];
    listeners: Record<string, ((e: unknown) => void)[]> = {};
    constructor(...args: unknown[]) {
      this.args = args;
    }
    addEventListener(name: string, fn: (e: unknown) => void) {
      (this.listeners[name] ??= []).push(fn);
    }
    fail(message: string) {
      for (const fn of this.listeners.error ?? []) fn({ message });
    }
  }

  const wrap = (takeRefusal: () => 'required' | 'rejected' | null, reported: string[], holdsCert = true) =>
    certRefusalWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, holdsCert, takeRefusal, onRefused: (k) => reported.push(k) });

  test('passes its arguments, access headers included, to the socket underneath', () => {
    const Ctor = wrap(() => null, []);
    const ws = new Ctor('wss://convex.example.com/api/1/sync', undefined, { headers: { 'X-A': 'b' } } as any) as unknown as FakeSocket;
    expect(ws.args[2]).toEqual({ headers: { 'X-A': 'b' } });
  });

  test('reports what the native layer read, else what the error says', () => {
    const reported: string[] = [];
    const Ctor = wrap(() => 'required', reported);
    (new Ctor('wss://convex.example.com/sync') as unknown as FakeSocket).fail('anything');
    const Fallback = wrap(() => null, reported);
    (new Fallback('wss://convex.example.com/sync') as unknown as FakeSocket).fail('The operation couldn’t be completed. (OSStatus error -9825.)');
    (new Fallback('wss://convex.example.com/sync') as unknown as FakeSocket).fail('Connection refused');
    expect(reported).toEqual(['required', 'rejected']);
  });

  test('a phone that holds no certificate is told one is needed, not that its own was refused', () => {
    const reported: string[] = [];
    (new (wrap(() => null, reported, false))('wss://convex.example.com/sync') as unknown as FakeSocket).fail('OSStatus error -9829');
    expect(reported).toEqual(['required']);
  });

  test('asks for the refusal of its own origin, from when the socket was made', () => {
    const asked: Array<[string, number]> = [];
    const before = Date.now();
    const Ctor = certRefusalWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, holdsCert: true, takeRefusal: (origin, since) => { asked.push([origin, since]); return null; }, onRefused: () => {} });
    (new Ctor('wss://convex.example.com/sync') as unknown as FakeSocket).fail('closed');
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe(SERVER);
    expect(asked[0][1]).toBeGreaterThanOrEqual(before);
  });

  test('a socket that never opened and named nothing reports the handshake failure, once per failure', () => {
    const failed: string[] = [];
    const reported: string[] = [];
    const Ctor = certRefusalWebSocket(FakeSocket as unknown as typeof WebSocket, { serverUrl: SERVER, holdsCert: true, takeRefusal: () => null, onRefused: (k) => reported.push(k), onHandshakeFailed: (u) => failed.push(u) });
    (new Ctor('wss://convex.example.com/api/1/sync') as unknown as FakeSocket).fail('Connection refused');
    expect(failed).toEqual(['wss://convex.example.com/api/1/sync']);
    // One that was open is a dropped connection, not a handshake.
    const live = new Ctor('wss://convex.example.com/api/1/sync') as unknown as FakeSocket;
    for (const fn of live.listeners.open ?? []) fn({});
    live.fail('lost');
    expect(failed).toHaveLength(1);
    // One whose reason is already known is not asked about again.
    (new Ctor('wss://convex.example.com/api/1/sync') as unknown as FakeSocket).fail('OSStatus error -9829');
    expect(failed).toHaveLength(1);
    expect(reported).toEqual(['rejected']);
  });

  test('a socket to another origin is not watched', () => {
    const reported: string[] = [];
    const Ctor = wrap(() => 'required', reported);
    const ws = new Ctor('wss://elsewhere.example.com/sync') as unknown as FakeSocket;
    expect(ws.listeners.error).toBeUndefined();
    expect(reported).toEqual([]);
  });

  test('knows the TLS alerts of a certificate from the rest', () => {
    for (const message of ['OSStatus error -9825', 'OSStatus error -9829', 'error -9842', 'NSURLErrorDomain -1205', 'Code=-1206', 'OSStatus error -9832']) {
      expect(isCertSocketError(message)).toBe(true);
    }
    for (const message of ['Received bad response code from server: 403.', 'Connection refused', 'The request timed out.', 'The operation couldn’t be completed. (OSStatus error -9824.)', 'OSStatus error -9812', 'OSStatus error -9806', 'OSStatus error -9807', 'OSStatus error -9843', 'error -9830', undefined, 12]) {
      expect(isCertSocketError(message)).toBe(false);
    }
  });
});

describe('a refusal is read for the request that failed', () => {
  test('from its own origin and from when the request began', async () => {
    const asked: Array<[string, number]> = [];
    const before = Date.now();
    const fetcher = withClientCertRefusal(async () => { throw new TypeError('Network request failed'); }, {
      serverUrl: SERVER,
      takeRefusal: (origin, since) => { asked.push([origin, since]); return null; },
    });
    await fetcher(`${SERVER}/api/query`).catch(() => {});
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe(SERVER);
    expect(asked[0][1]).toBeGreaterThanOrEqual(before);
    expect(asked[0][1]).toBeLessThanOrEqual(Date.now());
  });
});

describe('headers in any shape', () => {
  test('become one record', () => {
    expect(headerRecord(undefined)).toEqual({});
    expect(headerRecord({ A: 'b', N: 1 })).toEqual({ A: 'b', N: '1' });
    expect(headerRecord([['A', 'b'], ['C', 'd']])).toEqual({ A: 'b', C: 'd' });
    expect(headerRecord(new Headers({ A: 'b' }))).toEqual({ a: 'b' });
    expect(headerRecord(new Map([['A', 'b']]))).toEqual({ A: 'b' });
  });
});

describe('the fetch of a check', () => {
  const REPLY = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"status":"success"}' };
  type Opts = Parameters<Parameters<typeof nativeCheckFetch>[0]>[0];
  const make = (run: (o: Opts) => Promise<typeof REPLY>, extra: { handle?: string | null; key?: string | null; passthrough?: () => Promise<Response> } = {}) =>
    nativeCheckFetch(run, {
      serverUrl: SERVER,
      handle: extra.handle === undefined ? 'h1' : extra.handle,
      key: extra.key === undefined ? 'k' : extra.key,
      timeoutMs: 7000,
      passthrough: extra.passthrough ?? (async () => new Response('through')),
    });
  const err = (code: string) => Object.assign(new Error('native'), { code });

  test('goes to the native check with its method, headers, body, timeout and the staged identity', async () => {
    const seen: Opts[] = [];
    const fetcher = make(async (o) => { seen.push(o); return REPLY; });
    const res = await fetcher(`${SERVER}/api/query`, { method: 'post', headers: { 'X-Gate': 'g' }, body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'success' });
    expect(seen).toEqual([{ url: `${SERVER}/api/query`, method: 'POST', headers: { 'X-Gate': 'g' }, body: '{"a":1}', timeoutMs: 7000, handle: 'h1', key: null }]);
  });

  test('presents the stored identity when nothing is staged, and none when neither is held', async () => {
    const seen: Opts[] = [];
    await make(async (o) => { seen.push(o); return REPLY; }, { handle: null })(`${SERVER}/x`);
    await make(async (o) => { seen.push(o); return REPLY; }, { handle: null, key: null })(`${SERVER}/x`);
    expect(seen.map((o) => [o.handle, o.key])).toEqual([[null, 'k'], [null, null]]);
  });

  test('says which refusal, a locked keychain, or a plain network failure', async () => {
    const fail = (code: string) => make(async () => { throw err(code); })(`${SERVER}/x`).catch((e: unknown) => e) as Promise<Error & { clientCertLocked?: boolean }>;
    expect(certRefusalOf(await fail('ERR_CERT_REQUIRED'))).toBe('required');
    expect(certRefusalOf(await fail('ERR_CERT_REJECTED'))).toBe('rejected');
    const locked = await fail('ERR_KEYCHAIN_LOCKED');
    expect(locked.clientCertLocked).toBe(true);
    expect(locked.message).toBe('convex.example.com: unlock the phone to read the certificate');
    const plain = await fail('ERR_NETWORK');
    expect(plain.message).toBe('Network request failed');
    expect(certRefusalOf(plain)).toBeNull();
  });

  test('reads nginx\'s page from the reply', async () => {
    const page = (body: string) => make(async () => ({ status: 400, headers: { 'content-type': 'text/html' }, body }))(`${SERVER}/x`).catch((e: unknown) => e);
    expect(certRefusalOf(await page(NGINX_NONE))).toBe('required');
    expect(certRefusalOf(await page(NGINX_BAD))).toBe('rejected');
  });

  test('returns a redirect and an empty reply as they came', async () => {
    const redirect = await make(async () => ({ status: 302, headers: { location: 'https://other.example.org/x' }, body: '' }))(`${SERVER}/x`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://other.example.org/x');
    expect((await make(async () => ({ status: 204, headers: {}, body: '' }))(`${SERVER}/x`)).status).toBe(204);
  });

  test('a request to another origin goes where it was going, and one it cannot carry fails instead of using the shared session', async () => {
    let ran = 0;
    const fetcher = make(async () => { ran++; return REPLY; });
    expect(await (await fetcher('https://other.example.org/x')).text()).toBe('through');
    expect(ran).toBe(0);
    for (const bad of [[new Request(`${SERVER}/x`), undefined], [`${SERVER}/x`, { body: new Uint8Array([1]) }], [`${SERVER}/x`, { signal: { aborted: true } }]] as const) {
      expect(String(await fetcher(bad[0] as never, bad[1] as never).catch((e: unknown) => e))).toContain('Network request failed');
    }
    expect(ran).toBe(0);
  });
});

describe('the server check', () => {
  test('says which refusal it was, naming the server', async () => {
    const asked = (kind: 'required' | 'rejected') => probeServer(SERVER, async () => { throw certRefusedError(SERVER, kind); });
    expect(await asked('required')).toEqual({ ok: false, error: clientCertProbeError('convex.example.com', 'required') });
    expect((await asked('rejected') as { error: string }).error).toBe('convex.example.com refused the certificate. Use Replace');
    expect((await asked('required') as { error: string }).error).toContain('Add certificate');
  });
});
