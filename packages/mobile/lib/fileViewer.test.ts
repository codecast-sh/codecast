import { describe, expect, test } from 'bun:test';
import {
  DOUBLE_TAP_MS,
  NO_ANSWER_MS,
  createFileViewer,
  failureText,
  retryable,
  safeFileName,
  viewerExtension,
  viewerTitle,
  type CardState,
  type FileViewerDeps,
} from './fileViewer';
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
    const name = safeFileName('invoice‮fdp.exe\u0000​⁦x', 'pdf');
    expect(name).toBe('invoicefdp.exex.pdf');
    expect(/[\u0000-\u001f​-‏‪-‮⁦-⁩]/.test(name)).toBe(false);
  });

  test('characters Files and Quick Look trip over become underscores', () => {
    expect(safeFileName('a:b*c?d.pdf', 'pdf')).toBe('a_b_c_d.pdf');
  });

  test('the extension is the one the viewer was told, whatever the name says', () => {
    expect(safeFileName('report.exe', 'pdf')).toBe('report.exe.pdf');
    expect(safeFileName('REPORT.PDF', 'pdf')).toBe('REPORT.pdf');
  });

  test('never contains a separator or a leading dot, for any of these', () => {
    for (const name of ['../../x', 'a/b', 'a\\b', '/', '\\', '.', '..', '', '‮', 'x/../y', '. .', '~/.ssh/id', 'a\u0000b']) {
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
    expect(viewerTitle('dir/report‮.pdf')).toBe('report.pdf');
    expect(viewerTitle('')).toBe('File');
    expect(Array.from(viewerTitle('x'.repeat(500))).length).toBe(120);
  });
});

describe('failure text', () => {
  test('every reason says something short and different where it matters', () => {
    const reasons = ['too_large', 'timeout', 'offline', 'not_found', 'denied', 'proxy', 'mismatch', 'unsupported', 'empty', 'damaged', 'error', 'http', 'insecure'] as const;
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
  });

  test('only a failure another try can fix is retried', () => {
    for (const r of ['timeout', 'offline', 'error', 'http', 'insecure'] as const) expect(retryable(r)).toBe(true);
    for (const r of ['too_large', 'not_found', 'denied', 'proxy', 'mismatch', 'unsupported', 'empty', 'damaged'] as const) expect(retryable(r)).toBe(false);
  });
});

// ---- the controller ----

type Harness = {
  native: FileViewerNative & { calls: ViewerOpenOptions[]; cancelled: string[]; finish(result: ViewerOpenResult, index?: number): void };
  fallback: string[];
  states: CardState[];
  viewer: ReturnType<typeof createFileViewer>;
  clock: { t: number };
};

function harness(opts: { missing?: boolean; headers?: Record<string, string> | null; autoResult?: ViewerOpenResult } = {}): Harness {
  const resolvers: ((r: ViewerOpenResult) => void)[] = [];
  const calls: ViewerOpenOptions[] = [];
  const cancelled: string[] = [];
  const native = {
    calls,
    cancelled,
    support: () => true,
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

  test.each([
    ['too_large'], ['timeout'], ['offline'], ['not_found'], ['denied'], ['proxy'], ['mismatch'], ['unsupported'], ['empty'], ['damaged'], ['http'], ['insecure'], ['error'],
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
