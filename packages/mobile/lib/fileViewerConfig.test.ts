import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ViewerOpenOptions, ViewerOpenResult } from '../modules/codecast-file-viewer';

// The real wiring of lib/fileViewerConfig: the shared viewer, the server's access
// headers from lib/serverSources, and the browser fallback. Only the native module
// and the browser are stand-ins.
const opened: ViewerOpenOptions[] = [];
const links: string[] = [];
const cancelled: string[] = [];
let signedOutCalls = 0;
let signedOutThrows = false;
const fakeNative: Record<string, unknown> = {
  support: () => true,
  open: async (options: ViewerOpenOptions): Promise<ViewerOpenResult> => {
    opened.push(options);
    return { status: 'closed' };
  },
  cancel: (id: string) => { cancelled.push(id); },
  sweep: () => 0,
  signedOut: () => { signedOutCalls++; if (signedOutThrows) throw new Error('native'); },
};
let nativePresent = true;

mock.module('./optionalNative', () => ({ optionalNative: () => (nativePresent ? fakeNative : null) }));
mock.module('./links', () => ({ openLink: (url: string) => { links.push(url); } }));

const { setServerSourceHeaders } = await import('./serverSources');
const { bindReadAloudCover, readAloudCovered } = await import('./readAloud/cover');
const config = await import('./fileViewerConfig');

const SERVER = 'https://codecast.example.test';
const HEADERS = [{ name: 'x-test-access', value: 'one' }];

const sent = (url: string) => ({ name: 'report.pdf', mediaType: 'application/pdf', size: 674, url });

async function open(url: string) {
  return config.sharedFileViewer().open('card', sent(url), () => {});
}

beforeEach(() => {
  opened.length = 0;
  links.length = 0;
  cancelled.length = 0;
  signedOutCalls = 0;
  signedOutThrows = false;
  nativePresent = true;
  fakeNative.signedOut = () => { signedOutCalls++; if (signedOutThrows) throw new Error('native'); };
  setServerSourceHeaders(SERVER, HEADERS);
});

describe('the headers a file request carries', () => {
  test('a file on the server\'s exact origin gets the access headers', async () => {
    expect(await open(`${SERVER}/api/files/abc`)).toBe('closed');
    expect(opened).toHaveLength(1);
    expect(opened[0].headers).toEqual({ 'x-test-access': 'one' });
  });

  test('the default port is the same origin', async () => {
    setServerSourceHeaders('https://codecast.example.test:443', HEADERS);
    await open(`${SERVER}/api/files/abc`);
    expect(opened[0].headers).toEqual({ 'x-test-access': 'one' });
  });

  test('another host gets none', async () => {
    await open('https://files.example.test/api/files/abc');
    expect(opened).toHaveLength(1);
    expect(opened[0].headers).toEqual({});
  });

  test('a lookalike host gets none', async () => {
    await open('https://codecast.example.test.evil.test/api/files/abc');
    await open('https://evil-codecast.example.test/api/files/abc');
    expect(opened.map((o) => o.headers)).toEqual([{}, {}]);
  });

  test('another port gets none', async () => {
    await open('https://codecast.example.test:8443/api/files/abc');
    expect(opened[0].headers).toEqual({});
  });

  test('a file on the server itself over http never reaches the viewer, and goes to the browser', async () => {
    expect(await open('http://codecast.example.test/api/files/abc')).toBe('fallback');
    expect(opened).toHaveLength(0);
    expect(links).toEqual(['http://codecast.example.test/api/files/abc']);
  });

  test('a server with no access headers sends none', async () => {
    setServerSourceHeaders(SERVER, []);
    await open(`${SERVER}/api/files/abc`);
    expect(opened[0].headers).toEqual({});
  });
});

describe('a voice reading a reply aloud', () => {
  test('stops when the viewer opens over the conversation, before the file is asked for', async () => {
    const order: string[] = [];
    const unbind = bindReadAloudCover(() => order.push('voice stopped'));
    const plain = fakeNative.open;
    fakeNative.open = async () => { order.push('opened'); return { status: 'closed' }; };
    expect(await open(`${SERVER}/api/files/abc`)).toBe('closed');
    fakeNative.open = plain;
    unbind();
    expect(order).toEqual(['voice stopped', 'opened']);
  });
});

describe('a build without the native module', () => {
  test('every file opens in the browser as before', async () => {
    nativePresent = false;
    // the module is looked up once per process, so a fresh copy of the config sees the missing module
    const fresh = await import('./fileViewerConfig?without-module');
    fresh.sharedFileViewer();
    expect(fresh.fileViewerAvailable()).toBe(false);
    expect(await fresh.sharedFileViewer().open('card', sent(`${SERVER}/api/files/abc`), () => {})).toBe('fallback');
    expect(opened).toHaveLength(0);
    expect(links).toEqual([`${SERVER}/api/files/abc`]);
  });
});

describe('cancelFileViewerOpen: what turning the app lock on does to an open that is running', () => {
  test('stops the open of the shared viewer, whichever card started it', async () => {
    let release: (r: ViewerOpenResult) => void = () => {};
    fakeNative.open = (options: ViewerOpenOptions) => {
      opened.push(options);
      return new Promise<ViewerOpenResult>((resolve) => { release = resolve; });
    };
    const done = config.sharedFileViewer().open('card-a', sent(`${SERVER}/s/abc`), () => {});
    config.cancelFileViewerOpen();
    expect(cancelled).toEqual([opened[0].id]);
    release({ status: 'failed', reason: 'cancelled' });
    expect(await done).toBe('cancelled');
    fakeNative.open = async (options: ViewerOpenOptions) => { opened.push(options); return { status: 'closed' }; };
  });

  test('does nothing, and creates nothing, when no viewer has been used', async () => {
    let asked = 0;
    mock.module('./optionalNative', () => ({ optionalNative: () => { asked++; return fakeNative; } }));
    const fresh = await import('./fileViewerConfig?fresh-cancel');
    expect(() => fresh.cancelFileViewerOpen()).not.toThrow();
    expect(asked).toBe(0);
    expect(cancelled).toEqual([]);
    mock.module('./optionalNative', () => ({ optionalNative: () => (nativePresent ? fakeNative : null) }));
  });
});

describe('lib/auth: turning the app lock on', () => {
  const auth = readFileSync(join(import.meta.dir, 'auth.tsx'), 'utf8');
  const enable = auth.slice(auth.indexOf('const enableBiometric = useCallback'), auth.indexOf('const disableBiometric = useCallback'));

  test('stops the open that is running, after the setting is stored', () => {
    expect(enable).toContain("require('./fileViewerConfig').cancelFileViewerOpen()");
    expect(enable.indexOf('setItemAsync')).toBeGreaterThan(-1);
    expect(enable.indexOf('setItemAsync')).toBeLessThan(enable.indexOf('cancelFileViewerOpen'));
  });

  test('adds nothing static to the boot path', () => {
    expect(auth).not.toMatch(/^import .*fileViewerConfig/m);
  });
});

describe('the session ending closes the viewer', () => {
  test('the native signedOut is called', () => {
    config.closeFileViewerForSignOut();
    expect(signedOutCalls).toBe(1);
  });

  test('a binary whose module has no signedOut does nothing and does not throw', () => {
    delete fakeNative.signedOut;
    expect(() => config.closeFileViewerForSignOut()).not.toThrow();
    expect(signedOutCalls).toBe(0);
  });

  test('a binary without the module does nothing and does not throw', async () => {
    nativePresent = false;
    const fresh = await import('./fileViewerConfig?without-module-signout');
    expect(() => fresh.closeFileViewerForSignOut()).not.toThrow();
    expect(signedOutCalls).toBe(0);
  });

  test('a native call that throws does not reach the caller', () => {
    signedOutThrows = true;
    expect(() => config.closeFileViewerForSignOut()).not.toThrow();
    expect(signedOutCalls).toBe(1);
  });
});

describe('a new reply is not read behind an open document', () => {
  const open0 = fakeNative.open;
  const ways: Array<[string, (end: { resolve: (r: unknown) => void; reject: (e: Error) => void }) => void]> = [
    ['closed', (end) => end.resolve({ status: 'closed' })],
    ['failed', (end) => end.resolve({ status: 'failed', reason: 'error' })],
    ['cancelled', (end) => end.resolve({ status: 'failed', reason: 'cancelled' })],
    ['busy', (end) => end.resolve({ status: 'failed', reason: 'busy' })],
    ['a throw', (end) => end.reject(new Error('native'))],
  ];
  test.each(ways)('the screen counts as covered until the open is over: %s', async (_way, finish) => {
    let end!: { resolve: (r: unknown) => void; reject: (e: Error) => void };
    fakeNative.open = () => new Promise((resolve, reject) => { end = { resolve, reject }; });
    try {
      expect(readAloudCovered()).toBe(false);
      const over = open(`${SERVER}/api/files/abc`);
      expect(readAloudCovered()).toBe(true);
      finish(end);
      await over;
      expect(readAloudCovered()).toBe(false);
    } finally {
      fakeNative.open = open0;
    }
  });

  test('an open that throws at once leaves nothing covered, and one that goes to the browser covers nothing', async () => {
    fakeNative.open = () => { throw new Error('native'); };
    try {
      await open(`${SERVER}/api/files/abc`);
      expect(readAloudCovered()).toBe(false);
    } finally {
      fakeNative.open = open0;
    }
    nativePresent = false;
    await open(`${SERVER}/api/files/abc`);
    expect(readAloudCovered()).toBe(false);
  });
});
