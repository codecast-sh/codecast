import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { serializeServerList } from './serverList';
import { certRefusalOf } from './clientCert';

const SERVER = 'https://convex.example.com';
const OTHER = 'https://other.example.org';
const KEY = 'codecast.server_client_cert.convexexamplecom.https://convex.example.com';
const OTHER_KEY = 'codecast.server_client_cert.otherexampleorg.https://other.example.org';
const LIST = serializeServerList({
  defaultNs: 'default',
  servers: [
    { url: SERVER, webOrigin: null, ns: 'convexexamplecom' },
    { url: OTHER, webOrigin: null, ns: 'otherexampleorg' },
  ],
});
const INFO = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 2 };

const calls: unknown[][] = [];
let refusal: 'required' | 'rejected' | null = null;
const taken: unknown[][] = [];
const booted: string[] = [];
const described: unknown[][] = [];
let checkError: unknown = null;
let removeError: Error | null = null;
let checkReply: { status: number; headers: Record<string, string>; body: string } = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"status":"success","value":null}' };
let hooks = { fetch: true, socket: true };
const native = {
  support: () => hooks,
  stage: async () => ({ handle: 'h1', info: INFO }),
  discard: (...a: unknown[]) => calls.push(['discard', ...a]),
  discardFile: async (...a: unknown[]) => { calls.push(['discardFile', ...a]); },
  keep: (...a: unknown[]) => { calls.push(['keep', ...a]); return INFO; },
  describe: (key: string, origin: string) => { described.push([key, origin]); return key === KEY ? INFO : key === OTHER_KEY ? { locked: true } : null; },
  remove: (...a: unknown[]) => { if (removeError) throw removeError; calls.push(['remove', ...a]); },
  arm: (...a: unknown[]) => { calls.push(['arm', ...a]); return hooks; },
  cleanPicked: () => { booted.push('cleanPicked'); return 0; },
  check: async (options: unknown) => {
    calls.push(['check', options]);
    if (checkError) throw checkError;
    return checkReply;
  },
  takeRefusal: (...a: unknown[]) => { taken.push(a); const r = refusal; refusal = null; return r; },
};

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_url' ? SERVER : key === 'codecast.servers' ? LIST : null),
  setItem: () => {},
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new TypeError('Network request failed'); }) as typeof fetch;

const config = await import('./clientCertConfig');
const headers = await import('./accessHeadersConfig');

beforeEach(() => {
  calls.length = 0;
  taken.length = 0;
  checkError = null;
  removeError = null;
  refusal = null;
  hooks = { fetch: true, socket: true };
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('the boot server', () => {
  test('is armed for its exact https origin and its own key before any request', () => {
    expect(config.BOOT_CLIENT_CERT.armed).toBe(true);
    expect(config.BOOT_CLIENT_CERT.info).toEqual(INFO);
    expect(config.BOOT_CLIENT_CERT.held).toBe(true);
  });

  test('clears what an earlier launch left from the picker', () => {
    expect(booted).toEqual(['cleanPicked']);
  });

  test('the sign-in form reads what is stored under that server\'s key only', () => {
    expect(config.storedClientCert(SERVER)).toEqual(INFO);
    expect(config.storedClientCert(OTHER)).toBeNull();
    // A server the list does not hold has no key, so reads nothing.
    expect(config.storedClientCert('https://unlisted.example.net')).toBeNull();
  });

  test('every read names the origin it is for, so an item kept for another origin is never this server\'s', () => {
    described.length = 0;
    config.storedClientCert(SERVER);
    config.storedClientCert(OTHER);
    expect(described).toEqual([[KEY, SERVER], [OTHER_KEY, OTHER]]);
  });

  test('an identity the keychain cannot read yet is locked, not none', () => {
    expect(config.storedClientCertState(OTHER)).toBe('locked');
    expect(config.storedClientCertState('https://unlisted.example.net')).toBeNull();
    expect(config.storedCertDraft(OTHER)).toEqual({ saved: null, locked: true, staged: null, removed: false });
    expect(config.storedCertDraft(SERVER)).toEqual({ saved: INFO, locked: false, staged: null, removed: false });
  });
});

describe('connecting', () => {
  test('keeps a staged identity under the server\'s own key', () => {
    config.storeClientCert(OTHER, { kind: 'set', handle: 'h7' });
    expect(calls).toEqual([['keep', 'h7', OTHER_KEY, OTHER]]);
  });

  test('removes only the stored one when asked, and touches nothing otherwise', () => {
    config.storeClientCert(SERVER, { kind: 'remove' });
    config.storeClientCert(SERVER, null);
    config.storeClientCert(null, { kind: 'remove' });
    config.storeClientCert('https://unlisted.example.net', { kind: 'remove' });
    expect(calls).toEqual([['remove', KEY, SERVER]]);
  });

  test('removing a server removes its identity and no other', () => {
    config.forgetClientCert(OTHER);
    config.forgetClientCert('https://unlisted.example.net');
    expect(calls).toEqual([['remove', OTHER_KEY, OTHER]]);
  });

  test('an identity the keychain keeps is not reported as gone', () => {
    removeError = new Error('keychain');
    expect(() => config.forgetClientCert(OTHER)).toThrow('keychain');
  });
});

describe('a binary that cannot present one for every kind of request', () => {
  test('shows no certificate row when either hook is missing', () => {
    expect(config.clientCertSupported()).toBe(true);
    hooks = { fetch: true, socket: false };
    expect(config.clientCertSupported()).toBe(false);
    hooks = { fetch: false, socket: true };
    expect(config.clientCertSupported()).toBe(false);
  });
});

describe('a check in the form', () => {
  const ask = (url: string, cert: { handle: string | null; keepStored: boolean }, init: unknown = { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gate': 'g' }, body: '{}' }) =>
    config.certLayerForCheck(url, cert)!.wrap((async () => { throw new Error('shared session used'); }) as unknown as typeof fetch)(`${url}/api/query`, init as RequestInit);

  test('runs in the native module\'s own session, presenting the identity held for the typed address', async () => {
    const res = await ask(SERVER, { handle: 'h1', keepStored: false });
    expect(res.status).toBe(200);
    expect(calls).toEqual([['check', { url: `${SERVER}/api/query`, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gate': 'g' }, body: '{}', timeoutMs: 10000, handle: 'h1', key: null }]]);
  });

  test('falls back to the one stored for that server unless the form removed it', async () => {
    await ask(OTHER, { handle: null, keepStored: true });
    await ask(OTHER, { handle: null, keepStored: false });
    const keys = calls.map((c) => (c[1] as { key: string | null }).key);
    expect(keys).toEqual([OTHER_KEY, null]);
  });

  test('arms nothing, so a check can never change what the app\'s own requests present', async () => {
    await ask(SERVER, { handle: 'h1', keepStored: false });
    expect(calls.map((c) => c[0])).toEqual(['check']);
    expect(Object.keys(native)).not.toContain('armCheck');
  });

  test('never offers a certificate over http, or to the build\'s own server', () => {
    expect(config.certLayerForCheck('http://192.168.1.5:3210', { handle: 'h1', keepStored: true })).toBeNull();
    expect(config.certLayerForCheck('https://convex.codecast.sh', { handle: 'h1', keepStored: true })).toBeNull();
    expect(calls).toEqual([]);
  });

  test('names what the server refused', async () => {
    checkError = Object.assign(new Error('x'), { code: 'ERR_CERT_REQUIRED' });
    expect(certRefusalOf(await ask(SERVER, { handle: null, keepStored: true }).catch((e: unknown) => e))).toBe('required');
    checkError = Object.assign(new Error('x'), { code: 'ERR_CERT_REJECTED' });
    expect(certRefusalOf(await ask(SERVER, { handle: 'h1', keepStored: false }).catch((e: unknown) => e))).toBe('rejected');
  });

  test('names a locked keychain as that, not as a server problem', async () => {
    checkError = Object.assign(new Error('x'), { code: 'ERR_KEYCHAIN_LOCKED' });
    const err = (await ask(SERVER, { handle: null, keepStored: true }).catch((e: unknown) => e)) as Error & { clientCertLocked?: boolean };
    expect(err.clientCertLocked).toBe(true);
    expect(certRefusalOf(err)).toBeNull();
  });
});

describe('the app\'s own requests to the boot server', () => {
  test('a refusal surfaces as a notice and a TypeError, whatever the access headers did', async () => {
    const seen: string[] = [];
    const off = config.onClientCertRefused((kind) => seen.push(kind));
    headers.installServerFetch();
    refusal = 'rejected';
    const err = await fetch(`${SERVER}/api/query`).catch((e) => e);
    off();
    expect(err).toBeInstanceOf(TypeError);
    expect(certRefusalOf(err)).toBe('rejected');
    expect(seen).toEqual(['rejected']);
  });

  test('a failure that is not the certificate keeps its own error', async () => {
    const err = await fetch(`${SERVER}/api/query`).catch((e) => e);
    expect(certRefusalOf(err)).toBeNull();
    expect(String(err)).toContain('Network request failed');
  });

  test('asks the native layer about this request\'s origin, from when the request began', async () => {
    refusal = 'required';
    const before = Date.now();
    await fetch(`${SERVER}/api/query`).catch(() => {});
    expect(taken).toHaveLength(1);
    expect(taken[0][0]).toBe(SERVER);
    expect(taken[0][1] as number).toBeGreaterThanOrEqual(before);
  });

  test('a request to another origin asks nothing of the native layer', async () => {
    refusal = 'required';
    const err = await fetch('https://elsewhere.example.com/x').catch((e) => e);
    expect(certRefusalOf(err)).toBeNull();
    expect(refusal).toBe('required');
  });

  test('the socket the Convex client gets still carries its arguments', () => {
    class FakeSocket {
      args: unknown[];
      constructor(...args: unknown[]) { this.args = args; }
      addEventListener() {}
    }
    const Ctor = headers.serverWebSocket(FakeSocket as unknown as typeof WebSocket)!;
    const ws = new Ctor('wss://convex.example.com/api/1.36.1/sync') as unknown as FakeSocket;
    expect(ws.args[0]).toBe('wss://convex.example.com/api/1.36.1/sync');
  });
});

describe('a socket that fails before it opens', () => {
  class Sock {
    listeners: Record<string, ((e: unknown) => void)[]> = {};
    constructor(..._args: unknown[]) {}
    addEventListener(name: string, fn: (e: unknown) => void) { (this.listeners[name] ??= []).push(fn); }
    fire(name: string, e: unknown = {}) { for (const fn of this.listeners[name] ?? []) fn(e); }
  }
  const make = () => headers.serverWebSocket(Sock as unknown as typeof WebSocket)!;
  const socketUrl = 'wss://convex.example.com/api/1.36.1/sync';

  test('with no reason of its own, asks the server once over fetch, a minute apart, and rests after a plain failure', async () => {
    const asked: string[] = [];
    let reply: () => Promise<Response> = async () => { throw new TypeError('Network request failed'); };
    const wrapped = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => { asked.push(String(url)); return reply(); }) as typeof fetch;
    let now = 2_000_000_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    const Ctor = make();
    const failOnce = async () => {
      (new Ctor(socketUrl) as unknown as Sock).fire('error', { message: 'Connection refused' });
      await new Promise((r) => setTimeout(r, 0));
    };
    try {
      await failOnce();
      expect(asked).toEqual([`${SERVER}/api/1.36.1/sync`]);
      now += 30_000;
      await failOnce();
      now += 120_000;
      await failOnce();
      // Inside the minute, and inside the rest the plain failure started.
      expect(asked).toHaveLength(1);
      now += 200_000;
      reply = async () => { throw Object.assign(new TypeError('x'), { clientCertRefused: 'required' }); };
      await failOnce();
      expect(asked).toHaveLength(2);
      // A refusal is not a reason to rest: the next minute asks again.
      now += 61_000;
      await failOnce();
      expect(asked).toHaveLength(3);
    } finally {
      Date.now = realNow;
      globalThis.fetch = wrapped;
    }
  });

  test('an alert about the certificate is read as a refusal of the one this phone holds', () => {
    const seen: string[] = [];
    const off = config.onClientCertRefused((kind) => seen.push(kind));
    (new (make())(socketUrl) as unknown as Sock).fire('error', { message: 'OSStatus error -9829' });
    off();
    expect(seen).toEqual(['rejected']);
  });

  test('says nothing over fetch when the native layer already named it, or the socket had opened', async () => {
    const asked: string[] = [];
    const wrapped = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => { asked.push(String(url)); throw new TypeError('x'); }) as typeof fetch;
    let now = 3_000_000_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    const seen: string[] = [];
    const off = config.onClientCertRefused((kind) => seen.push(kind));
    const Ctor = make();
    try {
      refusal = 'required';
      (new Ctor(socketUrl) as unknown as Sock).fire('error', { message: 'closed' });
      now += 61_000;
      const live = new Ctor(socketUrl) as unknown as Sock;
      live.fire('open');
      live.fire('error', { message: 'lost' });
      await new Promise((r) => setTimeout(r, 0));
      expect(asked).toEqual([]);
      expect(seen).toEqual(['required']);
    } finally {
      off();
      Date.now = realNow;
      globalThis.fetch = wrapped;
    }
  });
});
