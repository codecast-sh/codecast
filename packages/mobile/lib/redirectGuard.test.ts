import { describe, expect, test } from 'bun:test';
import { createRedirectGuard } from './redirectGuard';

const SERVER = 'https://convex.example.com';
const HEADERS = [{ name: 'CF-Access-Client-Id', value: 'id-value-1111' }, { name: 'CF-Access-Client-Secret', value: 'secret-value-2222' }];

function recorder() {
  const calls: [string, string[]][] = [];
  const native = { guardHeaders: (origin: string, names: string[]) => { calls.push([origin, names]); return true; } };
  return { calls, native, guard: createRedirectGuard(() => native) };
}

describe('redirectGuard', () => {
  test('names the headers of the exact origin and never a value', () => {
    const { calls, guard } = recorder();
    guard.keep(`${SERVER}/api/1.0/sync?x=1`, HEADERS);
    expect(calls).toEqual([[SERVER, ['cf-access-client-id', 'cf-access-client-secret']]]);
    expect(JSON.stringify(calls)).not.toContain('value');
    expect(JSON.stringify(calls)).not.toContain('1111');
    expect(JSON.stringify(calls)).not.toContain('2222');
  });

  test('one entry per exact origin: scheme, host and port tell servers apart', () => {
    const { calls, guard } = recorder();
    guard.keep('http://lan.example.com:3210', [HEADERS[0]]);
    guard.keep('https://lan.example.com:3210', [HEADERS[1]]);
    guard.keep('HTTPS://LAN.example.com:443/x', [HEADERS[0]]);
    expect(calls).toEqual([
      ['http://lan.example.com:3210', ['cf-access-client-id']],
      ['https://lan.example.com:3210', ['cf-access-client-secret']],
      ['https://lan.example.com', ['cf-access-client-id']],
    ]);
  });

  test('a wss address names the https origin and an address with no origin names nothing', () => {
    const { calls, guard } = recorder();
    guard.keep('wss://convex.example.com/sync', [HEADERS[0]]);
    guard.keep('not a url', [HEADERS[0]]);
    expect(calls).toEqual([[SERVER, ['cf-access-client-id']]]);
  });

  test('a hold released twice does not drop a later hold of the same origin', () => {
    const { calls, guard } = recorder();
    const first = guard.hold(SERVER, [HEADERS[0]]);
    first();
    guard.hold(SERVER, [HEADERS[1]]);
    first();
    expect(calls.at(-1)).toEqual([SERVER, ['cf-access-client-secret']]);
    expect(calls.length).toBe(3);
  });

  test('a hold on an address with no origin names nothing', () => {
    const { calls, guard } = recorder();
    guard.hold('not a url', HEADERS)();
    expect(calls).toEqual([]);
  });

  test('a launch that names no header never calls the module', () => {
    const { calls, guard } = recorder();
    guard.keep(SERVER, []);
    guard.hold(SERVER, [])();
    guard.keep(SERVER, []);
    expect(calls).toEqual([]);
  });

  test('an empty list clears what was named, once', () => {
    const { calls, guard } = recorder();
    guard.keep(SERVER, HEADERS);
    guard.keep(SERVER, []);
    guard.keep(SERVER, []);
    expect(calls).toEqual([[SERVER, ['cf-access-client-id', 'cf-access-client-secret']], [SERVER, []]]);
  });

  test('names are lowercased and listed once', () => {
    const { calls, guard } = recorder();
    guard.keep(SERVER, [{ name: 'X-Token', value: 'a' }, { name: 'x-token', value: 'b' }, { name: ' X-Other ', value: 'c' }]);
    expect(calls).toEqual([[SERVER, ['x-other', 'x-token']]]);
  });

  test('a hold adds to the kept names and its release puts them back', () => {
    const { calls, guard } = recorder();
    guard.keep(SERVER, [HEADERS[0]]);
    const release = guard.hold(SERVER, [HEADERS[1]]);
    release();
    release();
    expect(calls).toEqual([
      [SERVER, ['cf-access-client-id']],
      [SERVER, ['cf-access-client-id', 'cf-access-client-secret']],
      [SERVER, ['cf-access-client-id']],
    ]);
  });

  test('two holds on one origin keep the names until the last one ends', () => {
    const { calls, guard } = recorder();
    const first = guard.hold(SERVER, HEADERS);
    const second = guard.hold(SERVER, HEADERS);
    first();
    expect(calls.length).toBe(1);
    second();
    expect(calls.at(-1)).toEqual([SERVER, []]);
  });

  test('around names the headers before the request starts and releases after it, even on a failure', async () => {
    const { calls, guard } = recorder();
    const seenDuring: number[] = [];
    const ok = guard.around((async () => { seenDuring.push(calls.length); return new Response('ok'); }) as typeof fetch, SERVER, HEADERS);
    await ok(`${SERVER}/x`);
    expect(seenDuring).toEqual([1]);
    expect(calls.at(-1)).toEqual([SERVER, []]);

    const bad = guard.around((async () => { throw new TypeError('network'); }) as typeof fetch, SERVER, HEADERS);
    await expect(bad(`${SERVER}/x`)).rejects.toThrow(TypeError);
    expect(calls.at(-1)).toEqual([SERVER, []]);
    expect(calls.length).toBe(4);
  });

  test('around with no headers is the fetch itself', () => {
    const { guard } = recorder();
    const inner = (async () => new Response('ok')) as typeof fetch;
    expect(guard.around(inner, SERVER, [])).toBe(inner);
  });

  test('a guard that could not be put in place is asked for again, not taken as done', () => {
    let inPlace = false;
    const calls: string[] = [];
    const guard = createRedirectGuard(() => ({ guardHeaders: (origin) => { calls.push(origin); return inPlace; } }));
    guard.keep(SERVER, HEADERS);
    guard.keep(SERVER, HEADERS);
    expect(calls).toHaveLength(2);
    inPlace = true;
    guard.keep(SERVER, HEADERS);
    guard.keep(SERVER, HEADERS);
    expect(calls).toHaveLength(3);
  });

  test('without the module nothing is called and requests still go out', async () => {
    const guard = createRedirectGuard(() => null);
    guard.keep(SERVER, HEADERS);
    const wrapped = guard.around((async () => new Response('fine')) as typeof fetch, SERVER, HEADERS);
    expect(await (await wrapped(`${SERVER}/x`)).text()).toBe('fine');
  });

  test('a module build from before the call, or one that throws, changes nothing', async () => {
    const old = createRedirectGuard(() => ({}) as never);
    old.keep(SERVER, HEADERS);
    const throwing = createRedirectGuard(() => ({ guardHeaders: () => { throw new Error('native'); } }));
    throwing.keep(SERVER, HEADERS);
    const wrapped = throwing.around((async () => new Response('fine')) as typeof fetch, SERVER, HEADERS);
    expect(await (await wrapped(`${SERVER}/x`)).text()).toBe('fine');
  });

  test('a module that appears later is told what was named before', () => {
    let native: { guardHeaders: (o: string, n: string[]) => boolean } | null = null;
    const calls: unknown[] = [];
    const guard = createRedirectGuard(() => native);
    guard.keep(SERVER, [HEADERS[0]]);
    native = { guardHeaders: (o, n) => { calls.push([o, n]); return true; } };
    guard.keep(SERVER, [HEADERS[0]]);
    expect(calls).toEqual([[SERVER, ['cf-access-client-id']]]);
  });
});
