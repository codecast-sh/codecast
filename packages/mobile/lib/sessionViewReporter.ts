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
// closes a row whose client went quiet for 150s). A hide says whether the app
// went to the background (`hidden`) or the screen left the session (change).
export const VIEW_HEARTBEAT_MS = 30_000;

export type SessionViewReporterDeps = {
  send: (viewing: string | null, hidden: boolean) => void;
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
    deps.send(viewing, hidden);
    if (viewing) beat = deps.setInterval(() => deps.send(viewing, false), VIEW_HEARTBEAT_MS);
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
