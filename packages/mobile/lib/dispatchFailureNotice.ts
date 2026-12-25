import { describeDispatchFailure } from '@codecast/web/lib/dispatchFailureText';

// The phone's twin of the web's DispatchFailureToast (web src/providers.tsx):
// when the store records that a write was refused for good
// (`lastDispatchFailure`, set by web lib/dispatchBinding's applyDispatchFailure),
// one short line says so, in the web's words (describeDispatchFailure).
//
// What stays silent is decided where the failure is recorded, so the phone and
// the web follow one rule: a refusal that dispatchBinding keeps out of
// `lastDispatchFailure` (a quiet action, a read mark, a caller that reports its
// own, a transient give-up) never reaches this file. A caller that speaks for
// itself asks wasDispatchFailureReported (web lib/dispatchBinding) and stays
// quiet when this line already said it.
//
// A burst (an offline queue refused at once) is one line: the first failure's
// words, and how many different others rode with it. No React Native in here,
// so bun tests it directly (lib/dispatchFailureNotice.test.ts).

/** How long a failure waits for the rest of its burst before the line shows. */
export const BURST_MS = 300;

export type DispatchFailure = { action: string; args: unknown; message: string; at: number };

type FailureStore = {
  getState: () => { lastDispatchFailure: DispatchFailure | null };
  subscribe: (listener: (state: { lastDispatchFailure: DispatchFailure | null }) => void) => () => void;
};

export type FailureSink = {
  /** The one line for a burst. */
  show: (text: string) => void;
  /** Each failure, by action name only: its args can carry what the person typed. */
  report: (action: string) => void;
};

/** The line for a burst of failure texts, first to last. */
export function burstLine(texts: string[]): string {
  const distinct = [...new Set(texts)];
  return distinct.length > 1 ? `${distinct[0]} (+${distinct.length - 1} more)` : distinct[0];
}

/**
 * Starts reporting the store's failures from now on: whatever the store holds
 * already belongs to an earlier moment (a previous account, a previous mount)
 * and is never shown. Returns the stop, which also drops a burst still waiting.
 */
export function watchDispatchFailures(store: FailureStore, sink: FailureSink): () => void {
  let seen = store.getState().lastDispatchFailure;
  let texts: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    const batch = texts;
    texts = [];
    if (batch.length > 0) sink.show(burstLine(batch));
  };
  const unsubscribe = store.subscribe((state) => {
    const failure = state.lastDispatchFailure;
    if (!failure || failure === seen) return;
    seen = failure;
    sink.report(failure.action);
    texts.push(describeDispatchFailure(failure));
    if (!timer) timer = setTimeout(flush, BURST_MS);
  });
  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
