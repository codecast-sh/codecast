// Opening a file an agent sent in the phone's own document viewer, with no React
// Native in it so bun can test it. lib/fileViewerConfig wires it to the native
// module (modules/codecast-file-viewer: Quick Look) and the in-app browser.
//
// The native side downloads one file in a session of its own, keeps it in a
// folder of its own in Caches under the name made here, shows it, and answers
// when the viewer is closed or the attempt failed. Everything it cannot do (no
// module in this binary, a kind Quick Look is not trusted with, a size over the
// cap, an address that is not https) opens the link in the in-app browser as it
// always did. One open runs at a time, and a quick second tap on the same card
// is the same tap.

import { MAX_USER_FILE_SIZE, fileExtension } from '@codecast/shared/files';
import type { ViewerFailure, FileViewerNative } from '../modules/codecast-file-viewer';
import { certRefusalMessage } from './clientCert';

/** The kinds the viewer takes, by extension. Documents, spreadsheets, slides,
 *  csv, plain text, rich text and pictures. Never html or svg: they can carry
 *  remote content and script, and the browser is where they have always gone. */
export const VIEWER_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'rtf',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp',
]);

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp']);

const NEVER_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml', 'svg', 'svgz']);

const TYPE_EXTENSION: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/bmp': 'bmp',
};

/** The extension the viewer will be given for this file, or null when the
 *  browser is where it goes. The name decides, then the media type; html and
 *  svg are refused by either. */
export function viewerExtension(name: string, mediaType?: string | null): string | null {
  const type = (mediaType ?? '').split(';')[0].trim().toLowerCase();
  const own = fileExtension(name ?? '');
  if (NEVER_EXTENSIONS.has(own) || type === 'text/html' || type === 'application/xhtml+xml' || type === 'image/svg+xml') return null;
  if (VIEWER_EXTENSIONS.has(own)) return own;
  const fromType = TYPE_EXTENSION[type];
  return fromType && VIEWER_EXTENSIONS.has(fromType) ? fromType : null;
}

// Controls, bidi overrides and isolates, zero-width marks, the byte order mark.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const MAX_STEM = 80;
const MAX_NAME_BYTES = 120;

function utf8Length(text: string): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** A name a file can be written under inside its own folder: one component,
 *  no separators, no leading dot, bounded, with `ext` as its extension (Quick
 *  Look decides by extension). Never empty. */
export function safeFileName(name: string, ext: string): string {
  const last = String(name ?? '')
    .normalize('NFC')
    .replace(INVISIBLE, '')
    .split(/[\\/]/)
    .filter((part) => part.trim() !== '')
    .pop() ?? '';
  let stem = last.replace(/[:*?"<>|]/g, '_');
  if (stem.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) stem = stem.slice(0, -(ext.length + 1));
  stem = stem.replace(/\.{2,}/g, '.').replace(/^[.\s]+|[.\s]+$/g, '');
  let chars = Array.from(stem).slice(0, MAX_STEM);
  while (chars.length > 0 && utf8Length(chars.join('')) + ext.length + 1 > MAX_NAME_BYTES) chars = chars.slice(0, -1);
  stem = chars.join('').replace(/[.\s]+$/g, '');
  return `${stem || 'file'}.${ext}`;
}

/** The name shown in the viewer's title: the sent name without anything invisible, bounded. */
export function viewerTitle(name: string): string {
  const shown = String(name ?? '').replace(INVISIBLE, '').split(/[\\/]/).filter(Boolean).pop() ?? '';
  return Array.from(shown.trim() || 'File').slice(0, 120).join('');
}

/** What the card says when the viewer did not open, and what to do. `url` is the file's address, whose
 *  server a refused certificate is named after. */
export function failureText(reason: ViewerFailure, url?: string): string {
  switch (reason) {
    case 'too_large': return 'Too large to preview here';
    case 'timeout': return 'No answer. Try again';
    case 'offline': return 'Offline. Try again';
    case 'not_found': return 'File not found';
    case 'denied': return 'Access refused';
    case 'proxy': return 'Got a sign-in page, not the file';
    case 'mismatch': return 'Not the file that was sent';
    case 'insecure': return 'Not a secure address';
    case 'cert_required': return url ? certRefusalMessage(url, 'required') : 'Needs a certificate';
    case 'cert_rejected': return url ? certRefusalMessage(url, 'rejected') : 'Certificate refused';
    case 'empty': return 'The file is empty';
    case 'damaged': return 'The file looks damaged';
    case 'unsupported': return 'Cannot preview this file';
    default: return 'Could not open. Try again';
  }
}

/** Whether tapping the card again can help; if not, the tap goes to the browser. */
export function retryable(reason: ViewerFailure): boolean {
  return reason === 'timeout' || reason === 'offline' || reason === 'error' || reason === 'http';
}

export type TapRoute = 'gallery' | 'browser' | 'servers' | 'viewer';

/** Where a tap on a file card goes. A binary without the viewer module sends everything to the
 *  browser, as before. With it, a picture opens in the app's gallery, a card whose server wanted a
 *  certificate and did not take it goes to Settings > Servers (the browser cannot present one), a card
 *  whose last try failed for another reason a retry cannot fix goes to the browser, and the rest go to the viewer. */
export function tapRoute(file: SentFile, state: CardState, viewerPresent: boolean): TapRoute {
  if (!viewerPresent) return 'browser';
  const ext = viewerExtension(file.name, file.mediaType);
  if (ext && IMAGE_EXTENSIONS.has(ext)) return 'gallery';
  if (state.kind === 'failed' && (state.reason === 'cert_required' || state.reason === 'cert_rejected')) return 'servers';
  if (state.kind === 'failed' && !retryable(state.reason)) return 'browser';
  return 'viewer';
}

/** What a tap does for each route: the card passes the real screens, a test passes fakes. */
export type TapEffects = {
  gallery: (url: string) => void;
  browser: (url: string) => void;
  servers: () => void;
  viewer: () => void;
};

export function runTapRoute(route: TapRoute, url: string, effects: TapEffects): void {
  if (route === 'gallery') effects.gallery(url);
  else if (route === 'browser') effects.browser(url);
  else if (route === 'servers') effects.servers();
  else effects.viewer();
}

/** The screen reader action that stands in for the "Open in browser" link, which sits inside the card's own touchable. */
export const OPEN_IN_BROWSER_ACTION = 'open-in-browser';

/** The custom actions a card offers a screen reader: "Open in browser" once a try has failed. */
export function cardActions(failed: boolean, hasUrl: boolean): { name: string; label: string }[] | undefined {
  return failed && hasUrl ? [{ name: OPEN_IN_BROWSER_ACTION, label: 'Open in browser' }] : undefined;
}

export type SentFile = { name: string; mediaType?: string | null; size?: number | null; url: string };

export type CardState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed'; reason: ViewerFailure };

export type OpenOutcome = 'closed' | 'fallback' | 'failed' | 'cancelled' | 'ignored';

/** Taps this soon after the first one are the same tap; a later one cancels. */
export const DOUBLE_TAP_MS = 800;

/** Whether a tap at `secondAt` is the second half of a double tap that began at `firstAt` (a clock that went back counts too). Both are times of the taps, not of the work that followed them. */
export function isDoubleTap(firstAt: number, secondAt: number): boolean {
  return secondAt - firstAt < DOUBLE_TAP_MS;
}

export const NO_ANSWER_MS = 30_000;

export type FileViewerDeps = {
  /** The native module, or null in a binary without it. */
  getNative: () => FileViewerNative | null;
  /** The access headers for a request to `url` (only its own origin gets any). */
  headersFor: (url: string) => Record<string, string> | null | undefined;
  /** The browser path every unviewable file takes. */
  fallback: (url: string) => void;
  /** The viewer is about to cover the screen: a read-aloud voice under it could not be stopped. What it returns is called once the open is over, however it ended. */
  cover?: () => () => void;
  now?: () => number;
};

/** The moment of a tap: when it was (the JS clock, for the double tap), and how many times the app had entered the background when the finger lifted (undefined without a native module that counts). */
export type TapMark = { tappedAt: number; epoch?: number };

export type OpenOptions = Partial<TapMark> & { privacyCover?: boolean };

export type PressOptions = {
  timestamp?: number;
  /** Whether the app lock is on. Read after the mark, never before. */
  readLock: () => Promise<boolean>;
  stillWanted?: () => boolean;
};

export type FileViewer = {
  /** Whether a file would open in the viewer rather than the browser. */
  canView(file: SentFile): boolean;
  /** What a press reads first thing, before the lock setting or anything else that takes time. `timestamp` is the press event's (the finger lifting); JS may handle the press late, and the background count is read as of that time. Without a usable one it is the count now. */
  tap(timestamp?: number): TapMark;
  /** A press on a card: the mark first, then the lock setting, then the open. `stillWanted` is asked after the lock read. */
  press(key: string, file: SentFile, onState: (state: CardState) => void, options: PressOptions): Promise<OpenOutcome>;
  /** Stops the open that is running, whichever card started it. */
  cancelAll(): void;
  /** `privacyCover`: the app lock is on, so the viewer is covered and taken down when the app is put away. `epoch` and `tappedAt` come from `tap()`. */
  open(key: string, file: SentFile, onState: (state: CardState) => void, options?: OpenOptions): Promise<OpenOutcome>;
  /** Stops the download this card started, if it is still downloading. */
  cancel(key: string): void;
  /** Whether any open is running (a download or the viewer). */
  busy(): boolean;
};

export function createFileViewer(deps: FileViewerDeps): FileViewer {
  const now = deps.now ?? (() => Date.now());
  let active: { key: string; id: string; startedAt: number } | null = null;
  let counter = 0;

  function canView(file: SentFile): boolean {
    if (!/^https:\/\//i.test(file.url ?? '')) return false;
    if (typeof file.size === 'number' && file.size > MAX_USER_FILE_SIZE) return false;
    if (!viewerExtension(file.name, file.mediaType)) return false;
    return !!deps.getNative();
  }

  function cancel(key: string): void {
    if (active && active.key === key) cancelAll();
  }

  function cancelAll(): void {
    if (!active) return;
    try {
      deps.getNative()?.cancel(active.id);
    } catch {}
  }

  function tap(timestamp?: number): TapMark {
    const tappedAt = now();
    let epoch: number | undefined;
    try {
      const usable = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined;
      const count = deps.getNative()?.presence?.(usable);
      if (typeof count === 'number') epoch = count;
    } catch {}
    return { tappedAt, epoch };
  }

  async function open(key: string, file: SentFile, onState: (state: CardState) => void, options?: OpenOptions): Promise<OpenOutcome> {
    // The time of the tap, not of the end of the lock read that came after it.
    const tappedAt = options?.tappedAt ?? now();
    if (active) {
      // The same card again: a double tap is one tap, a later tap is "cancel".
      if (active.key === key && !isDoubleTap(active.startedAt, tappedAt)) cancel(key);
      return 'ignored';
    }
    const native = deps.getNative();
    const ext = viewerExtension(file.name, file.mediaType);
    if (!native || !ext || !canView(file)) {
      deps.fallback(file.url);
      return 'fallback';
    }
    const id = `open-${now()}-${++counter}`;
    active = { key, id, startedAt: tappedAt };
    onState({ kind: 'loading' });
    const uncover = deps.cover?.();
    let result: Awaited<ReturnType<FileViewerNative['open']>>;
    try {
      result = await native.open({
        id,
        url: file.url,
        headers: deps.headersFor(file.url) ?? {},
        fileName: safeFileName(file.name, ext),
        title: viewerTitle(file.name),
        maxBytes: MAX_USER_FILE_SIZE,
        expectedSize: typeof file.size === 'number' && file.size > 0 ? file.size : 0,
        timeoutMs: NO_ANSWER_MS,
        privacyCover: options?.privacyCover === true,
        ...(typeof options?.epoch === 'number' ? { epoch: options.epoch } : {}),
      });
    } catch {
      result = { status: 'failed', reason: 'error' };
    } finally {
      if (active?.id === id) active = null;
      uncover?.();
    }
    if (result.status === 'closed') {
      onState({ kind: 'idle' });
      return 'closed';
    }
    if (result.reason === 'cancelled') {
      onState({ kind: 'idle' });
      return 'cancelled';
    }
    if (result.reason === 'busy') {
      onState({ kind: 'idle' });
      return 'ignored';
    }
    onState({ kind: 'failed', reason: result.reason });
    return 'failed';
  }

  async function press(key: string, file: SentFile, onState: (state: CardState) => void, options: PressOptions): Promise<OpenOutcome> {
    // The mark is taken before anything that takes time: the open belongs to the background count of the touch
    // and to the clock of this press, not to those of the end of the lock read below.
    const mark = tap(options.timestamp);
    const lockOn = await options.readLock();
    if (options.stillWanted && !options.stillWanted()) return 'ignored';
    return open(key, file, onState, { privacyCover: lockOn, ...mark });
  }

  return { canView, tap, press, open, cancel, cancelAll, busy: () => active !== null };
}
