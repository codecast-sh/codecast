// The phone's file viewer: lib/fileViewer wired to the native module (Quick Look
// in modules/codecast-file-viewer), the server's access headers and the
// in-app browser. A binary without the module, which is every build made before
// this one, gets the browser for every file, as it always did.

import { createFileViewer, type FileViewer } from './fileViewer';
import { optionalNative } from './optionalNative';
import { openLink } from './links';
import { stopReadAloudForCover } from './readAloud/cover';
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
      beforeCover: stopReadAloudForCover,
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

/**
 * The session this document belongs to is over (signed out by the button or by the server, another
 * account, a switch to another server): ends an open that is downloading or waiting and brings an
 * open viewer down, with the share, print and Save to Files sheets over it, lock or no lock. A build
 * whose module has no such function does nothing (an over-the-air update reaches those builds).
 */
export function closeFileViewerForSignOut(): void {
  try {
    const module = fileViewerNative();
    if (typeof module?.signedOut === 'function') module.signedOut();
  } catch {}
}
