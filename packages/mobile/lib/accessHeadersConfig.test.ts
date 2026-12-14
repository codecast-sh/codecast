import { afterAll, describe, expect, mock, test } from 'bun:test';
import { serializeAccessHeaders } from './accessHeaders';
import { setServerSourceHeaders } from './serverSources';

const SERVER = 'https://convex.example.com';
const HEADERS = [{ name: 'P-Access-Token-Id', value: 'token-id-1' }, { name: 'P-Access-Token', value: 'token-secret-abcdef' }];
const writes: { key: string; value: string; options: unknown }[] = [];

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));

mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_access_headers' ? serializeAccessHeaders(SERVER, HEADERS) : key === 'codecast.server_url' ? SERVER : null),
  setItem: (key: string, value: string, options: unknown) => writes.push({ key, value, options }),
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
const seen: { url: string; headers: Record<string, string> | undefined }[] = [];
globalThis.fetch = (async (input: string, init?: { headers?: Record<string, string> }) => {
  seen.push({ url: input, headers: init?.headers });
  return new Response('<html>Forbidden</html>', { status: input.includes('/denied') ? 403 : 200, headers: { 'content-type': 'text/html' } });
}) as typeof fetch;

const config = await import('./accessHeadersConfig');

afterAll(() => {
  globalThis.fetch = realFetch;
  setServerSourceHeaders('', []);
});

describe('accessHeadersConfig on a self-hosted server', () => {
  test('reads the headers stored for the boot server', () => {
    expect(config.BOOT_ACCESS_HEADERS).toEqual(HEADERS);
  });

  test('stores headers out of backups', () => {
    config.storeAccessHeaders(SERVER, HEADERS);
    expect(writes.at(-1)?.options).toEqual({ keychainAccessible: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY' });
  });

  test('the global fetch sends them to the server origin only and reports a denial', async () => {
    let denials = 0;
    const off = config.onProxyDenied(() => denials++);
    config.installServerFetch();
    await fetch(`${SERVER}/api/query`);
    await fetch('https://elsewhere.example.com/x');
    await expect(fetch(`${SERVER}/denied`)).rejects.toThrow(TypeError);
    off();
    expect(seen[0].headers).toEqual({ 'P-Access-Token-Id': 'token-id-1', 'P-Access-Token': 'token-secret-abcdef' });
    expect(seen[1].headers).toBeUndefined();
    expect(denials).toBe(1);
  });

  test('the sign-in check fetch sends the headers typed for its server', async () => {
    const checked = config.fetchWithHeaders(SERVER, HEADERS, () => {});
    await checked(`${SERVER}/api/query`);
    expect(seen.at(-1)?.headers).toEqual({ 'P-Access-Token-Id': 'token-id-1', 'P-Access-Token': 'token-secret-abcdef' });
  });

  test('the socket class passes them for the server socket', () => {
    class FakeSocket {
      args: unknown[];
      constructor(...args: unknown[]) {
        this.args = args;
      }
      addEventListener() {}
    }
    const Ctor = config.serverWebSocket(FakeSocket as unknown as typeof WebSocket)!;
    const ws = new Ctor('wss://convex.example.com/api/1.36.1/sync') as unknown as FakeSocket;
    expect(ws.args[2]).toEqual({ headers: { 'P-Access-Token-Id': 'token-id-1', 'P-Access-Token': 'token-secret-abcdef' } });
  });

  test('image and WebView sources carry them once the config loaded', async () => {
    const { serverImageSource, serverWebSource } = await import('./serverSources');
    expect(serverImageSource(`${SERVER}/api/storage/x`).headers?.['P-Access-Token']).toBe('token-secret-abcdef');
    expect(serverWebSource(`${SERVER}/cli/a/slug`).headers?.['P-Access-Token']).toBe('token-secret-abcdef');
  });

  test('Sentry events and breadcrumbs lose the values', () => {
    const processors: ((e: any) => any)[] = [];
    const hooks: Record<string, (c: any) => void> = {};
    config.redactAccessHeadersInSentry({
      addEventProcessor: (fn: (e: any) => any) => processors.push(fn),
      getClient: () => ({ on: (name: string, fn: (c: any) => void) => { hooks[name] = fn; } }),
    });
    const event = processors[0]({ exception: { values: [{ value: 'bad token-secret-abcdef' }] }, request: { headers: { 'p-access-token-id': 'token-id-1' } } });
    expect(JSON.stringify(event)).not.toContain('token-secret-abcdef');
    expect(JSON.stringify(event)).not.toContain('token-id-1');
    const crumb = { message: 'GET token-secret-abcdef', data: { url: `${SERVER}/x`, auth: 'token-id-1' } };
    hooks.beforeAddBreadcrumb(crumb);
    expect(JSON.stringify(crumb)).not.toContain('token-secret-abcdef');
    expect(JSON.stringify(crumb)).not.toContain('token-id-1');
  });
});
