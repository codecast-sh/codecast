// Reload the page only while nobody is using it: once the window is hidden
// (immediately if it already is), or, with `idle` on, once it has gone
// IDLE_RELOAD_MS without any input. Built for the service worker's autoUpdate
// flow. A deploy activates a new worker in EVERY open window (clientsClaim),
// and the default response is an instant location.reload(), which blinks
// visible windows out from under the person (codecast's always-alive palette
// popup repainted from scratch and lost its compose draft).
//
// The idle leg is for a browser tab that never hides and would otherwise sit
// on the old bundle for a day. An app shell whose windows are hidden often
// (a desktop app) turns it off: there an idle reload lands on a window the
// person is reading, every time someone deploys.
//
// `busy` vetoes every reload, a hide included, for a window that is in use
// without input (a call): reloading it would drop the call. The reload waits
// and retries every BUSY_RECHECK_MS until the window is both away and free.

export const IDLE_RELOAD_MS = 5 * 60 * 1000;
export const BUSY_RECHECK_MS = 30 * 1000;

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

type VisibilityHost = {
  hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

type InputHost = {
  addEventListener(type: string, listener: () => void, options?: { passive?: boolean; capture?: boolean }): void;
  removeEventListener(type: string, listener: () => void, options?: { capture?: boolean }): void;
};

export type ReloadWhenAwayOptions = {
  /** Also reload a visible window left untouched for `idleMs`. Off: only a hide reloads. */
  idle?: boolean;
  idleMs?: number;
  /** In use without input (a call in progress): no reload, hidden or not, until it clears. */
  busy?: () => boolean;
  busyRecheckMs?: number;
  input?: InputHost;
  now?: () => number;
  after?: (fn: () => void, ms: number) => unknown;
};

export function createReloadWhenAway(
  reload: () => void = () => window.location.reload(),
  doc: VisibilityHost = document,
  {
    idle = true,
    idleMs = IDLE_RELOAD_MS,
    busy = () => false,
    busyRecheckMs = BUSY_RECHECK_MS,
    input = window,
    now = Date.now,
    after = (fn, ms) => setTimeout(fn, ms),
  }: ReloadWhenAwayOptions = {},
): () => void {
  let armed = false;
  return () => {
    // Repeat activations (stacked deploys) must not stack listeners: one armed
    // reload covers them all, and it picks up the newest bundle regardless.
    if (armed) return;
    armed = true;
    let done = false;
    let lastInput = now();
    // Only the latest scheduled check runs, so a hide that checks early never
    // leaves a second timer loop behind.
    let generation = 0;
    const onInput = () => { lastInput = now(); };
    const onHide = () => { if (doc.hidden) check(); };
    const stop = () => {
      done = true;
      doc.removeEventListener("visibilitychange", onHide);
      if (idle) for (const type of INPUT_EVENTS) input.removeEventListener(type, onInput, { capture: true });
    };
    const schedule = (ms: number) => {
      const mine = ++generation;
      after(() => { if (mine === generation) check(); }, ms);
    };
    // Input only stamps a time; the check runs when the window could first be
    // away, so a stream of pointer moves costs one assignment each.
    function check() {
      if (done) return;
      const quietFor = now() - lastInput;
      const away = doc.hidden || (idle && quietFor >= idleMs);
      if (away && !busy()) {
        stop();
        reload();
      } else if (away) schedule(busyRecheckMs);
      else if (idle) schedule(idleMs - quietFor);
      else generation++; // visible with no idle leg: the next hide checks again
    }
    doc.addEventListener("visibilitychange", onHide);
    if (idle) for (const type of INPUT_EVENTS) input.addEventListener(type, onInput, { passive: true, capture: true });
    check();
  };
}
