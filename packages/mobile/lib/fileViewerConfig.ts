// The phone's file viewer: lib/fileViewer wired to the native module (Quick Look
// in modules/codecast-file-viewer), the server's access headers and the
// in-app browser. A binary without the module, which is every build made before
// this one, gets the browser for every file, as it always did.

import { createFileViewer, type FileViewer } from './fileViewer';
import { optionalNative } from './optionalNative';
import { openLink } from './links';
import { serverImageSource } from './serverSources';
import type { FileViewerNative } from '../modules/codecast-file-viewer';

let native: FileViewerNative | null | undefined;

/** The native viewer, or null when this binary has none. Looked up once. */
export function fileViewerNative(): FileViewerNative | null {
  if (native === undefined) {
    native = optionalNative<FileViewerNative | null>('CodecastFileViewer', () => require('../modules/codecast-file-viewer').fileViewerNative);
  }
  return native;
}

export function fileViewerAvailable(): boolean {
  return fileViewerNative() !== null;
}

let shared: FileViewer | null = null;

/** The one viewer of the app, so two cards share one "one open at a time". */
export function sharedFileViewer(): FileViewer {
  if (!shared) {
    shared = createFileViewer({
      getNative: fileViewerNative,
      // The same rule as every stored-file image: the server's headers, and only
      // on the server's exact origin. Nothing for any other address.
      headersFor: (url) => serverImageSource(url).headers,
      fallback: openLink,
    });
  }
  return shared;
}

/** Removes what a viewer left in its folder when the app was killed mid-open. Once at launch. */
export function sweepFileViewerLeftovers(): void {
  try {
    fileViewerNative()?.sweep();
  } catch {}
}

/** Stops the open that is running, if there is one. Nothing is created for it: without a viewer in use this does nothing. */
export function cancelFileViewerOpen(): void {
  shared?.cancelAll();
}
