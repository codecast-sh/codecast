// Brings the file viewer down when the session that opened a document is over.
//
// One hook, mounted by the auth provider: every way a session ends changes what it is given
// (the Sign out button, a session the server ended, a token that now names someone else), so
// no button needs its own call. Switching server restarts the app and calls the viewer itself
// (lib/serverSwitch). The viewer is loaded here, on the first sign-out, so the boot path gains
// nothing static.

import { useEffect, useRef } from 'react';
import { nextViewerGuard } from './authTrust';

export function useFileViewerSignOut(session: { trustedSubject: string | null; isLoading: boolean; isAuthenticated: boolean }): void {
  const held = useRef<string | null>(null);
  const { trustedSubject, isLoading, isAuthenticated } = session;
  useEffect(() => {
    const next = nextViewerGuard(held.current, { trustedSubject, isLoading, isAuthenticated });
    held.current = next.held;
    if (!next.close) return;
    try {
      require('./fileViewerConfig').closeFileViewerForSignOut();
    } catch {}
  }, [trustedSubject, isLoading, isAuthenticated]);
}
