/**
 * Live watch stream for the managed browser: what the agent's tab shows,
 * pushed to the web UI as JPEG frames.
 *
 * Rides the daemon's loopback hook server exactly like the integrated
 * terminal: same persisted token, same origin allowlist, one more WS path
 * (/watch/ws). The web already discovers this endpoint for the terminal
 * (get_terminal_endpoint), so watching needs no new discovery and no new
 * Convex surface — a viewer that can open the terminal can open this.
 *
 * Frames come from a `WatchEngine` (watchSource.ts): the built-in CDP driver
 * streams via Page.startScreencast, an external engine can supply a polled
 * screenshot instead. This file only knows the wire protocol, who owns which
 * tab, and when to stop.
 *
 * Beside the frames ride `action` messages (watchActions.ts): where the
 * agent's cursor is, what it clicked, what it typed, where it navigated. The
 * ready message names the protocol version; a viewer ignores message types
 * it does not know, so an older viewer just sees frames. The last few
 * actions of a tab are kept here across connections and replayed after
 * ready, so a viewer who arrives mid flow sees the cursor at once.
 *
 * Read-only unless the viewer asks for control. A hello with `control: true`
 * lets the SAME authenticated socket carry input back (mouse/keys, dispatched
 * through CDP by the frame source) — this is how a human signs into an OAuth
 * page inside the agent's browser, including a browser running on a cloud
 * box whose CDP is tunneled here. The token/origin gate is the terminal's:
 * whoever may attach the integrated terminal may drive the browser.
 */

import type http from "http";
import { WebSocketServer, WebSocket } from "ws";
import {
  onWsUpgrade,
  originAllowed,
  tokenMatches,
  type TerminalServerOptions,
} from "../terminal/terminalServer.js";
import { tmuxRunAsync } from "../tmux.js";
import { cdpWatchEngine, WatchOpenError, type FrameSource, type WatchEngine, type WatchResolveError } from "./watchSource.js";
import { RecentActions, WATCH_PROTOCOL_VERSION } from "./watchActions.js";
import { cloudWatchEngine } from "./cloudWatch.js";
import { isCloudBrowserHost } from "./hostScreen.js";
import { paneOwnerId } from "../tmuxRoute.js";
import * as path from "node:path";

export { resolveOwnedTab as resolveWatchTarget } from "./watchSource.js";

const WS_PATH = "/watch/ws";

// ~3fps: enough to see a page move, cheap enough to forget about. The client
// may ask for less, never for more. A simulator is watched to be touched, so
// it runs at the helper's 15: its frames only come when the screen changed.
const MIN_FRAME_INTERVAL_MS = 333;
const MIN_SIM_FRAME_INTERVAL_MS = 66;
// Streaming stops on its own after this long even with the pane still open —
// a tab forgotten over lunch should not screencast all afternoon.
const MAX_WATCH_MS = 30 * 60 * 1000;
// Ownership can move (the session opens a new tab); re-resolve on this cadence.
const OWNER_POLL_MS = 2500;
// Above this many unsent bytes we hold frames instead of stacking them on a
// socket that isn't draining.
const HIGH_WATER_BYTES = 4_000_000;

const FRAME_QUALITY = 60;
const FRAME_MAX_DIM = 1280;

// One memory per daemon: the second viewer of a tab gets the cursor from the
// first viewer's stream without waiting for the agent's next move.
const recentActions = new RecentActions();

interface WatchHello {
  type: "hello";
  token: string;
  /** The agent session uuid (managed_sessions.session_id). */
  session_uuid?: string;
  /** The session's tmux session name, for the pane-keyed ownership fallback. */
  tmux_session?: string;
  /** Requested max frames/second (only honored downward). */
  fps?: number;
  /** Ask to send input back (mouse/keys). Granted when the frame source can
   * dispatch it; the viewer is told via the ready message. */
  control?: boolean;
  /** What to watch: the session's browser tab (the default) or the
   *  simulator it holds (sim/watch.ts). */
  source?: WatchSourceKind;
  /** The newest protocol the viewer understands (WATCH_PROTOCOL_VERSION).
   * Informational: the server sends its own version in ready and never
   * withholds anything, since unknown message types are ignored. */
  protocol?: number;
}

/**
 * Owner keys this session may appear under in tabsBySession (see owner.ts):
 * the session uuid via detection or env, or the tmux pane the agent runs in.
 */
export async function ownerCandidates(
  hello: Pick<WatchHello, "session_uuid" | "tmux_session">,
  paneIdFor: (tmux: string) => Promise<string | null>,
): Promise<string[]> {
  const keys: string[] = [];
  if (hello.session_uuid) {
    keys.push(`session:${hello.session_uuid}`, `env:${hello.session_uuid}`);
  }
  if (hello.tmux_session && /^[a-zA-Z0-9_.:-]+$/.test(hello.tmux_session)) {
    const pane = await paneIdFor(hello.tmux_session);
    if (pane) keys.push(`pane:${pane}`);
  }
  return keys;
}

// The hello runs on the daemon's loop, so the pane lookup is the async tmux
// twin: a sync display-message held the loop for the whole spawn.
export async function tmuxPaneId(tmuxSession: string): Promise<string | null> {
  const r = await tmuxRunAsync(["display-message", "-p", "-t", tmuxSession, "-F", "#{pane_id}|#{socket_path}"]);
  if (r.status !== 0) return null;
  const [pane, socket] = r.stdout.trim().split("|");
  return /^%\d+$/.test(pane ?? "") ? paneOwnerId(pane, path.basename(socket ?? "") || "default") : null;
}

export type WatchSourceKind = "browser" | "sim";

/** The viewer-facing sentence for each way a session has nothing to stream. */
const RESOLVE_MESSAGES: Record<WatchResolveError, string> = {
  "no-browser": "no managed browser is running on this machine",
  "no-tab": "this session has not driven a browser tab",
  "no-simulators": "this machine has no iOS simulators",
  "no-sim": "this session holds no simulator",
};

/** The exit reason when a stream's target goes away mid watch. */
const GONE_REASONS: Record<WatchResolveError, string> = {
  "no-browser": "browser-closed",
  "no-tab": "tab-closed",
  "no-simulators": "sim-released",
  "no-sim": "sim-released",
};

export interface WatchServerDeps {
  engine: WatchEngine;
  /** The simulator engine, for a hello with source "sim". Loaded on first
   *  use: the daemon boots without the simulator code (bench/bootGraph). */
  loadSimEngine?: () => Promise<WatchEngine>;
  paneIdFor(tmuxSession: string): Promise<string | null>;
}

let realDeps: WatchServerDeps | null = null;
/** The real engine and pane lookup, shared by the socket and the relay. */
export function defaultWatchDeps(): WatchServerDeps {
  if (realDeps) return realDeps;
  const base = cdpWatchEngine();
  const engine = isCloudBrowserHost() ? cloudWatchEngine(base) : base;
  return realDeps = { engine, loadSimEngine: loadRealSimEngine, paneIdFor: tmuxPaneId };
}

let simEngine: Promise<WatchEngine> | null = null;
function loadRealSimEngine(): Promise<WatchEngine> {
  return (simEngine ??= import("../sim/watch.js").then((m) => m.simWatchEngine()));
}

export function attachWatchServer(
  server: http.Server,
  opts: TerminalServerOptions,
  deps: WatchServerDeps = defaultWatchDeps(),
): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  const detach = onWsUpgrade(server, WS_PATH, (req, socket, head) => {
    if (!originAllowed(req.headers.origin, opts)) {
      opts.log(`[WATCH] Rejected WS from origin ${req.headers.origin ?? "(none)"}`);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, opts, deps));
  });

  return {
    close() {
      detach();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

/** Where a watch session's messages go: the loopback socket, or the relay. */
export interface WatchSink {
  /** ready, frame, tab and action messages, in order. */
  send(msg: Record<string, unknown>): void;
  /** The stream is over: `msg` is its final error or exit message. */
  finish(msg: { type: "error"; code: string; message: string } | { type: "exit"; reason: string }): void;
  /** True while the transport is not draining; frames are held meanwhile. */
  backlogged(): boolean;
}

export interface WatchSessionOptions {
  source?: WatchSourceKind;
  session_uuid?: string;
  tmux_session?: string;
  minIntervalMs: number;
  control: boolean;
  quality: number;
  maxDim: number;
  log(msg: string): void;
}

export interface WatchSessionHandle {
  /** One viewer input event (control mode); dropped between tabs. */
  input(ev: unknown): void;
  /** The viewer left. Idempotent. */
  stop(): void;
}

/**
 * One viewer watching one session's browser: resolve the tab the session
 * drives, stream it, follow the session to a new tab, and end on its own
 * when the tab or browser goes or the time cap is reached. Transport neutral:
 * the loopback socket (handleConnection) and the Convex relay (watchRelay.ts)
 * both drive it.
 */
export function runWatchSession(
  opts: WatchSessionOptions,
  sink: WatchSink,
  deps: WatchServerDeps,
): WatchSessionHandle {
  let engine: WatchEngine | null = null;
  let source: FrameSource | null = null;
  let candidates: string[] = [];
  let ownerTimer: NodeJS.Timeout | null = null;
  let lifeTimer: NodeJS.Timeout | null = null;
  let closed = false;
  // Actions go out live once the viewer has had ready; before that they are
  // only remembered, and the replay after ready delivers them in order.
  let readySent = false;
  // Guards the async open(): the viewer may leave mid-dial, and a source that
  // finishes opening after cleanup would have no owner to stop it.
  let opening = false;
  const aborter = new AbortController();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (ownerTimer) clearInterval(ownerTimer);
    if (lifeTimer) clearTimeout(lifeTimer);
    aborter.abort();
    source?.stop();
    source = null;
  };
  const send = (msg: Record<string, unknown>) => {
    if (!closed) sink.send(msg);
  };
  const exit = (reason: string) => {
    if (closed) return;
    cleanup();
    sink.finish({ type: "exit", reason });
  };
  const fail = (code: string, message: string) => {
    if (closed) return;
    cleanup();
    sink.finish({ type: "error", code, message });
  };

  const loadEngine: Promise<WatchEngine | null> =
    opts.source === "sim" ? (deps.loadSimEngine?.() ?? Promise.resolve(null)) : Promise.resolve(deps.engine);

  void Promise.all([loadEngine, ownerCandidates(opts, deps.paneIdFor)]).then(([loaded, keys]) => {
    if (closed) return; // the viewer left during the lookups
    if (!loaded) return fail("no-simulators", RESOLVE_MESSAGES["no-simulators"]);
    engine = loaded;
    candidates = keys;
    const resolved = engine.resolveTab(candidates);
    if ("error" in resolved) {
      fail(resolved.error, RESOLVE_MESSAGES[resolved.error]);
      return;
    }
    void open(resolved.tabId, true);
  });

  async function open(tabId: string, first: boolean): Promise<void> {
    if (opening) return;
    opening = true;
    let next: FrameSource;
    try {
      next = await engine!.open(
        tabId,
        {
          minIntervalMs: opts.minIntervalMs,
          shouldHold: () => sink.backlogged(),
          quality: opts.quality,
          maxWidth: opts.maxDim,
          maxHeight: opts.maxDim,
          signal: aborter.signal,
        },
        {
          onFrame: (f) => send({ type: "frame", data: f.data, w: f.width, h: f.height }),
          onTab: (t) => send({ type: "tab", title: t.title, url: t.url, targetId: t.id }),
          onGone: () => {
            // The tab died. The owner poll decides whether the session has a
            // new one; drop our handle so it knows to reopen.
            source = null;
          },
          onMessage: (m) => send(m),
          onAction: (a) => {
            recentActions.remember(tabId, a);
            if (readySent) send(a as unknown as Record<string, unknown>);
          },
        },
      );
    } catch (err) {
      opening = false;
      if (closed) return;
      const msg = err instanceof Error ? err.message : "";
      if (err instanceof WatchOpenError) return first ? fail(err.code, err.message) : exit(err.code);
      if (first) {
        return fail(
          msg === "no-browser" ? "no-browser" : "no-tab",
          msg === "no-browser"
            ? "the managed browser is not answering on this machine"
            : "could not attach to the session's browser tab",
        );
      }
      return exit("tab-closed");
    }
    opening = false;
    if (closed) {
      next.stop();
      return;
    }
    source = next;
    readySent = false;
    send({
      type: "ready",
      protocol: WATCH_PROTOCOL_VERSION,
      targetId: next.tab.id,
      title: next.tab.title,
      url: next.tab.url,
      control: opts.control && typeof next.input === "function",
    });
    readySent = true;
    for (const a of recentActions.recall(tabId)) send(a as unknown as Record<string, unknown>);
    if (first) {
      lifeTimer = setTimeout(() => exit("timeout"), MAX_WATCH_MS);
      lifeTimer.unref?.();
      ownerTimer = setInterval(followOwner, OWNER_POLL_MS);
      ownerTimer.unref?.();
      opts.log(`[WATCH] streaming tab ${next.tab.id.slice(0, 8)} (${opts.minIntervalMs}ms/frame)`);
    }
  }

  /** Follow the session: ownership moves, tabs close. */
  function followOwner(): void {
    if (closed || opening) return;
    const resolved = engine!.resolveTab(candidates);
    if ("error" in resolved) return exit(GONE_REASONS[resolved.error]);
    if (source && resolved.tabId === source.tab.id) return;
    // The session moved to another tab, or its tab died and it opened a new
    // one — or died with no replacement (then open() fails → tab-closed).
    source?.stop();
    source = null;
    void open(resolved.tabId, false);
  }

  return {
    input(ev) {
      if (closed || !opts.control || !ev || typeof ev !== "object") return;
      // What a viewer sends is only JSON: an event of the wrong shape is dropped, never thrown into the daemon.
      try { source?.input?.(ev as any); } catch (err) { opts.log(`[WATCH] dropped a malformed input event: ${err instanceof Error ? err.message : err}`); }
    },
    stop: cleanup,
  };
}

function handleConnection(ws: WebSocket, opts: TerminalServerOptions, deps: WatchServerDeps): void {
  let session: WatchSessionHandle | null = null;
  let done = false;
  const fail = (code: string, message: string) => {
    if (done) return;
    done = true;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", code, message }));
    ws.close(4000, code);
  };
  const stop = () => {
    done = true;
    session?.stop();
  };
  ws.on("close", stop);
  ws.on("error", stop);

  const helloTimeout = setTimeout(() => fail("timeout", "hello timeout"), 10_000);
  helloTimeout.unref?.();

  ws.once("message", (raw, isBinary) => {
    clearTimeout(helloTimeout);
    if (isBinary) return fail("bad-hello", "expected hello");
    let hello: WatchHello;
    try {
      hello = JSON.parse(raw.toString("utf8"));
    } catch {
      return fail("bad-hello", "bad hello");
    }
    if (hello.type !== "hello") return fail("bad-hello", "bad hello");
    if (!tokenMatches(hello.token, opts)) return fail("forbidden", "forbidden");
    const source: WatchSourceKind = hello.source === "sim" ? "sim" : "browser";
    let minInterval = source === "sim" ? MIN_SIM_FRAME_INTERVAL_MS : MIN_FRAME_INTERVAL_MS;
    if (typeof hello.fps === "number" && hello.fps > 0) {
      minInterval = Math.max(minInterval, Math.floor(1000 / hello.fps));
    }
    const control = hello.control === true;
    if (control) {
      // After the hello the socket stays two-way: batches of input events
      // ride back on it.
      ws.on("message", (raw2, isBinary2) => {
        if (done || isBinary2) return;
        let m: any;
        try {
          m = JSON.parse(raw2.toString("utf8"));
        } catch {
          return;
        }
        if (m?.type !== "input" || !Array.isArray(m.events) || m.events.length > 64) return;
        for (const ev of m.events) session?.input(ev);
      });
    }
    session = runWatchSession(
      {
        source,
        session_uuid: hello.session_uuid,
        tmux_session: hello.tmux_session,
        minIntervalMs: minInterval,
        control,
        quality: FRAME_QUALITY,
        maxDim: FRAME_MAX_DIM,
        log: opts.log,
      },
      {
        send: (msg) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
        },
        finish: (msg) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
          done = true;
          if (msg.type === "error") ws.close(4000, msg.code);
          else ws.close(1000);
        },
        backlogged: () => ws.bufferedAmount > HIGH_WATER_BYTES,
      },
      deps,
    );
    if (done) session.stop();
  });
}
