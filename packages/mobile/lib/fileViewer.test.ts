import { describe, expect, test } from 'bun:test';
import {
  DOUBLE_TAP_MS,
  NO_ANSWER_MS,
  isDoubleTap,
  createFileViewer,
  failureText,
  OPEN_IN_BROWSER_ACTION,
  cardActions,
  retryable,
  runTapRoute,
  safeFileName,
  tapRoute,
  viewerExtension,
  viewerTitle,
  type CardState,
  type FileViewerDeps,
} from './fileViewer';
import { certRefusalMessage } from './clientCert';
import type { FileViewerNative, ViewerOpenOptions, ViewerOpenResult } from '../modules/codecast-file-viewer';

describe('viewerExtension: which files the viewer takes', () => {
  test.each([
    ['report.pdf', 'application/pdf', 'pdf'],
    ['notes.docx', undefined, 'docx'],
    ['old.doc', 'application/msword', 'doc'],
    ['data.xlsx', undefined, 'xlsx'],
    ['old.xls', undefined, 'xls'],
    ['deck.pptx', undefined, 'pptx'],
    ['old.ppt', undefined, 'ppt'],
    ['table.csv', 'text/csv', 'csv'],
    ['log.txt', 'text/plain', 'txt'],
    ['letter.rtf', 'application/rtf', 'rtf'],
    ['shot.PNG', 'image/png', 'png'],
    ['photo.jpeg', undefined, 'jpeg'],
    ['photo.heic', undefined, 'heic'],
  ])('%s (%s) opens as %s', (name, type, ext) => {
    expect(viewerExtension(name, type)).toBe(ext);
  });

  test('the media type stands in for a name without a usable extension', () => {
    expect(viewerExtension('report', 'application/pdf')).toBe('pdf');
    expect(viewerExtension('download', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('docx');
  });

  test.each([
    ['page.html', 'text/html'],
    ['page.htm', undefined],
    ['page.xhtml', undefined],
    ['logo.svg', 'image/svg+xml'],
    ['logo.svgz', undefined],
    // the name says pdf, the type says page: the page wins
    ['report.pdf', 'text/html'],
    ['report.pdf', 'image/svg+xml'],
    // a page named as a page is a page, whatever the type claims
    ['page.html', 'application/pdf'],
    ['logo.svg', 'image/png'],
    ['page.htm', 'text/plain'],
    // html behind a viewable type or a name that only looks viewable
    ['index', 'text/html; charset=utf-8'],
    ['archive.zip', 'application/zip'],
    ['tool.exe', 'application/octet-stream'],
    ['movie.mp4', 'video/mp4'],
    ['song.mp3', 'audio/mpeg'],
    ['', undefined],
  ])('%s (%s) goes to the browser', (name, type) => {
    expect(viewerExtension(name, type)).toBeNull();
  });
});

describe('safeFileName: a name that stays inside its folder', () => {
  test('keeps an ordinary name', () => {
    expect(safeFileName('Quarterly report.pdf', 'pdf')).toBe('Quarterly report.pdf');
  });

  test('a path climbing out keeps only its last part', () => {
    expect(safeFileName('../../x.pdf', 'pdf')).toBe('x.pdf');
    expect(safeFileName('../../x', 'pdf')).toBe('x.pdf');
    expect(safeFileName('..\\..\\evil.pdf', 'pdf')).toBe('evil.pdf');
  });

  test('a path with a folder keeps its file', () => {
    expect(safeFileName('a/b.pdf', 'pdf')).toBe('b.pdf');
    expect(safeFileName('/etc/passwd.txt', 'txt')).toBe('passwd.txt');
    expect(safeFileName('dir/', 'pdf')).toBe('dir.pdf');
  });

  test('empty and dot-only names become file', () => {
    expect(safeFileName('', 'pdf')).toBe('file.pdf');
    expect(safeFileName('   ', 'pdf')).toBe('file.pdf');
    expect(safeFileName('.', 'pdf')).toBe('file.pdf');
    expect(safeFileName('..', 'pdf')).toBe('file.pdf');
    expect(safeFileName('...pdf', 'pdf')).toBe('file.pdf');
    expect(safeFileName('/', 'txt')).toBe('file.txt');
  });

  test('no leading dot', () => {
    expect(safeFileName('.hidden.txt', 'txt')).toBe('hidden.txt');
    expect(safeFileName('.', 'csv').startsWith('.')).toBe(false);
  });

  test('two dots inside a name collapse to one', () => {
    expect(safeFileName('a..b.pdf', 'pdf')).toBe('a.b.pdf');
    expect(safeFileName('a....b..pdf', 'pdf')).toBe('a.b.pdf');
  });

  test('a very long name is bounded in characters and bytes, and keeps its extension', () => {
    const long = safeFileName(`${'a'.repeat(5000)}.docx`, 'docx');
    expect(long.endsWith('.docx')).toBe(true);
    expect(Array.from(long.replace('.docx', '')).length).toBe(80);
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(120);
    const wide = safeFileName(`${'\u{1F4C4}'.repeat(500)}.pdf`, 'pdf');
    expect(wide.endsWith('.pdf')).toBe(true);
    expect(new TextEncoder().encode(wide).length).toBeLessThanOrEqual(120);
    // no half of a surrogate pair is left behind
    expect(wide.replace('.pdf', '')).toMatch(/^(\u{1F4C4})+$/u);
  });

  test('right-to-left overrides, zero-width and control characters are removed', () => {
    const name = safeFileName('invoice\u202efdp.exe\u0000\u200b\u2066x', 'pdf');
    expect(name).toBe('invoicefdp.exex.pdf');
    expect(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(name)).toBe(false);
  });

  test('characters Files and Quick Look trip over become underscores', () => {
    expect(safeFileName('a:b*c?d.pdf', 'pdf')).toBe('a_b_c_d.pdf');
  });

  test('the extension is the one the viewer was told, whatever the name says', () => {
    expect(safeFileName('report.exe', 'pdf')).toBe('report.exe.pdf');
    expect(safeFileName('REPORT.PDF', 'pdf')).toBe('REPORT.pdf');
  });

  test('never contains a separator or a leading dot, for any of these', () => {
    for (const name of ['../../x', 'a/b', 'a\\b', '/', '\\', '.', '..', '', '\u202e', 'x/../y', '. .', '~/.ssh/id', 'a\u0000b']) {
      const out = safeFileName(name, 'txt');
      expect(out).not.toMatch(/[\\/\u0000]/);
      expect(out.startsWith('.')).toBe(false);
      expect(out.endsWith('.txt')).toBe(true);
      expect(out.length).toBeGreaterThan(4);
    }
  });
});

describe('viewerTitle', () => {
  test('shows the sent name without anything invisible, bounded', () => {
    expect(viewerTitle('dir/report\u202e.pdf')).toBe('report.pdf');
    expect(viewerTitle('')).toBe('File');
    expect(Array.from(viewerTitle('x'.repeat(500))).length).toBe(120);
  });
});

describe('failure text', () => {
  test('every reason says something short and different where it matters', () => {
    const reasons = ['too_large', 'timeout', 'offline', 'not_found', 'denied', 'proxy', 'mismatch', 'unsupported', 'empty', 'damaged', 'error', 'http', 'insecure', 'cert_required', 'cert_rejected'] as const;
    for (const r of reasons) {
      expect(failureText(r).length).toBeGreaterThan(0);
      expect(failureText(r).length).toBeLessThan(40);
    }
    expect(failureText('offline')).toBe('Offline. Try again');
    expect(failureText('proxy')).toContain('sign-in');
    expect(failureText('not_found')).toContain('not found');
    expect(failureText('too_large')).toContain('large');
    expect(failureText('empty')).toContain('empty');
    expect(failureText('damaged')).toContain('damaged');
    expect(failureText('insecure')).toBe('Not a secure address');
    expect(failureText('insecure')).not.toBe(failureText('error'));
  });

  test('a refused certificate says which, and names the server of the file when it is known', () => {
    const url = 'https://convex.example.com:8443/files/report.pdf';
    // the sentence the app already says for a refused request
    expect(failureText('cert_required', url)).toBe(certRefusalMessage(url, 'required'));
    expect(failureText('cert_rejected', url)).toBe(certRefusalMessage(url, 'rejected'));
    expect(failureText('cert_required', url)).toContain('convex.example.com:8443');
    expect(failureText('cert_required', url)).not.toBe(failureText('cert_rejected', url));
    expect(failureText('cert_required')).toBe('Needs a certificate');
    expect(failureText('cert_rejected')).toContain('refused');
    for (const r of ['cert_required', 'cert_rejected'] as const) expect(failureText(r, url)).not.toBe(failureText('error'));
  });

  test('only a failure another try can fix is retried', () => {
    for (const r of ['timeout', 'offline', 'error', 'http'] as const) expect(retryable(r)).toBe(true);
    // an address that is not https stays that way on the next try, so the tap goes to the browser
    for (const r of ['too_large', 'not_found', 'denied', 'proxy', 'mismatch', 'unsupported', 'empty', 'damaged', 'insecure', 'cert_required', 'cert_rejected'] as const) expect(retryable(r)).toBe(false);
  });
});

// ---- the controller ----

type Harness = {
  native: FileViewerNative & { calls: ViewerOpenOptions[]; cancelled: string[]; background: { trips: number }; presenceCalls: (number | undefined)[]; log: string[]; finish(result: ViewerOpenResult, index?: number): void };
  fallback: string[];
  states: CardState[];
  viewer: ReturnType<typeof createFileViewer>;
  clock: { t: number };
};

function harness(opts: { missing?: boolean; headers?: Record<string, string> | null; autoResult?: ViewerOpenResult; presence?: 'missing' | 'throws' } = {}): Harness {
  const resolvers: ((r: ViewerOpenResult) => void)[] = [];
  const calls: ViewerOpenOptions[] = [];
  const cancelled: string[] = [];
  const background = { trips: 0 };
  const presenceCalls: (number | undefined)[] = [];
  const log: string[] = [];
  const native = {
    calls,
    cancelled,
    background,
    support: () => true,
    presenceCalls,
    log,
    presence: opts.presence === 'missing' ? undefined : (at?: number) => {
      presenceCalls.push(at);
      log.push('presence');
      if (opts.presence === 'throws') throw new Error('no');
      return background.trips;
    },
    open: (o: ViewerOpenOptions) => {
      calls.push(o);
      if (opts.autoResult) return Promise.resolve(opts.autoResult);
      return new Promise<ViewerOpenResult>((resolve) => resolvers.push(resolve));
    },
    cancel: (id: string) => { cancelled.push(id); },
    sweep: () => 0,
    finish: (result: ViewerOpenResult, index = resolvers.length - 1) => resolvers[index](result),
  } as Harness['native'];
  const fallback: string[] = [];
  const clock = { t: 1_000_000 };
  const deps: FileViewerDeps = {
    getNative: () => (opts.missing ? null : native),
    headersFor: () => (opts.headers === undefined ? { 'x-test-access': 'one' } : opts.headers),
    fallback: (url) => { fallback.push(url); },
    now: () => clock.t,
  };
  return { native, fallback, states: [], viewer: createFileViewer(deps), clock };
}

const file = (over: Partial<{ name: string; mediaType: string; size: number; url: string }> = {}) => ({
  name: 'report.docx',
  mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: 4096,
  url: 'https://files.example.test/s/abc',
  ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createFileViewer', () => {
  test('a viewable file goes to the module with its headers, a safe name and the caps', async () => {
    const h = harness();
    const done = h.viewer.open('a', file({ name: '../../quarterly.docx' }), (s) => h.states.push(s));
    expect(h.states).toEqual([{ kind: 'loading' }]);
    expect(h.native.calls).toHaveLength(1);
    const call = h.native.calls[0];
    expect(call.url).toBe('https://files.example.test/s/abc');
    expect(call.headers).toEqual({ 'x-test-access': 'one' });
    expect(call.fileName).toBe('quarterly.docx');
    expect(call.maxBytes).toBe(25_000_000);
    expect(call.expectedSize).toBe(4096);
    expect(call.timeoutMs).toBe(NO_ANSWER_MS);
    expect(NO_ANSWER_MS).toBe(30_000);
    h.native.finish({ status: 'closed' });
    expect(await done).toBe('closed');
    expect(h.states.at(-1)).toEqual({ kind: 'idle' });
    expect(h.fallback).toEqual([]);
    expect(h.viewer.busy()).toBe(false);
  });

  test('a binary without the module opens the browser, as before', async () => {
    const h = harness({ missing: true });
    expect(h.viewer.canView(file())).toBe(false);
    expect(await h.viewer.open('a', file(), (s) => h.states.push(s))).toBe('fallback');
    expect(h.fallback).toEqual(['https://files.example.test/s/abc']);
    expect(h.states).toEqual([]);
  });

  test.each([
    ['html', file({ name: 'page.html', mediaType: 'text/html' })],
    ['svg', file({ name: 'logo.svg', mediaType: 'image/svg+xml' })],
    ['archive', file({ name: 'a.zip', mediaType: 'application/zip' })],
    ['over the cap', file({ size: 25_000_001 })],
    ['plain http', file({ url: 'http://files.example.test/s/abc' })],
  ])('%s goes to the browser without asking the module', async (_label, f) => {
    const h = harness();
    expect(await h.viewer.open('a', f, (s) => h.states.push(s))).toBe('fallback');
    expect(h.fallback).toEqual([f.url]);
    expect(h.native.calls).toHaveLength(0);
  });

  test('a file exactly at the cap is tried', async () => {
    const h = harness();
    void h.viewer.open('a', file({ size: 25_000_000 }), () => {});
    expect(h.native.calls).toHaveLength(1);
  });

  test('no headers for an address that is not the server: none are handed over', async () => {
    const h = harness({ headers: undefined });
    void h.viewer.open('a', file(), () => {});
    expect(h.native.calls[0].headers).toEqual({ 'x-test-access': 'one' });
    const none = harness({ headers: null });
    void none.viewer.open('a', file(), () => {});
    expect(none.native.calls[0].headers).toEqual({});
  });

  test('the app lock is handed to the module, and is off unless said', async () => {
    const h = harness();
    void h.viewer.open('a', file(), () => {}, { privacyCover: true });
    expect(h.native.calls[0].privacyCover).toBe(true);
    h.native.finish({ status: 'closed' });
    await flush();
    void h.viewer.open('a', file(), () => {});
    expect(h.native.calls[1].privacyCover).toBe(false);
    h.native.finish({ status: 'closed' });
    await flush();
    void h.viewer.open('a', file(), () => {}, { privacyCover: 'yes' as unknown as boolean });
    expect(h.native.calls[2].privacyCover).toBe(false);
  });

  test('the tap reads the background count first, and the open carries it', async () => {
    const h = harness();
    h.native.background.trips = 3;
    const mark = h.viewer.tap();
    expect(mark).toEqual({ tappedAt: h.clock.t, epoch: 3 });
    // The app goes to the background while the lock setting is still being read.
    h.native.background.trips = 4;
    const done = h.viewer.open('a', file(), () => {}, { privacyCover: true, ...mark });
    expect(h.native.calls[0].epoch).toBe(3);
    h.native.finish({ status: 'closed' });
    await done;
  });

  test('an open without a mark sends no epoch, and a module without a count gives none', async () => {
    const h = harness();
    void h.viewer.open('a', file(), () => {});
    expect('epoch' in h.native.calls[0]).toBe(false);
    h.native.finish({ status: 'closed' });
    await flush();
    for (const presence of ['missing', 'throws'] as const) {
      const g = harness({ presence });
      expect(g.viewer.tap().epoch).toBeUndefined();
    }
    const m = harness({ missing: true });
    expect(m.viewer.tap().epoch).toBeUndefined();
  });

  test('isDoubleTap: inside the window, at its edge and before the first tap', () => {
    expect(isDoubleTap(1000, 1000)).toBe(true);
    expect(isDoubleTap(1000, 1000 + DOUBLE_TAP_MS - 1)).toBe(true);
    expect(isDoubleTap(1000, 1000 + DOUBLE_TAP_MS)).toBe(false);
    expect(isDoubleTap(1000, 900)).toBe(true);
  });

  test('a second tap 800 ms after the first cancels, even when the first open began late', async () => {
    const h = harness();
    // The first tap was read at t0, but its lock read ended 700 ms later: the open starts then.
    const t0 = h.clock.t;
    h.clock.t += 700;
    const first = h.viewer.open('a', file(), () => {}, { tappedAt: t0 });
    // The second tap was at t0 + 850, its lock read ended at t0 + 900.
    h.clock.t += 200;
    expect(await h.viewer.open('a', file(), () => {}, { tappedAt: t0 + 850 })).toBe('ignored');
    expect(h.native.cancelled).toEqual([h.native.calls[0].id]);
    h.native.finish({ status: 'failed', reason: 'cancelled' });
    await first;
  });

  test('a second tap 300 ms after the first is a double tap even when its read ended late', async () => {
    const h = harness();
    const t0 = h.clock.t;
    h.clock.t += 100;
    const first = h.viewer.open('a', file(), () => {}, { tappedAt: t0 });
    h.clock.t += 5000;
    expect(await h.viewer.open('a', file(), () => {}, { tappedAt: t0 + 300 })).toBe('ignored');
    expect(h.native.cancelled).toEqual([]);
    h.native.finish({ status: 'closed' });
    await first;
  });

  test('press: the mark comes before the lock read, and the open carries both', async () => {
    const h = harness();
    h.native.background.trips = 5;
    const done = h.viewer.press('a', file(), () => {}, {
      timestamp: 123_456,
      readLock: async () => { h.native.log.push('lock'); h.native.background.trips = 6; return true; },
    });
    await flush();
    expect(h.native.log).toEqual(['presence', 'lock']);
    expect(h.native.presenceCalls).toEqual([123_456]);
    expect(h.native.calls).toHaveLength(1);
    expect(h.native.calls[0].epoch).toBe(5);
    expect(h.native.calls[0].privacyCover).toBe(true);
    h.native.finish({ status: 'closed' });
    expect(await done).toBe('closed');
  });

  test('press: a card that went away during the lock read opens nothing', async () => {
    const h = harness();
    let wanted = true;
    const done = h.viewer.press('a', file(), () => {}, { readLock: async () => { wanted = false; return false; }, stillWanted: () => wanted });
    expect(await done).toBe('ignored');
    expect(h.native.calls).toHaveLength(0);
    expect(h.viewer.busy()).toBe(false);
  });

  test.each([
    ['a press time', 5000, 5000],
    ['none', undefined, undefined],
    ['zero', 0, undefined],
    ['negative', -3, undefined],
    ['not a number', Number.NaN, undefined],
    ['infinite', Number.POSITIVE_INFINITY, undefined],
    ['a string', '5000' as unknown as number, undefined],
  ])('tap: %s reaches the module as %s', (_label, given, sent) => {
    const h = harness();
    h.viewer.tap(given);
    expect(h.native.presenceCalls).toEqual([sent]);
  });

  test('cancelAll stops the open that is running, whichever card started it, and is a no-op without one', async () => {
    const h = harness();
    h.viewer.cancelAll();
    expect(h.native.cancelled).toEqual([]);
    const first = h.viewer.open('a', file(), () => {});
    h.viewer.cancelAll();
    expect(h.native.cancelled).toEqual([h.native.calls[0].id]);
    h.native.finish({ status: 'failed', reason: 'cancelled' });
    expect(await first).toBe('cancelled');
    h.viewer.cancelAll();
    expect(h.native.cancelled).toHaveLength(1);
    const none = harness({ missing: true });
    expect(() => none.viewer.cancelAll()).not.toThrow();
  });

  test('an unknown size is passed as 0', async () => {
    const h = harness();
    void h.viewer.open('a', file({ size: undefined as unknown as number }), () => {});
    expect(h.native.calls[0].expectedSize).toBe(0);
  });

  test('a fast double tap on one card is one open', async () => {
    const h = harness();
    const first = h.viewer.open('a', file(), (s) => h.states.push(s));
    h.clock.t += 120;
    expect(await h.viewer.open('a', file(), (s) => h.states.push(s))).toBe('ignored');
    expect(h.native.calls).toHaveLength(1);
    expect(h.native.cancelled).toEqual([]);
    h.native.finish({ status: 'closed' });
    await first;
  });

  test('a later tap on the same card cancels the download', async () => {
    const h = harness();
    const first = h.viewer.open('a', file(), (s) => h.states.push(s));
    h.clock.t += DOUBLE_TAP_MS + 1;
    expect(await h.viewer.open('a', file(), () => {})).toBe('ignored');
    expect(h.native.cancelled).toEqual([h.native.calls[0].id]);
    h.native.finish({ status: 'failed', reason: 'cancelled' });
    expect(await first).toBe('cancelled');
    expect(h.states.at(-1)).toEqual({ kind: 'idle' });
  });

  test('two cards: the second one waits for the first, whatever the timing', async () => {
    const h = harness();
    const first = h.viewer.open('a', file(), () => {});
    h.clock.t += 10;
    expect(await h.viewer.open('b', file(), () => {})).toBe('ignored');
    h.clock.t += DOUBLE_TAP_MS * 5;
    expect(await h.viewer.open('b', file(), () => {})).toBe('ignored');
    expect(h.native.calls).toHaveLength(1);
    expect(h.native.cancelled).toEqual([]);
    h.native.finish({ status: 'closed' });
    await first;
    void h.viewer.open('b', file(), () => {});
    expect(h.native.calls).toHaveLength(2);
  });

  test('cancel(key) stops only the card that started it', async () => {
    const h = harness();
    const first = h.viewer.open('a', file(), () => {});
    h.viewer.cancel('b');
    expect(h.native.cancelled).toEqual([]);
    h.viewer.cancel('a');
    expect(h.native.cancelled).toEqual([h.native.calls[0].id]);
    h.native.finish({ status: 'failed', reason: 'cancelled' });
    await first;
    h.viewer.cancel('a');
    expect(h.native.cancelled).toHaveLength(1);
  });

  test('cancel(key) only asks the module to stop: the open ends when the module says so', async () => {
    // A card that unmounts while its viewer is open calls cancel(key). The viewer is the person's to close.
    const h = harness();
    const first = h.viewer.open('a', file(), (s) => h.states.push(s));
    h.viewer.cancel('a');
    expect(h.native.cancelled).toEqual([h.native.calls[0].id]);
    expect(h.viewer.busy()).toBe(true);
    expect(h.states).toEqual([{ kind: 'loading' }]);
    h.native.finish({ status: 'closed' });
    expect(await first).toBe('closed');
    expect(h.states).toEqual([{ kind: 'loading' }, { kind: 'idle' }]);
    expect(h.viewer.busy()).toBe(false);
  });

  test.each([
    ['too_large'], ['timeout'], ['offline'], ['not_found'], ['denied'], ['proxy'], ['mismatch'], ['unsupported'], ['empty'], ['damaged'], ['http'], ['insecure'], ['cert_required'], ['cert_rejected'], ['error'],
  ] as const)('a %s failure shows on the card and frees the viewer', async (reason) => {
    const h = harness({ autoResult: { status: 'failed', reason } });
    expect(await h.viewer.open('a', file(), (s) => h.states.push(s))).toBe('failed');
    expect(h.states).toEqual([{ kind: 'loading' }, { kind: 'failed', reason }]);
    expect(h.viewer.busy()).toBe(false);
    // and a retry goes through
    await h.viewer.open('a', file(), () => {});
    expect(h.native.calls).toHaveLength(2);
  });

  test('a module that throws is a failure, not a stuck card', async () => {
    const h = harness();
    h.native.open = () => Promise.reject(new Error('boom'));
    expect(await h.viewer.open('a', file(), (s) => h.states.push(s))).toBe('failed');
    expect(h.states.at(-1)).toEqual({ kind: 'failed', reason: 'error' });
    expect(h.viewer.busy()).toBe(false);
  });

  test('the module saying busy leaves the card as it was', async () => {
    const h = harness({ autoResult: { status: 'failed', reason: 'busy' } });
    expect(await h.viewer.open('a', file(), (s) => h.states.push(s))).toBe('ignored');
    expect(h.states.at(-1)).toEqual({ kind: 'idle' });
  });

  test('every open has its own id', async () => {
    const h = harness({ autoResult: { status: 'closed' } });
    await h.viewer.open('a', file(), () => {});
    await h.viewer.open('a', file(), () => {});
    expect(new Set(h.native.calls.map((c) => c.id)).size).toBe(2);
    await flush();
  });
});

describe('tapRoute: where a tap on a card goes', () => {
  const idle: CardState = { kind: 'idle' };
  const pic = { name: 'shot.png', mediaType: 'image/png', url: 'https://files.example.test/s/1' };
  const doc = { name: 'report.pdf', mediaType: 'application/pdf', url: 'https://files.example.test/s/2' };

  test('a picture opens in the gallery when this build has the viewer', () => {
    expect(tapRoute(pic, idle, true)).toBe('gallery');
    expect(tapRoute({ ...pic, name: 'photo.HEIC', mediaType: null }, idle, true)).toBe('gallery');
  });

  test('a build without the viewer sends everything to the browser, pictures included', () => {
    expect(tapRoute(pic, idle, false)).toBe('browser');
    expect(tapRoute(doc, idle, false)).toBe('browser');
    expect(tapRoute({ name: 'a.zip', url: 'https://files.example.test/s/3' }, idle, false)).toBe('browser');
  });

  test('a document goes to the viewer, and so does a kind it will pass on to the browser itself', () => {
    expect(tapRoute(doc, idle, true)).toBe('viewer');
    expect(tapRoute(doc, { kind: 'loading' }, true)).toBe('viewer');
    expect(tapRoute({ name: 'a.zip', url: 'https://files.example.test/s/3' }, idle, true)).toBe('viewer');
  });

  test('a failure another try cannot fix sends the next tap to the browser, one it can fix tries again', () => {
    for (const reason of ['too_large', 'not_found', 'denied', 'proxy', 'mismatch', 'unsupported', 'empty', 'damaged', 'insecure'] as const) {
      expect(tapRoute(doc, { kind: 'failed', reason }, true)).toBe('browser');
    }
    for (const reason of ['timeout', 'offline', 'error', 'http'] as const) {
      expect(tapRoute({ ...doc, name: 'a.zip', mediaType: null }, { kind: 'failed', reason }, true)).toBe('viewer');
    }
    for (const reason of ['timeout', 'offline', 'error', 'http'] as const) {
      expect(tapRoute(doc, { kind: 'failed', reason }, true)).toBe('viewer');
    }
  });
});

describe('a card whose server wanted a certificate: a tap opens Settings > Servers', () => {
  const doc = { name: 'report.pdf', mediaType: 'application/pdf', url: 'https://convex.example.com:8443/s/2' };
  const pic = { name: 'shot.png', mediaType: 'image/png', url: 'https://convex.example.com:8443/s/1' };

  test('a missing or a refused certificate goes to the servers screen, not the browser', () => {
    expect(tapRoute(doc, { kind: 'failed', reason: 'cert_required' }, true)).toBe('servers');
    expect(tapRoute(doc, { kind: 'failed', reason: 'cert_rejected' }, true)).toBe('servers');
  });

  test('without the viewer module nothing failed with a certificate, and every tap goes to the browser as before', () => {
    expect(tapRoute(doc, { kind: 'failed', reason: 'cert_required' }, false)).toBe('browser');
  });

  test('a picture still opens in the gallery, and a card that is not failed does not go there', () => {
    expect(tapRoute(pic, { kind: 'failed', reason: 'cert_rejected' }, true)).toBe('gallery');
    expect(tapRoute(doc, { kind: 'idle' }, true)).toBe('viewer');
    expect(tapRoute(doc, { kind: 'loading' }, true)).toBe('viewer');
  });

  test('the tap does the one thing its route names, with the real arguments', () => {
    const calls: string[] = [];
    const effects = {
      gallery: (u: string) => calls.push(`gallery ${u}`),
      browser: (u: string) => calls.push(`browser ${u}`),
      servers: () => calls.push('servers'),
      viewer: () => calls.push('viewer'),
    };
    for (const [route, expected] of [
      ['servers', 'servers'], ['browser', 'browser https://x.test/f'], ['gallery', 'gallery https://x.test/f'], ['viewer', 'viewer'],
    ] as const) {
      calls.length = 0;
      runTapRoute(route, 'https://x.test/f', effects);
      expect(calls).toEqual([expected]);
    }
  });

  test('from a card to the tap: a certificate failure opens the servers screen and nothing else', () => {
    const calls: string[] = [];
    const effects = { gallery: () => calls.push('gallery'), browser: () => calls.push('browser'), servers: () => calls.push('servers'), viewer: () => calls.push('viewer') };
    runTapRoute(tapRoute(doc, { kind: 'failed', reason: 'cert_rejected' }, true), doc.url, effects);
    runTapRoute(tapRoute(doc, { kind: 'failed', reason: 'offline' }, true), doc.url, effects);
    runTapRoute(tapRoute(doc, { kind: 'failed', reason: 'denied' }, true), doc.url, effects);
    expect(calls).toEqual(['servers', 'viewer', 'browser']);
  });
});

describe('cardActions: the screen reader gets "Open in browser"', () => {
  test('offered once a try has failed and there is a link', () => {
    expect(cardActions(true, true)).toEqual([{ name: OPEN_IN_BROWSER_ACTION, label: 'Open in browser' }]);
  });

  test('not offered otherwise', () => {
    expect(cardActions(false, true)).toBeUndefined();
    expect(cardActions(true, false)).toBeUndefined();
    expect(cardActions(false, false)).toBeUndefined();
  });
});

describe('source files hold ASCII only', () => {
  // The invisible and right-to-left characters this module strips are written as \u escapes,
  // so no editor, diff or review tool can hide one in the source.
  test.each(['./fileViewer.ts', './fileViewer.test.ts', './fileViewerConfig.ts', './fileViewerConfig.test.ts'])('%s', async (path) => {
    const text = await Bun.file(new URL(path, import.meta.url)).text();
    const bad = Array.from(text).filter((ch) => ch.charCodeAt(0) > 127 || (ch.charCodeAt(0) < 32 && ch !== '\n' && ch !== '\t'));
    expect(bad.map((ch) => ch.charCodeAt(0).toString(16))).toEqual([]);
  });
});
