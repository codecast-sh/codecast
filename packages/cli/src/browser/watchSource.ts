/**
 * The engine seam for the browser watch stream.
 *
 * `cast browser` may run on the built-in CDP driver or on an external engine
 * (agent-browser). The watch server does not care which: it needs to know
 * WHICH tab a session drives, and then a source of JPEG frames for that tab
 * with the tab's current title/URL. Everything engine-specific lives behind
 * `WatchEngine`; the server only pushes frames to a socket.
 *
 * Two frame sources ship here:
 *   - screencast: CDP Page.startScreencast, frames pushed by Chrome and paced
 *     by ack (at most one frame in flight, so nothing can pile up).
 *   - polling: any "give me a JPEG of the tab now" function, called on a
 *     timer. The fallback for engines with no CDP passthrough.
 *
 * The screencast source also carries the action channel (watchActions.ts):
 * a page script on the same CDP session reports the agent's clicks, moves,
 * typing and scrolls, so a viewer can draw the cursor the frames never show.
 */

import { CdpConnection, listTargets, type CdpEndpoint, type CdpTarget } from "./cdp.js";
import { sessionTarget, type SessionTarget } from "./engineReap.js";
import { engineSessionKey, engineStateDir, paneSessionKey, realSessionKey } from "./engine.js";
import { desktopPanePins } from "./desktopPaneRegistry.js";
import { readState, type InstanceState } from "./instance.js";
import { readBridgeState } from "./bridge/host.js";
import { AS_SENT } from "./humanInput.js";
import { isPidAlive } from "../workspace/chrome.js";
import {
  ACTION_BINDING,
  actionObserverInstallExpression,
  actionObserverSource,
  parseActionPayload,
  replayableActions,
  type WatchAction,
} from "./watchActions.js";

export type { WatchAction } from "./watchActions.js";

export interface WatchTab {
  /** Opaque, engine-scoped. Only ever compared for equality, never parsed. */
  id: string;
  title: string;
  url: string;
}

export interface WatchFrame {
  /** JPEG bytes, base64. */
  data: string;
  width: number;
  height: number;
}

export interface FrameSourceHandlers {
  onFrame(frame: WatchFrame): void;
  /** The tab's title/URL changed (or the source could not observe them any more). */
  onTab(tab: WatchTab): void;
  /** The tab is gone: closed, or the engine lost it. */
  onGone(): void;
  /** The agent acted on the page: a cursor move, a click, typed text, a
   * navigation, a scroll (watchActions.ts). Sources that cannot observe the
   * page never call it. */
  onAction?(action: WatchAction): void;
  /** An engine's own message to the viewer (the simulator's `device` state
   *  and `capture` results). Sent as is; a viewer ignores types it does not
   *  know, and the relay keeps only frames, tabs and actions. */
  onMessage?(msg: Record<string, unknown>): void;
}

export interface FrameSourceOptions {
  /** Minimum ms between frames delivered to the viewer. */
  minIntervalMs: number;
  /** Frames wait while this returns true (viewer socket not draining). */
  shouldHold(): boolean;
  quality: number;
  maxWidth: number;
  maxHeight: number;
  /** Set once the viewer is gone; open() should abandon work at the next await. */
  signal: AbortSignal;
}

/**
 * A viewer-originated input event, in the page's own coordinate space made
 * scale-free: nx/ny are 0..1 across the page viewport, so neither side needs
 * to know what size the other renders at. The server multiplies by the CSS
 * viewport it learns from the screencast metadata.
 */
export type WatchInput =
  | {
      kind: "mouse";
      type: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel";
      nx: number;
      ny: number;
      button?: "left" | "right" | "middle" | "none";
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | { kind: "key"; type: "keyDown" | "keyUp"; key: string; code?: string; text?: string; modifiers?: number }
  | { kind: "insertText"; text: string }
  /** A device's hardware button (the simulator engine, sim/watch.ts). A
   *  browser has none, so the CDP source ignores it, as it does the three
   *  device verbs below. */
  | { kind: "button"; button: SimButton }
  /** Turn the device a quarter turn. */
  | { kind: "rotate"; direction: "left" | "right" }
  /** A full resolution screenshot, answered by a `capture` message. */
  | { kind: "capture" }
  /** Record the screen; stopping answers with a `capture` message holding the video. */
  | { kind: "record"; action: "start" | "stop" };

export type SimButton = "home" | "lock" | "side" | "siri" | "applepay";

/** A running stream of frames for one tab. */
export interface FrameSource {
  readonly tab: WatchTab;
  /** Deliver a viewer input event to the page (control mode). Absent on
   * sources that cannot dispatch input. Fire-and-forget. */
  input?(msg: WatchInput): void;
  /** Stop delivering frames and release the underlying resources. Idempotent. */
  stop(): void;
}

/** no-browser / no-tab: the browser engine. no-simulators / no-sim: the
 *  simulator engine (this machine runs none; the session holds none). */
export type WatchResolveError = "no-browser" | "no-tab" | "no-simulators" | "no-sim";

/** An engine's own reason a stream could not open; the watch session sends
 *  its code and message to the viewer as they are. */
export class WatchOpenError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface WatchEngine {
  /**
   * The tab this session drives, from the candidate owner keys (see
   * ownerCandidates in watchServer.ts). Called on connect AND on every poll,
   * so it must be cheap: read a state file, not the browser.
   */
  resolveTab(candidates: string[]): { tabId: string } | { error: WatchResolveError };
  /**
   * Begin streaming frames for a tab. Rejects if the tab cannot be attached
   * (closed under us, engine unreachable). The returned source calls
   * `onGone` if the tab disappears later.
   */
  open(tabId: string, opts: FrameSourceOptions, handlers: FrameSourceHandlers): Promise<FrameSource>;
}

// ---------------------------------------------------------------------------
// Built-in driver: state file + CDP screencast.

// Tab title/URL are polled: they live outside the page session and 2.5s is
// plenty current for a header line.
const TAB_POLL_MS = 2500;

export interface CdpEngineDeps {
  /** The managed clone (instance.json), or null when it is not running. */
  getState(): InstanceState | null;
  /**
   * The extension bridge into the human's own Chrome, or null when it was
   * never paired or its host is down. Same shape the clone's port takes in
   * `connect`/`listTargets`, token included (cdp.ts CdpEndpoint).
   */
  getBridge?(): CdpEndpoint | null;
  /** Where the engine keeps its per-session `.target` files (engine.ts). */
  stateDir?: string;
  /**
   * The desktop app's CDP endpoint and the pane targets its registry vouches
   * for (desktopPaneRegistry.ts), or null when the app is not up. Read off a
   * file, like the rest: this runs on the owner poll.
   */
  getDesktopPane?(): DesktopPaneBrowser | null;
  connect(endpoint: CdpEndpoint): Promise<CdpConnection>;
  listTargets(endpoint: CdpEndpoint): Promise<CdpTarget[]>;
}

/** The bridge host's CDP face, when a host is up. Cheap: a file and a pid. */
export function liveBridgeEndpoint(): CdpEndpoint | null {
  const state = readBridgeState();
  if (!state?.token || !state.hostPid || !isPidAlive(state.hostPid)) return null;
  return { port: state.port, token: state.token };
}

/** The app's endpoint plus the targets a pane pin may point at. A pin whose
 *  target the registry no longer lists is a closed pane, and does not count. */
export interface DesktopPaneBrowser {
  endpoint: CdpEndpoint;
  targets: Set<string>;
}

const realCdpDeps: CdpEngineDeps = {
  getState: readState,
  getBridge: liveBridgeEndpoint,
  getDesktopPane: desktopPanePins,
  // A loaded Chrome answers /json/version slowly (8s measured with three
  // busy renderers); the default 10s dial then fails the watch on the very
  // machines where someone most wants to see what the agent is doing.
  connect: (endpoint) => CdpConnection.fromPort(endpoint, 30_000),
  listTargets,
};

/**
 * The tab the engine pinned for a session, and the browser it is in. A
 * session has two engine keys — the clone's and the `-real` one for the
 * human's Chrome (engine.ts realSessionKey) — and a session that switched
 * targets may hold a `.target` file under each, so the one pinned most
 * recently is the one the session is driving now. Only tabs whose browser
 * is reachable count: a stale real-Chrome pin with no bridge host up must
 * not shadow a live clone tab, or the reverse.
 */
export function resolveEngineTab(
  candidates: string[],
  browsers: { clone: CdpEndpoint | null; bridge: CdpEndpoint | null; pane?: DesktopPaneBrowser | null },
  stateDir: string,
): { tabId: string; endpoint: CdpEndpoint } | null {
  let best: { target: SessionTarget; endpoint: CdpEndpoint } | null = null;
  for (const cand of candidates) {
    const key = engineSessionKey(cand);
    // The desktop pane is the third browser (engine.ts paneSessionKey), on
    // the same footing: its pin counts while the pane is still open.
    const pins: Array<[CdpEndpoint | null, string, Set<string> | null]> = [
      [browsers.clone, key, null],
      [browsers.bridge, realSessionKey(key), null],
      [browsers.pane?.endpoint ?? null, paneSessionKey(key), browsers.pane?.targets ?? null],
    ];
    for (const [endpoint, engineKey, allowed] of pins) {
      if (!endpoint) continue;
      const target = sessionTarget(engineKey, stateDir);
      if (!target || (allowed && !allowed.has(target.targetId))) continue;
      if (!best || target.mtimeMs > best.target.mtimeMs) best = { target, endpoint };
    }
  }
  return best ? { tabId: best.target.targetId, endpoint: best.endpoint } : null;
}

/**
 * Which tab this session is driving. The session's own claim wins; when NO
 * session has claimed any tab, the shared active tab stands in (a human
 * driving from a bare shell records no ownership). A tab claimed by another
 * session is never shown — the whole point of per-session ownership is that
 * agents don't look at each other's pages by accident.
 */
export function resolveOwnedTab(
  state: InstanceState | null,
  candidates: string[],
): { tabId: string } | { error: WatchResolveError } {
  if (!state) return { error: "no-browser" };
  const tabs = state.tabsBySession ?? {};
  for (const key of candidates) {
    const owned = tabs[key];
    if (owned) return { tabId: owned };
  }
  if (Object.keys(tabs).length === 0 && state.activeTargetId) {
    return { tabId: state.activeTargetId };
  }
  return { error: "no-tab" };
}

export interface ScreencastDeps {
  connect(endpoint: CdpEndpoint): Promise<CdpConnection>;
  listTargets(endpoint: CdpEndpoint): Promise<CdpTarget[]>;
}

/**
 * Stream one tab over CDP Page.startScreencast on the Chrome at `port`. The
 * shared heart of every CDP-backed engine: built-in driver, external engine,
 * the extension bridge — they differ only in which port and which tab.
 */
export async function openCdpScreencast(
  endpoint: CdpEndpoint,
  tabId: string,
  opts: FrameSourceOptions,
  handlers: FrameSourceHandlers,
  deps: ScreencastDeps,
): Promise<FrameSource> {
  const conn = await deps.connect(endpoint);
  if (opts.signal.aborted) {
    conn.close();
    throw new Error("aborted");
  }
  let stopped = false;
  let cdpSessionId: string | null = null;
  let ackTimer: NodeJS.Timeout | null = null;
  let lastAckAt = 0;
  const tab: WatchTab = { id: tabId, title: "", url: "" };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (ackTimer) clearTimeout(ackTimer);
    clearInterval(pollTimer);
    clearInterval(fallbackTimer);
    // Best effort: the CDP connection is ours alone, so closing it tears
    // the screencast down browser-side even if stopScreencast never lands.
    if (cdpSessionId) void conn.send("Page.stopScreencast", {}, cdpSessionId, 2000).catch(() => {});
    conn.close();
  };

  /** Ack when the pacing interval has passed AND the viewer is draining.
   *  Paced against the PREVIOUS ack, not this frame's arrival — Chrome
   *  keeps a couple of frames in flight past each ack, so per-frame
   *  pacing lets the real rate creep well above the cap. A newer frame
   *  supersedes any ack still waiting: acking the newest releases all. */
  const scheduleAck = (frameSession: number) => {
    if (ackTimer) clearTimeout(ackTimer);
    const attempt = () => {
      if (stopped || !cdpSessionId) return;
      if (opts.shouldHold()) {
        ackTimer = setTimeout(attempt, 100);
        ackTimer.unref?.();
        return;
      }
      ackTimer = null;
      lastAckAt = Date.now();
      void conn.send("Page.screencastFrameAck", { sessionId: frameSession }, cdpSessionId, 10_000).catch(() => {});
    };
    ackTimer = setTimeout(attempt, Math.max(0, lastAckAt + opts.minIntervalMs - Date.now()));
    ackTimer.unref?.();
  };

  // The CSS viewport the page renders at, learned from screencast metadata
  // (and refreshed by it on every real frame — resizes follow automatically).
  // Input events arrive normalized 0..1 and scale by this.
  const viewport = { w: 0, h: 0 };

  // The page reports every trusted input event, including the ones THIS
  // source dispatches for a viewer in control. Those are the human's own
  // hand, not the agent's, so for a moment after each viewer event the page's
  // reports are dropped: the ghost cursor only ever shows the agent.
  let viewerEchoUntil = 0;
  // Where the cursor was last seen, so a navigation can say where it is.
  const lastPoint = { x: 0, y: 0 };
  const emitAction = (action: WatchAction | null) => {
    if (!action || stopped || !handlers.onAction) return;
    if (action.kind !== "nav") {
      lastPoint.x = action.x;
      lastPoint.y = action.y;
    }
    handlers.onAction(action);
  };

  conn.on((ev) => {
    if (stopped) return;
    if (ev.method === "Target.detachedFromTarget") {
      if ((ev.params as { sessionId?: string }).sessionId === cdpSessionId) {
        stop();
        handlers.onGone();
      }
      return;
    }
    if (ev.sessionId !== cdpSessionId) return;
    if (ev.method === "Runtime.bindingCalled") {
      const p = ev.params as { name?: string; payload?: string };
      if (p.name !== ACTION_BINDING || Date.now() < viewerEchoUntil) return;
      emitAction(parseActionPayload(p.payload));
      return;
    }
    if (ev.method === "Page.frameNavigated") {
      const frame = (ev.params as { frame?: { parentId?: string; url?: string } }).frame;
      if (frame && !frame.parentId && typeof frame.url === "string") {
        emitAction({ type: "action", kind: "nav", x: lastPoint.x, y: lastPoint.y, url: frame.url, at: Date.now() });
      }
      return;
    }
    if (ev.method === "Page.screencastFrame") {
      const p = ev.params as { data: string; metadata: Record<string, number>; sessionId: number };
      lastFrameAt = Date.now();
      if (p.metadata?.deviceWidth && p.metadata?.deviceHeight) {
        viewport.w = p.metadata.deviceWidth;
        viewport.h = p.metadata.deviceHeight;
      }
      handlers.onFrame({ data: p.data, width: p.metadata?.deviceWidth ?? 0, height: p.metadata?.deviceHeight ?? 0 });
      scheduleAck(p.sessionId);
    }
  });

  // Keys Chrome only acts on when the event carries its Windows virtual key
  // code — a bare {key: "Enter"} reaches the page's listeners but never
  // submits a form or moves a caret, which makes control feel broken exactly
  // on the keys an OAuth form needs most.
  const VIRTUAL_KEYS: Record<string, number> = {
    Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
  };

  const input = (msg: WatchInput): void => {
    if (stopped || !cdpSessionId) return;
    viewerEchoUntil = Date.now() + VIEWER_ECHO_MS;
    // A person's own hand: the bridge host must not pace or rewrite it as it does an agent's.
    const send = (method: string, params: Record<string, unknown>) =>
      void conn.send(method, { ...params, [AS_SENT]: true }, cdpSessionId!, 5000).catch(() => {});
    if (msg.kind === "mouse") {
      if (!viewport.w || !viewport.h) return; // no frame yet — nowhere to aim
      send("Input.dispatchMouseEvent", {
        type: msg.type,
        x: Math.round(msg.nx * viewport.w),
        y: Math.round(msg.ny * viewport.h),
        button: msg.button ?? "none",
        clickCount: msg.clickCount ?? 0,
        deltaX: msg.deltaX ?? 0,
        deltaY: msg.deltaY ?? 0,
        modifiers: msg.modifiers ?? 0,
        pointerType: "mouse",
      });
    } else if (msg.kind === "key") {
      const vk = VIRTUAL_KEYS[msg.key];
      const text = msg.type === "keyDown" ? (msg.key === "Enter" ? "\r" : msg.text) : undefined;
      send("Input.dispatchKeyEvent", {
        // keyDown without text is a rawKeyDown in CDP terms; sending the
        // right subtype keeps IME/autofill listeners from double-firing.
        type: msg.type === "keyDown" && !text ? "rawKeyDown" : msg.type,
        key: msg.key,
        code: msg.code ?? "",
        ...(text ? { text } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
        modifiers: msg.modifiers ?? 0,
      });
    } else if (msg.kind === "insertText") {
      if (typeof msg.text === "string" && msg.text.length <= 8192) {
        send("Input.insertText", { text: msg.text });
      }
    }
  };

  // The screencast rides the compositor, and Chrome only composites VISIBLE
  // tabs — a background tab, or the active tab of an occluded or minimized
  // window, paints nothing and the screencast goes silent while staying
  // "started". In a one-Chrome-many-agents world that is the common case, so
  // silence is watched for: once no frame has arrived for a while, poll
  // Page.captureScreenshot instead, which forces a frame regardless of
  // visibility. Real screencast frames resuming (tab brought back to front)
  // starve the watchdog and the stream switches back on its own.
  let lastFrameAt = Date.now();
  let lastFallbackData = "";
  let capturing = false;
  const staleAfterMs = Math.max(1200, opts.minIntervalMs * 3);
  const fallbackTimer = setInterval(() => {
    if (stopped || !cdpSessionId || capturing) return;
    if (opts.shouldHold()) return;
    if (Date.now() - lastFrameAt < staleAfterMs) return;
    capturing = true;
    conn
      .send<{ data?: string }>("Page.captureScreenshot", { format: "jpeg", quality: opts.quality }, cdpSessionId, 5000)
      .then((shot) => {
        if (stopped || !shot?.data) return;
        // A hidden page is usually static: don't resend the identical JPEG.
        if (shot.data === lastFallbackData) return;
        lastFallbackData = shot.data;
        lastFrameAt = Date.now();
        handlers.onFrame({ data: shot.data, width: 0, height: 0 });
      })
      .catch(() => {})
      .finally(() => {
        capturing = false;
      });
  }, Math.max(250, opts.minIntervalMs));
  fallbackTimer.unref?.();

  const pollTimer = setInterval(() => {
    if (stopped) return;
    deps
      .listTargets(endpoint)
      .then((targets) => {
        if (stopped) return;
        const t = targets.find((x) => x.targetId === tabId);
        if (!t) {
          stop();
          handlers.onGone();
          return;
        }
        if (t.title !== tab.title || t.url !== tab.url) {
          tab.title = t.title;
          tab.url = t.url;
          handlers.onTab({ ...tab });
        }
      })
      .catch(() => {
        if (stopped) return;
        stop();
        handlers.onGone();
      });
  }, TAB_POLL_MS);
  pollTimer.unref?.();

  try {
    const { sessionId } = await conn.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: tabId, flatten: true },
      undefined,
      10_000,
    );
    cdpSessionId = sessionId;
    if (opts.signal.aborted) throw new Error("aborted");
    await conn.send("Page.enable", {}, sessionId, 10_000);
    if (opts.signal.aborted) throw new Error("aborted");
    await conn.send(
      "Page.startScreencast",
      { format: "jpeg", quality: opts.quality, maxWidth: opts.maxWidth, maxHeight: opts.maxHeight, everyNthFrame: 1 },
      sessionId,
      10_000,
    );
    const t = (await deps.listTargets(endpoint)).find((x) => x.targetId === tabId);
    tab.title = t?.title ?? "";
    tab.url = t?.url ?? "";
  } catch (err) {
    stop();
    throw err;
  }
  // The action channel is best effort on top of a working stream: an engine
  // whose CDP face refuses the Runtime domain still streams frames, just
  // with no cursor over them.
  if (handlers.onAction) {
    void observeActions(conn, cdpSessionId, opts.signal)
      .then((recent) => {
        if (stopped) return;
        for (const a of recent) emitAction(a);
      })
      .catch(() => {});
  }
  return { tab, stop, input };
}

/** A viewer event and the page's own echo of it arrive within this window. */
const VIEWER_ECHO_MS = 800;

/**
 * Put the observer into the page: a binding for it to call, the script on
 * every future document, and the script in the document that is open now.
 * Resolves with what the page had already seen (a previous viewer's script
 * keeps a ring), so a viewer who connects mid flow sees the cursor at once.
 */
async function observeActions(conn: CdpConnection, sessionId: string, signal: AbortSignal): Promise<WatchAction[]> {
  await conn.send("Runtime.enable", {}, sessionId, 10_000);
  await conn.send("Runtime.addBinding", { name: ACTION_BINDING }, sessionId, 10_000);
  if (signal.aborted) return [];
  await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: actionObserverSource() }, sessionId, 10_000);
  const r = await conn.send<{ result?: { value?: unknown } }>(
    "Runtime.evaluate",
    { expression: actionObserverInstallExpression(), returnByValue: true },
    sessionId,
    10_000,
  );
  return signal.aborted ? [] : replayableActions(r?.result?.value);
}

export function cdpWatchEngine(deps: CdpEngineDeps = realCdpDeps): WatchEngine {
  // Which browser each resolved tab lives in. resolveTab runs before every
  // open (on connect and on every poll), so the entry is always fresh when
  // open reads it; the id stays opaque to the server.
  const endpointByTab = new Map<string, CdpEndpoint>();
  return {
    resolveTab: (candidates) => {
      const state = deps.getState();
      const clone: CdpEndpoint | null = state ? state.port : null;
      const bridge = deps.getBridge?.() ?? null;
      const pane = deps.getDesktopPane?.() ?? null;
      // The engine path keeps no tabsBySession: each session's daemon records
      // the tab it is pinned to in its own target file, keyed by the owner
      // key flattened into an engine session name (engine.ts) — in the clone,
      // with the `-real` suffix in the human's Chrome via the bridge, or with
      // the `-pane` suffix in the desktop app's pane over the app's own port.
      const pinned = resolveEngineTab(candidates, { clone, bridge, pane }, deps.stateDir ?? engineStateDir());
      if (pinned) {
        endpointByTab.set(pinned.tabId, pinned.endpoint);
        return { tabId: pinned.tabId };
      }
      const own = resolveOwnedTab(state, candidates);
      if (!("error" in own)) {
        endpointByTab.set(own.tabId, clone!);
        return own;
      }
      // With no clone but a live bridge, "no browser" would be a lie: the
      // human's Chrome is right there, this session just has no tab in it.
      // The same for a desktop app that is up: it has panes, not this one's.
      if (own.error === "no-browser" && (bridge || pane)) return { error: "no-tab" };
      return own;
    },
    open(tabId, opts, handlers) {
      const endpoint = endpointByTab.get(tabId) ?? deps.getState()?.port ?? null;
      if (endpoint === null) return Promise.reject(new Error("no-browser"));
      return openCdpScreencast(endpoint, tabId, opts, handlers, deps);
    },
  };
}

// ---------------------------------------------------------------------------
// Polling fallback: for engines that expose "screenshot the tab" but no CDP.

export interface PollingEngineDeps {
  resolveTab: WatchEngine["resolveTab"];
  /** JPEG bytes (base64) + dimensions, or null if the tab is gone. */
  screenshot(tabId: string, opts: { quality: number; maxWidth: number; maxHeight: number }): Promise<WatchFrame | null>;
  /** Current title/URL, or null if the tab is gone. */
  describe(tabId: string): Promise<{ title: string; url: string } | null>;
}

export function pollingWatchEngine(deps: PollingEngineDeps): WatchEngine {
  return {
    resolveTab: deps.resolveTab,
    async open(tabId, opts, handlers) {
      const first = await deps.describe(tabId);
      if (opts.signal.aborted) throw new Error("aborted");
      if (!first) throw new Error("no-tab");
      const tab: WatchTab = { id: tabId, ...first };
      let stopped = false;
      let timer: NodeJS.Timeout | null = null;
      const stop = () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
      // One request in flight at a time, so a slow engine slows the stream
      // instead of stacking requests.
      const tick = async () => {
        if (stopped) return;
        if (!opts.shouldHold()) {
          try {
            const [frame, info] = await Promise.all([
              deps.screenshot(tabId, { quality: opts.quality, maxWidth: opts.maxWidth, maxHeight: opts.maxHeight }),
              deps.describe(tabId),
            ]);
            if (stopped) return;
            if (!frame || !info) {
              stop();
              handlers.onGone();
              return;
            }
            handlers.onFrame(frame);
            if (info.title !== tab.title || info.url !== tab.url) {
              tab.title = info.title;
              tab.url = info.url;
              handlers.onTab({ ...tab });
            }
          } catch {
            if (stopped) return;
            stop();
            handlers.onGone();
            return;
          }
        }
        timer = setTimeout(() => void tick(), opts.minIntervalMs);
        timer.unref?.();
      };
      timer = setTimeout(() => void tick(), 0);
      return { tab, stop };
    },
  };
}
