import { useEffect } from 'react';
import { onUndoReset } from '@platform/engine';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { captureWithoutConsole } from '@/lib/captureWithoutConsole';
import { watchDispatchFailures } from '@/lib/dispatchFailureNotice';
import { dropFailures, showFailure } from '@/lib/undoBar';

/**
 * Mounted once at the root, from boot and until the person is signed out (as
 * the store's own feeders are, app/_layout): a write the server refused for
 * good says so on the undo bar (lib/undoBar showFailure), as the web's
 * DispatchFailureToast does. From boot, because the writes a last run left
 * behind go out before the server has confirmed the sign-in. When the person
 * turns out to be signed out it stops, and takes down what it said or was about
 * to say, so the sign-in screen shows none of it.
 */
export function DispatchFailureNotice() {
  useEffect(() => {
    const watch = watchDispatchFailures(useInboxStore, {
      show: showFailure,
      // Never the refusal's own text, which dispatchBinding has just written to the console and Sentry would send along.
      report: (action, command) =>
        captureWithoutConsole(new Error(`dispatch failed: ${action}`), {
          source: 'dispatch-failure', dispatch_action: action, ...(command ? { dispatch_command: command } : {}),
        }),
    });
    // The account is leaving: its bar is down already (lib/undoBar), and a line still waiting goes with it.
    const offReset = onUndoReset(watch.drop);
    return () => {
      offReset();
      watch.stop();
      dropFailures();
    };
  }, []);
  return null;
}
