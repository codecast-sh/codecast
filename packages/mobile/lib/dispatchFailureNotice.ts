import { reportedDispatchFailure } from '@codecast/web/lib/dispatchBinding';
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
// quiet when this line already said it. The few that must speak, because what
// they show holds the way on (a dialog with Retry, a page with nothing else on
// it), take the failure from this line instead (callerTells).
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
  /** The one line for a burst, and how many others rode with it ("+2 more"). */
  show: (text: string, more?: string) => void;
  /** Each failure, by the names of its action and command only: its args can carry what the person typed. */
  report: (action: string, command?: string) => void;
};

/** Failures a caller tells the person about itself, by the store's own record of each. */
const toldByCaller = new WeakSet<object>();

/**
 * The caller is about to say this refusal itself, so the line leaves it out. It
 * is still reported. Called from the caller's own catch, which runs within the
 * burst's wait. An error the line never heard of changes nothing.
 */
export function callerTells(error: unknown): void {
  const failure = reportedDispatchFailure(error);
  if (failure) toldByCaller.add(failure);
}

/** convCommand's command ("setModel"): a name out of the code, never what the person typed. */
function commandOf(failure: DispatchFailure): string | undefined {
  const command = failure.action === 'convCommand' && Array.isArray(failure.args) ? failure.args[1] : undefined;
  return typeof command === 'string' && /^[a-z]\w{0,59}$/i.test(command) ? command : undefined;
}

/** The line for a burst of failure texts, first to last, and the count of the others apart from it. */
export function burstLine(texts: string[]): [text: string, more?: string] {
  const distinct = [...new Set(texts)];
  return distinct.length > 1 ? [distinct[0], `+${distinct.length - 1} more`] : [distinct[0]];
}

/**
 * Starts reporting the store's failures from now on: whatever the store holds
 * already belongs to an earlier moment (a previous account, a previous mount)
 * and is never shown. `drop` forgets a burst still waiting (the account it
 * belongs to is leaving), and `stop` does the same and ends the watch.
 */
export function watchDispatchFailures(store: FailureStore, sink: FailureSink): { stop: () => void; drop: () => void } {
  let seen = store.getState().lastDispatchFailure;
  let waiting: DispatchFailure[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    const batch = waiting.filter((f) => !toldByCaller.has(f));
    waiting = [];
    if (batch.length > 0) sink.show(...burstLine(batch.map(describeDispatchFailure)));
  };
  const unsubscribe = store.subscribe((state) => {
    const failure = state.lastDispatchFailure;
    if (!failure || failure === seen) return;
    seen = failure;
    sink.report(failure.action, commandOf(failure));
    waiting.push(failure);
    if (!timer) timer = setTimeout(flush, BURST_MS);
  });
  const drop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    waiting = [];
  };
  return { drop, stop: () => { unsubscribe(); drop(); } };
}
