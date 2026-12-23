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
  /** The app lock is on: an open ends as cancelled when the app reaches the background, a document that arrives while the app is inactive waits for it, and the viewer is covered when the app stops being active and closed in the background. */
  privacyCover: boolean;
};

export type ViewerOpenResult = { status: 'closed' } | { status: 'failed'; reason: ViewerFailure };

export type FileViewerNative = {
  support(): boolean;
  /** Downloads, shows, and resolves when the viewer is closed or the attempt failed. Never rejects. */
  open(options: ViewerOpenOptions): Promise<ViewerOpenResult>;
  /** Stops the download `id` started, up to the moment the viewer is shown. An open viewer is never closed by it. */
  cancel(id: string): void;
  /** Deletes what an earlier run left behind; how many folders went. */
  sweep(): number;
};

export const fileViewerNative: FileViewerNative | null = requireOptionalNativeModule<FileViewerNative>('CodecastFileViewer');
