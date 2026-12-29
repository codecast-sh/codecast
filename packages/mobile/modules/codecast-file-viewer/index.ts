// JS face of the file viewer (ios/CodecastFileViewerModule.swift).
//
// Never imported statically: lib/fileViewerConfig loads this through
// optionalNative, so a binary built before the module existed has no viewer and
// a sent file opens in the in-app browser as before.

import { requireOptionalNativeModule } from 'expo';

/** Why an open did not show the file. */
export type ViewerFailure =
  | 'too_large'
  | 'timeout'
  | 'offline'
  | 'not_found'
  | 'denied'
  | 'proxy'
  | 'mismatch'
  | 'http'
  | 'insecure'
  | 'cert_required'
  | 'cert_rejected'
  | 'cancelled'
  | 'empty'
  | 'damaged'
  | 'unsupported'
  | 'busy'
  | 'error';

export type ViewerOpenOptions = {
  /** Names this open for cancel. */
  id: string;
  url: string;
  /** Sent with the one request, and taken off any redirect that leaves its origin. */
  headers: Record<string, string>;
  /** A name JS made safe (lib/fileViewer safeFileName). The extension decides the viewer. */
  fileName: string;
  title: string;
  maxBytes: number;
  /** What the message says the size is; 0 when unknown. */
  expectedSize: number;
  timeoutMs: number;
  /** The app lock is on: the open belongs to `epoch`, a document that arrives while the app is inactive waits for it, and the viewer is covered when the app stops being active and taken down in the background. */
  privacyCover: boolean;
  /** What `presence()` returned at the tap. A different count at any step of the open means the app was put away since, and the open ends as cancelled or the viewer is taken down. Left out: the count at the call. */
  epoch?: number;
};

export type ViewerOpenResult = { status: 'closed' } | { status: 'failed'; reason: ViewerFailure };

export type FileViewerNative = {
  support(): boolean;
  /** How many times the app has entered the background since the module was created, as it was at `atMs` (a press event's timestamp: milliseconds of the system uptime clock), or now without a usable time. Read at the press, before anything else. */
  presence(atMs?: number): number;
  /** Downloads, shows, and resolves when the viewer is closed or the attempt failed. Never rejects. */
  open(options: ViewerOpenOptions): Promise<ViewerOpenResult>;
  /** Stops the open `id` until the viewer is shown, also while it is on its way up. A viewer that is shown is never closed by it. */
  cancel(id: string): void;
  /** Deletes what an earlier run left behind; how many folders went. */
  sweep(): number;
  /**
   * The session is over (sign-out, another account, a switch of server): ends an open that is downloading
   * or waiting and takes an open viewer down with whatever is over it, whether the app lock is on or not.
   * Missing on a binary built before it existed: call it only after checking `typeof` is 'function'.
   */
  signedOut?(): void;
};

export const fileViewerNative: FileViewerNative | null = requireOptionalNativeModule<FileViewerNative>('CodecastFileViewer');
