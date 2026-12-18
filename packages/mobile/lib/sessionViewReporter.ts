// The phone's half of the session view log (convex sessionViews.reportView):
// which session the app shows, while a session screen is focused and the app
// is in the foreground. Free of React Native so it runs under bun; the hook
// (hooks/useReportSessionView) feeds it.
//
// One reporter serves the whole app, because the server keeps one open row
// per client and a stack can hold several session screens: each screen
// `show`s its session when it comes on screen and `hide`s it when it leaves,
// and a hide from a screen that no longer holds the view is ignored, so the
// screen underneath losing focus never closes the one pushed on top of it,
// whichever runs first.
//
// A change goes out at once; while a session stays on screen the report is
// repeated every VIEW_HEARTBEAT_MS, so the server keeps the row open (it
// closes a row whose client went quiet for 150s). Every report carries the
// time since the last touch, so the server closes a view nobody touched for 20
// minutes, and the beat is what lets that land. A hide says whether the app
// went to the background (`hidden`) or the screen left the session (change),
// and when it happened by the phone's clock, since iOS may deliver it only
// once the app resumes.
export const VIEW_HEARTBEAT_MS = 30_000;

export type SessionViewReport = { viewing: string | null; hidden: boolean; idleMs: number; at: number };

export type SessionViewReporterDeps = {
  send: (report: SessionViewReport) => void;
  now: () => number;
  idleMs: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

export function createSessionViewReporter(deps: SessionViewReporterDeps) {
  let current: string | null = null;
  let holder: object | null = null;
  let beat: unknown = null;
  const report = (viewing: string | null, hidden = false) => {
    if (viewing === current) return;
    current = viewing;
    if (beat !== null) deps.clearInterval(beat);
    beat = null;
    const send = (hidden: boolean) => deps.send({ viewing, hidden, idleMs: deps.idleMs(), at: deps.now() });
    send(hidden);
    if (viewing) beat = deps.setInterval(() => send(false), VIEW_HEARTBEAT_MS);
  };
  return {
    /** `screen` shows `session` now. */
    show(screen: object, session: string) {
      holder = screen;
      report(session);
    },
    /** `screen` no longer shows a session: the app went to the background
     *  (`hidden`), or the screen was left or closed. */
    hide(screen: object, hidden = false) {
      if (holder !== screen) return;
      holder = null;
      report(null, hidden);
    },
  };
}

/** The view reports this client sent and has not seen land yet. A read that
 *  must see the visit that just ended as closed waits for them: mutations from
 *  one client commit in order, so once the last one lands, every hide before
 *  it has too (iOS can hold a hide until the app resumes). A report that fails
 *  still counts as settled, and the wait never outlasts `limitMs`, so an
 *  offline client reads anyway. */
export function createReportTracker(limitMs: number, wait: (ms: number) => Promise<void>) {
  let last: Promise<unknown> = Promise.resolve();
  return {
    track<T>(report: Promise<T>): Promise<T> {
      last = report.catch(() => {});
      return report;
    },
    settled(): Promise<void> {
      return Promise.race([last.then(() => {}), wait(limitMs)]);
    },
  };
}
