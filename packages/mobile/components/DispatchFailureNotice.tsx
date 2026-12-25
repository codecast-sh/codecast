import { useEffect } from 'react';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { captureError } from '@/lib/analytics';
import { watchDispatchFailures } from '@/lib/dispatchFailureNotice';
import { showFailure } from '@/lib/undoBar';

/**
 * Mounted once at the root while a person is signed in: a write the server
 * refused for good says so on the undo bar (lib/undoBar showFailure), as the
 * web's DispatchFailureToast does. It stops, and drops what it was about to
 * say, when the person signs out.
 */
export function DispatchFailureNotice() {
  useEffect(
    () =>
      watchDispatchFailures(useInboxStore, {
        show: showFailure,
        // The phone's own helper, which holds to the telemetry rules (lib/analytics: the server, the opt-out, regulated data).
        report: (action) => captureError(new Error(`dispatch failed: ${action}`), { source: 'dispatch-failure', dispatch_action: action }),
      }),
    [],
  );
  return null;
}
