/**
 * Loopback routes for the driven browser: POST /browser/focus?tab=<id> raises
 * a tab (or ?session_uuid=… raises the tab that session drives), POST /browser/probe
 * asks the same question without raising anything, POST /browser/reopen brings a
 * closed one back (reopenTab.ts).
 *
 * Mounted on the daemon's hook server next to the terminal and vault routes,
 * behind the same envelope of an allowed origin and the daemon's persisted
 * loopback token (authorizeLocalRequest). The web's "open tab" link resolves
 * this server through the existing get_terminal_endpoint discovery, then asks
 * it to focus the tab a `cast browser` row printed (tabId.ts). Loopback-only by
 * construction, which IS the "same machine" test: a viewer on another machine
 * reaches their own daemon, whose browsers have no such tab, and gets a clean
 * 404 to fall back on.
 *
 * Engine-agnostic: browsers are found through FocusEngine, and the route asks
 * each in turn. Three ship by default — the built-in driver's state file
 * (cheap, authoritative for that browser), a scan of every Chrome on the
 * machine that is listening for CDP (localChrome.ts), which is what finds a
 * tab in an agent-browser session without the daemon knowing anything about
 * the engine, and the extension bridge into the human's own Chrome
 * (bridge/host.ts), whose tabs no port scan can see: that Chrome runs no
 * debugging port, so the bridge host's CDP face is the only way to reach it.
 * An engine adapter with a cheaper or truer view can register its own.
 */

import type http from "http";
import { CdpConnection, listTargets, type CdpEndpoint, type CdpTarget } from "./cdp.js";
import { raiseAppByPid, raiseAppByPidSync } from "./raiseApp.js";
import { noteDeliberateRaise } from "./focusSentinel.js";
import { readState } from "./instance.js";
import { knownRealChromePid, lastBrowserProcesses, listChromeDebugPorts } from "./localChrome.js";
import { sessionPinnedTabs } from "./engineReap.js";
import { bridgeEndpoint, proveBridgeHost, readBridgeState, type BridgeState, type ProvenBridge } from "./bridge/host.js";
import { browserOfRef } from "./bridge/chromeProfiles.js";
import { isPidAlive } from "../workspace/chrome.js";
import {
  authorizeLocalRequest,
  corsHeaders,
  type TerminalServerOptions,
} from "../terminal/terminalServer.js";
import { readBody } from "../vault/vaultServer.js";
import { ownerCandidates, tmuxPaneId } from "./watchServer.js";
import { cdpWatchEngine } from "./watchSource.js";
import type { ReopenDeps } from "./reopenTab.js";

/** Why a focus request could not be honored; the web treats them all the same
 *  (fall back to opening the URL) but the distinction keeps logs debuggable. */
export type FocusFailure = "browser-stopped" | "browser-unreachable" | "tab-not-found";

export interface FocusResult {
  ok: boolean;
  reason?: FocusFailure;
  /** The full id of the tab found, when one was. */
  tab?: string;
  /** The browser process that now holds the tab, when known. The daemon's own
   *  raise of it is refused whenever another app is active (a background
   *  process may not activate an app on macOS 14+), so the caller, usually the
   *  app the human just clicked in, raises it again with this. */
  pid?: number;
}

export interface FocusTab {
  /** The CDP target id — what tabId.ts prints as `tab <id>`. */
  id: string;
  url: string;
  /** CDP port of the browser holding it. */
  port: number;
  /** The token the extension bridge host wants on its CDP face; Chrome's own
   *  endpoint has none. */
  token?: string;
  /** The browser process to bring frontmost after activation, if known. */
  pid?: number;
}

/** The CDP endpoint a tab is reached through (cdp.ts CdpEndpoint). */
export function focusEndpoint(tab: Pick<FocusTab, "port" | "token">): CdpEndpoint {
  return tab.token ? { port: tab.port, token: tab.token, raise: true } : tab.port;
}

/**
 * The seam between this route and a browser engine: the smallest capability
 * set focus needs. `listTabs` returns [] when the engine's browser is not
 * running and throws when it is running but not answering; `activate` selects
 * the tab inside its window.
 */
export interface FocusEngine {
  /** Human name for logs. */
  name: string;
  listTabs(): Promise<FocusTab[]>;
  activate(tab: FocusTab): Promise<void>;
}

/**
 * Match the way the built-in driver's `resolveTarget` matches an explicit
 * --tab: exact id first, then case-insensitive prefix — the CLI prints a
 * shortened id, so a prefix is what the web actually holds.
 */
export function matchTab<T extends { id: string }>(tabs: T[], query: string): T | null {
  if (!query) return null;
  return (
    tabs.find((t) => t.id === query) ??
    tabs.find((t) => t.id.toLowerCase().startsWith(query.toLowerCase())) ??
    null
  );
}

/** Browser-level CDP call that selects a tab in its window. */
async function activateViaCdp(tab: FocusTab): Promise<void> {
  const conn = await CdpConnection.fromPort(focusEndpoint(tab), 5_000);
  try {
    await conn.send("Target.activateTarget", { targetId: tab.id }, undefined, 5_000);
  } finally {
    conn.close();
  }
}

/** The built-in CDP driver's browser, from its state file (instance.ts). */
export const builtinFocusEngine: FocusEngine = {
  name: "builtin",
  async listTabs() {
    const state = readState();
    if (!state || !isPidAlive(state.pid)) return [];
    return (await listTargets(state.port)).map((t) => ({ id: t.targetId, url: t.url, port: state.port, pid: state.pid }));
  },
  activate: activateViaCdp,
};

/**
 * Every other Chrome on the machine that answers CDP — agent-browser sessions,
 * throwaway debug Chromes. A port that stopped answering between the scan and
 * the probe is skipped, not fatal: it belongs to some other agent's browser.
 * The process list is the last one taken (localChrome.ts lastBrowserProcesses):
 * a click for a tab that is gone is answered by every engine, and a fresh
 * `ps` held that answer for 3 to 17s on a loaded machine (2026-11-11).
 */
export const localChromeFocusEngine: FocusEngine = {
  name: "local-chrome",
  async listTabs() {
    const tabs: FocusTab[] = [];
    await Promise.all(
      listChromeDebugPorts(await lastBrowserProcesses()).map(async ({ port, pid }) => {
        try {
          for (const t of await listTargets(port)) tabs.push({ id: t.targetId, url: t.url, port, pid });
        } catch {
          /* not ours to worry about */
        }
      }),
    );
    return tabs;
  },
  activate: activateViaCdp,
};

/** What the bridge engine reads and calls; injectable for tests. */
export interface BridgeFocusDeps {
  readState(): BridgeState | null;
  isPidAlive(pid: number): boolean;
  prove(state: BridgeState): Promise<ProvenBridge>;
  listTargets(ep: CdpEndpoint): Promise<CdpTarget[]>;
  /** The human's Chrome process, to bring frontmost; null when not known
   *  yet. Must answer without listing processes: the click waits on it. */
  realChromePid(): number | null;
}

/**
 * The human's own Chrome, through the extension bridge host. The host's
 * `/json/list` is the tab list and `Target.activateTarget` on its socket
 * becomes `chrome.tabs.update({active}) + chrome.windows.update({focused})`
 * in the extension, so activation here selects the tab AND raises its window
 * inside Chrome; the pid raise then brings Chrome itself over other apps.
 * The token rides on the endpoint, never on a command line.
 *
 * Silence rules match the other engines: no config or a dead host is "no
 * browser here" ([]), a host that answers but cannot prove itself or refuses
 * the list throws (browser-unreachable).
 */
export function makeBridgeFocusEngine(deps: BridgeFocusDeps): FocusEngine {
  return {
    name: "bridge",
    async listTabs() {
      const state = deps.readState();
      if (!state?.token) return [];
      if (!state.hostPid || !deps.isPidAlive(state.hostPid)) return [];
      const ep = bridgeEndpoint(await deps.prove(state));
      const pid = deps.realChromePid() ?? undefined;
      return (await deps.listTargets(ep)).map((t) => ({ id: t.targetId, url: t.url, port: state.port, token: state.token, pid }));
    },
    activate: activateViaCdp,
  };
}

// The bridge host and the extension answer through a Chrome that may be
// busy: a proof that normally lands in tens of milliseconds took 9s on a
// loaded machine (load average 330, 2026-09-13), and the default 1.2s proof
// and 5s list turned every "open tab" click into "tab not found" — the
// bridge threw, and "unreachable" ranks below the clone's honest miss. Same
// patience the watch stream dials with (watchSource.ts realCdpDeps).
const BRIDGE_FOCUS_TIMEOUT_MS = 30_000;

export const bridgeFocusEngine: FocusEngine = makeBridgeFocusEngine({
  readState: readBridgeState,
  isPidAlive,
  prove: (state) => proveBridgeHost(state, BRIDGE_FOCUS_TIMEOUT_MS),
  listTargets: (ep) => listTargets(ep, BRIDGE_FOCUS_TIMEOUT_MS),
  // The browser that holds the paired profile (Chrome, Brave, Edge); any of them before a pairing.
  realChromePid: () => {
    const pinned = readBridgeState()?.profile;
    return knownRealChromePid(pinned ? browserOfRef(pinned) : undefined);
  },
});

// Activating a tab selects it inside its window, but a window behind other
// apps stays behind them — so the route also brings that Chrome frontmost,
// via the pid-addressed Apple event in raiseApp.ts. Best effort; tab
// selection already happened if it fails.

/** Engines the route consults, in order. */
const engines: FocusEngine[] = [builtinFocusEngine, localChromeFocusEngine, bridgeFocusEngine];

export interface FocusDeps {
  engines: FocusEngine[];
  raiseApp: (pid: number, log?: (line: string) => void) => void;
  log?: (line: string) => void;
  /** How /browser/reopen runs the open; injectable for tests. */
  reopen?: ReopenDeps;
  /** The tabs a session drives, from its owner keys, in the order to try
   *  them. */
  resolveSessionTabs?: (candidates: string[]) => string[];
}

/**
 * Every tab the session has pinned, newest first, then the one the watch
 * stream resolves (which also knows the built-in driver's ownership table).
 * Pins are only names: a session that drives named tabs keeps a default pin
 * on a tab closed long ago, and the browser's listing says which are alive.
 */
const sessionTabsOf = (candidates: string[]): string[] => {
  const watched = cdpWatchEngine().resolveTab(candidates);
  return [...sessionPinnedTabs(candidates), ...("tabId" in watched ? [watched.tabId] : [])];
};

const defaultDeps = (raiseApp = raiseAppByPid): FocusDeps => ({ engines, raiseApp, resolveSessionTabs: sessionTabsOf });

/** The session a request names, the way the watch stream's hello does. */
function ownerOf(fields: { session_uuid?: unknown; tmux_session?: unknown }): Promise<string[]> {
  return ownerCandidates(
    {
      session_uuid: typeof fields.session_uuid === "string" ? fields.session_uuid : undefined,
      tmux_session: typeof fields.tmux_session === "string" ? fields.tmux_session : undefined,
    },
    tmuxPaneId,
  );
}

/**
 * The same raise for a CLI that keeps working afterwards (`cast browser
 * login`). The raise must have LANDED before the next engine call: the focus
 * guard (focusGuard.ts) reads who is frontmost before each call and hands
 * focus back if the managed Chrome took it during the call — an async raise
 * that completes mid-call is read as a theft and undone.
 */
export function focusBrowserTabBlocking(query: string | string[]): Promise<FocusResult> {
  return focusBrowserTab(query, defaultDeps(raiseAppByPidSync));
}

/**
 * Ask every engine for its tabs at once; the first engine to REPORT the tab
 * (and, when `activate` is given, to activate it) wins, and the others are not
 * waited for. A CDP target id is unique across browsers, so whichever engine
 * finds it has found the tab, and order only matters for the failure report.
 * Listing is where the time goes — a `ps` pass over 1,500 processes (8s on a
 * loaded machine), a bridge proof, a `/json/list` from a busy Chrome — and a
 * tab in the human's Chrome sits behind the last engine: asked in sequence,
 * or waited for together, the route outlived the web's patience and the click
 * did nothing.
 *
 * `queries` are tab ids in order of preference, and each listing is read for
 * the first of them it holds: the engine that answers settles the click,
 * rather than every engine having to report that the preferred tab is gone
 * before the next one is looked for.
 *
 * When no engine has it, the reported failure is the most hopeful one seen:
 * a stopped engine beside a running one that merely lacks the tab reads as
 * "tab-not-found", not "browser-stopped".
 */
async function findTab(
  queries: string[],
  engines: FocusEngine[],
  activate?: (engine: FocusEngine, tab: FocusTab) => Promise<void>,
): Promise<{ tab: FocusTab } | { reason: FocusFailure }> {
  let reason: FocusFailure = "browser-stopped";
  const rank: Record<FocusFailure, number> = { "browser-stopped": 0, "browser-unreachable": 1, "tab-not-found": 2 };
  const worse = (r: FocusFailure) => {
    if (rank[r] > rank[reason]) reason = r;
  };

  // Listings settle in arrival order onto a queue the loop below drains, so
  // a fast engine that has the tab is acted on while a slow one is still
  // scanning.
  type Listed = { engine: FocusEngine; tabs: FocusTab[] | null };
  const queue: Listed[] = [];
  let wake: (() => void) | null = null;
  let pending = engines.length;
  for (const engine of engines) {
    engine.listTabs().then(
      (tabs) => queue.push({ engine, tabs }),
      () => queue.push({ engine, tabs: null }),
    ).finally(() => {
      pending -= 1;
      wake?.();
    });
  }

  while (queue.length || pending) {
    if (!queue.length) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
      continue;
    }
    const { engine, tabs } = queue.shift()!;
    if (tabs === null) {
      worse("browser-unreachable");
      continue;
    }
    if (!tabs.length) continue;

    const tab = queries.reduce<FocusTab | null>((found, q) => found ?? matchTab(tabs, q), null);
    if (!tab) {
      worse("tab-not-found");
      continue;
    }
    if (!activate) return { tab };
    try {
      await activate(engine, tab);
    } catch {
      worse("browser-unreachable");
      continue;
    }
    return { tab };
  }
  return { reason };
}

export async function focusBrowserTab(query: string | string[], deps: FocusDeps = defaultDeps()): Promise<FocusResult> {
  const found = await findTab([query].flat(), deps.engines, (engine, tab) => engine.activate(tab));
  if ("reason" in found) return { ok: false, reason: found.reason };
  const { tab } = found;
  // This raise is asked for — tell the sentinel not to bounce it.
  noteDeliberateRaise();
  if (tab.pid) deps.raiseApp(tab.pid, deps.log);
  return { ok: true, tab: tab.id, ...(tab.pid ? { pid: tab.pid } : {}) };
}

/**
 * Whether the tab still exists, touching nothing: the web asks on hover so a
 * pill whose tab an agent closed reads as gone before the transcript says so.
 */
export async function probeBrowserTab(query: string | string[], deps: Pick<FocusDeps, "engines"> = defaultDeps()): Promise<FocusResult> {
  const found = await findTab([query].flat(), deps.engines);
  return "reason" in found ? { ok: false, reason: found.reason } : { ok: true, tab: found.tab.id };
}

/**
 * The focus route's request: `tab` names the tab a row printed, and the
 * session it ran in rides along. The session's own tabs, most recently
 * pinned first, stand in when the row named none (its output went through
 * grep or tail) and when the row's tab is gone: agents switch, share and
 * close each other's tabs, so an older row's tab often is. All are looked
 * for in one pass, the row's first: a browser that holds one of the
 * session's tabs and not the row's says the row's is gone, without waiting
 * on the slowest engine to say so too.
 */
export async function focusRequestedTab(
  params: URLSearchParams,
  deps: FocusDeps,
  act: (tabs: string[], deps: FocusDeps) => Promise<FocusResult> = focusBrowserTab,
): Promise<{ tab: string; result: FocusResult }> {
  const rowTab = params.get("tab") ?? "";
  const sessionTabs =
    deps.resolveSessionTabs?.(await ownerOf({ session_uuid: params.get("session_uuid"), tmux_session: params.get("tmux_session") })) ?? [];
  const queries = [rowTab, ...sessionTabs].filter((q, i, all) => q && !all.slice(0, i).some((earlier) => earlier && matchTab([{ id: q }], earlier)));
  if (!queries.length) return { tab: "", result: { ok: false, reason: "tab-not-found" } };
  const result = await act(queries, deps);
  return { tab: result.tab ?? queries[0], result };
}

/**
 * HTTP endpoint for tab focus, mounted on the daemon's loopback hook server.
 * Returns true when the request was handled.
 */
export function handleBrowserFocusHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: TerminalServerOptions,
  deps: FocusDeps = defaultDeps(),
): boolean {
  const url = req.url ?? "";
  if (!url.startsWith("/browser/")) return false;
  const headers = { "Content-Type": "application/json", ...corsHeaders(req.headers.origin, opts) };

  if (req.method === "OPTIONS") {
    res.writeHead(204, headers);
    res.end();
    return true;
  }

  if (!authorizeLocalRequest(req, opts)) {
    res.writeHead(403, headers);
    res.end(JSON.stringify({ error: "forbidden" }));
    return true;
  }

  // The handlers below answer later, off this call. One that throws (an
  // engine, the body read, the reopen import) must still answer the request:
  // unhandled, the rejection reaches the daemon and the caller waits forever.
  const failed = (err: unknown): void => {
    opts.log(`[BROWSER] ${url.split("?")[0]} failed: ${(err as Error)?.message ?? err}`);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(500, headers);
    res.end(JSON.stringify({ error: "internal" }));
  };

  if (req.method === "POST" && url.startsWith("/browser/focus")) {
    const params = new URL(url, "http://localhost").searchParams;
    void focusRequestedTab(params, { ...deps, log: deps.log ?? opts.log }).then(({ tab, result }) => {
      // Both outcomes are logged: a click that did nothing is otherwise
      // invisible from every side (the web stays quiet by design).
      const label = tab || "for the session";
      opts.log(result.ok ? `[BROWSER] Focused tab ${label}` : `[BROWSER] Could not focus tab ${label}: ${result.reason}`);
      res.writeHead(result.ok ? 200 : 404, headers);
      res.end(JSON.stringify(result));
    }).catch(failed);
    return true;
  }

  // Same request shape as focus; answers whether the tab is there and
  // raises nothing. Not logged: the web asks on every hover.
  if (req.method === "POST" && url.startsWith("/browser/probe")) {
    const params = new URL(url, "http://localhost").searchParams;
    void focusRequestedTab(params, deps, probeBrowserTab).then(({ result }) => {
      res.writeHead(result.ok ? 200 : 404, headers);
      res.end(JSON.stringify(result));
    }).catch(failed);
    return true;
  }

  // The tab is gone and the human said to bring the page back: open it as
  // the session (reopenTab.ts), then raise it like a focus would. The body
  // names the page and the session the way the watch stream's hello does.
  if (req.method === "POST" && url.startsWith("/browser/reopen")) {
    void (async () => {
      const raw = await readBody(req, 16 * 1024);
      let body: { url?: unknown; session_uuid?: unknown; tmux_session?: unknown } = {};
      try {
        body = raw ? JSON.parse(raw.toString("utf8")) : {};
      } catch {
        /* handled below as a bad request */
      }
      const pageUrl = typeof body.url === "string" ? body.url : "";
      const candidates = await ownerOf(body);
      // Loaded on the reopen route only (boot graph guard).
      const { reopenBrowserTab } = await import("./reopenTab.js");
      const result = await reopenBrowserTab({ url: pageUrl, candidates }, deps.reopen);
      if (!result.ok) {
        opts.log(`[BROWSER] Could not reopen ${pageUrl}: ${result.reason}${result.detail ? ` (${result.detail})` : ""}`);
        res.writeHead(result.reason === "bad-request" ? 400 : 502, headers);
        res.end(JSON.stringify(result));
        return;
      }
      opts.log(`[BROWSER] Reopened ${pageUrl} as tab ${result.tabId}`);
      const focused = await focusBrowserTab(result.tabId, { ...deps, log: deps.log ?? opts.log });
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, tabId: result.tabId, focused: focused.ok, ...(focused.pid ? { pid: focused.pid } : {}) }));
    })().catch(failed);
    return true;
  }

  res.writeHead(404, headers);
  res.end(JSON.stringify({ error: "not found" }));
  return true;
}
