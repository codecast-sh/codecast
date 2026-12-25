/**
 * Real-Chrome mode: routing `cast browser` verbs at the user's own Chrome
 * through the extension bridge instead of the managed clone.
 *
 * Because the bridge host IS a CDP endpoint, this file holds no transport:
 * `CdpConnection.fromPort(bridgeEndpoint)`, `listTargets`, `attachToTarget`
 * and every verb work exactly as they do against the clone. What is left is
 * policy — which tab a session may act on — and it is stricter than the
 * clone's. These are the human's own tabs, so an agent session only ever
 * acts on a tab it opened (or one named explicitly with --tab); there is no
 * "fall back to some free tab". A human with no session id gets their focused
 * tab, which is what they mean.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { CdpConnection, listTargets, type CdpEndpoint, type CdpTarget, withSession } from "../cdp.js";
import { attachToTarget, type InstanceState, type PageSession } from "../instance.js";
import { browserHome } from "../profile.js";
import { isPidAlive } from "../../workspace/chrome.js";
import { withFileLockSync } from "../../lockFile.js";
import { armRecorder } from "../observe.js";
import { routedTab, isRealSession, requestTabName, type EngineOptions } from "../engine.js";
import { agentSetupLines } from "@codecast/shared/contracts";
import { fmt } from "../../colors.js";
import {
  bridgeEndpoint, bridgeStatus, bridgeWsUrl, ensureBridgeHost, proveBridgeHost, readBridgeState, waitForExtension, type BridgeHostStarter,
  type BridgeHostStatus, type BridgeState, type ProvenBridge,
  requestBrowserProfile,
} from "./host.js";
import { bridgeBrowser, launchRealChrome, realChromeRunning, settlePairingPage, wakeExtension } from "./realChrome.js";
import { realChromePid } from "../localChrome.js";
import { BRIDGE_STORE_URL } from "./protocol.js";
import { isCloudBrowserHost } from "../hostScreen.js";
import { lastLinkedLaptop, ownUserId, pickLaptopLink, readLaptopLinks, probeLaptopLink, readLaptopLink, readLaptopLinkClosed, revokedVerdict, switchNotice, type LinkVerdict } from "./laptopLink.js";

const cloneScope = new AsyncLocalStorage<boolean>();

export const isAdvancedClone = (): boolean => cloneScope.getStore() === true;
export const withAdvancedClone = <T>(run: () => T): T => cloneScope.run(true, run);

// ---------------------------------------------------------------------------
// Per-session state: which real tab is mine, and is real mode sticky
// ---------------------------------------------------------------------------

/**
 * Which browser a session's ordinary verbs drive. `real` is the human's
 * Chrome and the default; `clone` only ever comes from the advanced scope;
 * `pane` is the desktop app's browser pane opened for this session
 * (desktopPane.ts), chosen with `cast browser target pane`.
 */
export type StickyMode = "real" | "clone" | "pane";

interface RealState {
  /** Real-Chrome target (see protocol.ts targetIdOfTab) each session works in. */
  tabsBySession?: Record<string, string>;
  /** Sticky `cast browser target <mode>` choices, keyed like tabsBySession. */
  stickyBySession?: Record<string, StickyMode>;
  /** The desktop pane (registry paneId) each session last drove, so a pane
   *  the human closed is reported once as closed rather than as never had. */
  paneBySession?: Record<string, string>;
}

function realStatePath(): string {
  return path.join(browserHome(), "real.json");
}

function readRealState(): RealState {
  try {
    return JSON.parse(fs.readFileSync(realStatePath(), "utf-8")) as RealState;
  } catch {
    return {};
  }
}

function writeRealState(state: RealState): void {
  fs.mkdirSync(browserHome(), { recursive: true, mode: 0o700 });
  const tmp = `${realStatePath()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, realStatePath());
}

/**
 * Read, change and write real.json as one step. Every agent session on the
 * machine writes its own claim into this one file; two that read it at once
 * and each wrote back its own copy dropped the other's claim, leaving that
 * session told it had no tab and its tab orphaned (soak ct-87421). `change`
 * returns the new state, or null to leave the file alone.
 *
 * Every verb passes through here and nearly all of them change nothing (the
 * tab is already recorded, no tab closed), so those never take the lock: the
 * file is replaced by rename, and a read without the lock sees a whole state.
 * When every verb queued for it, a loaded machine had sessions giving up on
 * the lock with nothing to write (ct-116976).
 */
function updateRealState(change: (s: RealState) => RealState | null): void {
  if (!change(readRealState())) return;
  withFileLockSync(`${realStatePath()}.lock`, () => {
    const next = change(readRealState());
    if (next) writeRealState(next);
  }, { waitMs: REAL_STATE_WAIT_MS });
}

/** A claim that is not written leaves an open tab with no owner, so a real write outwaits a queue of slow writers. */
const REAL_STATE_WAIT_MS = 30_000;

/** Sessions with no key share one slot, same as the clone's activeTargetId. */
const keyOf = (sessionKey: string | null): string => sessionKey ?? "global";

export function setStickyTarget(sessionKey: string | null, mode: StickyMode): void {
  updateRealState((s) => (s.stickyBySession?.[keyOf(sessionKey)] === mode ? null : { ...s, stickyBySession: { ...(s.stickyBySession ?? {}), [keyOf(sessionKey)]: mode } }));
}

/** The choice a session made with `cast browser target`, or null when it never did. */
export function explicitTarget(sessionKey: string | null): StickyMode | null {
  return readRealState().stickyBySession?.[keyOf(sessionKey)] ?? null;
}

export function rememberDesktopPane(sessionKey: string | null, paneId: string): void {
  updateRealState((s) => (s.paneBySession?.[keyOf(sessionKey)] === paneId ? null : { ...s, paneBySession: { ...(s.paneBySession ?? {}), [keyOf(sessionKey)]: paneId } }));
}

export function rememberedDesktopPane(sessionKey: string | null): string | null {
  return readRealState().paneBySession?.[keyOf(sessionKey)] ?? null;
}

export function forgetDesktopPane(sessionKey: string | null): void {
  updateRealState((s) => {
    if (!s.paneBySession?.[keyOf(sessionKey)]) return null;
    const panes = { ...s.paneBySession };
    delete panes[keyOf(sessionKey)];
    return { ...s, paneBySession: panes };
  });
}

/** Has the extension ever proved itself to this machine's bridge host (or does a live laptop link stand in for it)? */
export function extensionPaired(): boolean {
  if (laptopBridge) return true;
  const state = readBridgeState();
  return !!state?.token && !!state.extensionSeenAt;
}

// ---------------------------------------------------------------------------
// A cloud host driving its laptop's Chrome (bridge/laptopLink.ts)
// ---------------------------------------------------------------------------

/** The laptop's bridge, proven this invocation, when this host reaches it with the extension on it. */
let laptopBridge: (ProvenBridge & { laptop: string }) | null = null;
let hostBrowserVerdict: LinkVerdict | null = null;
let selectedDevice: string | undefined;
// A subscription runs in another process, possibly after a different laptop links.
export const browserDestination = () => selectedDevice;

/**
 * Decide, once per invocation, which Chrome a cloud host's commands drive:
 * the laptop's through its link when that proves healthy within the probe
 * budget, else the host's own exactly as before. Prints one line when the
 * choice changed since the last command here. A no-op off a remote device,
 * and on one with no link file or its own paired extension.
 */
export async function selectHostBrowser(
  note: (line: string) => void = (l) => console.error(fmt.muted(l)),
  on?: string,
  opts?: { explicitDestination?: boolean },
): Promise<LinkVerdict | null> {
  laptopBridge = null;
  selectedDevice = undefined;
  hostBrowserVerdict = null;
  if (on !== undefined) {
    if (!hostHasNoHumanChrome()) throw new Error("--on requires a cloud host with a managed browser");
    if (on === "host") {
      if (opts?.explicitDestination !== false) selectedDevice = on;
      return null;
    }
    if (!on.trim()) throw new Error("--on requires host, laptop, a laptop name or a device id");
    const picked = pickLaptopLink(readLaptopLinks(browserHome(), ownUserId()), on);
    if ("error" in picked) throw new Error(picked.error);
    const verdict = await probeLaptopLink(picked.link);
    if (verdict.mode !== "laptop") throw new Error(verdict.reason);
    selectedDevice = opts?.explicitDestination === false ? undefined : (picked.link.device || picked.link.laptop);
    laptopBridge = { ...verdict.bridge, laptop: verdict.laptop };
    hostBrowserVerdict = verdict;
    return verdict;
  }
  if (!isCloudBrowserHost() || humanExtensionPaired()) return null;
  const link = readLaptopLink();
  // The link's own connection removes the file when it ends, so a laptop
  // that just went away usually leaves no file at all: still a switch. A
  // laptop that closed it because it revoked this host said so first.
  const closed = link ? null : readLaptopLinkClosed();
  const gone = link ? null : closed?.laptop ?? lastLinkedLaptop();
  if (!link && !gone) return null;
  const v: LinkVerdict = link ? await probeLaptopLink(link)
    : closed ? revokedVerdict(closed.laptop, closed.hostId)
    : { mode: "host", laptop: gone!, reason: `${gone}'s link is closed (the laptop is off, asleep or offline)` };
  hostBrowserVerdict = v;
  if (v.mode === "laptop") laptopBridge = { ...v.bridge, laptop: v.laptop };
  const line = switchNotice(v);
  if (line) note(line);
  return v;
}

/** A human's Chrome paired on this remote box: it keeps the ordinary default, and no laptop stands in for it. */
function humanExtensionPaired(): boolean {
  const state = readBridgeState();
  return !!state?.token && !!state.extensionSeenAt && !state.hostChrome;
}

/**
 * Whether this invocation drives the host's own Chrome through its extension
 * (hostExtension.ts), decided by prepareHostChrome. False drives it over CDP
 * alone, the way a host did before it carried the extension.
 */
let hostChromeLive = false;
let hostChromeReason: string | null = null;

/**
 * The verbs that act on a page, and so may start the host's Chrome to get
 * one. Every other verb (status, tabs, stop, sync, the bridge host itself)
 * uses the extension only when it is already up: a list of the verbs that
 * may launch, so a new or internal verb never launches by accident.
 */
const PAGE_VERBS = new Set([
  "open", "snapshot", "read", "click", "type", "fill", "press", "hover", "focus", "select", "scroll", "upload", "download", "drag",
  "wait", "text", "get", "diff", "back", "forward", "reload", "tab", "console", "errors", "network", "cookies", "storage", "inspect",
  "react", "vitals", "a11y", "trace", "record", "shot", "do", "show", "find", "eval", "viewport", "dialogs", "start", "handoff", "subscribe", "type-secret",
]);

/** Verbs that act on the whole profile rather than a tab: on a host they always take CDP to its Chrome. */
const PROFILE_VERBS = new Set(["sync", "login", "grant"]);

/**
 * On a cloud host whose sessions use its own Chrome: bring that Chrome up
 * with the Codecast extension loaded and paired, so the verb runs through the
 * bridge like it does on a laptop (handoff cards, the session's tab group).
 * Anything that stops that leaves this verb on CDP alone, said once.
 * `CAST_BROWSER_HOST_EXTENSION=0` keeps a host on CDP alone.
 */
export async function prepareHostChrome(verb: string, note: (line: string) => void = (l) => console.error(fmt.muted(l))): Promise<void> {
  hostChromeLive = false;
  hostChromeReason = null;
  if (!hostOwnsBrowser() || process.env.CAST_BROWSER_HOST_EXTENSION === "0") return;
  const { hostExtensionDir, readyHostChrome } = await import("../hostExtension.js");
  if (!hostExtensionDir()) {
    hostChromeReason = "this cast carries no copy of the extension";
    return;
  }
  // Cookies and site permissions are the profile's, reached over the host
  // Chrome's own CDP port (sync.ts carries logins in there); through the
  // extension they would be refused as a human's Chrome (cliEngine CLONE_ONLY).
  if (PROFILE_VERBS.has(verb)) return;
  if (!PAGE_VERBS.has(verb)) {
    hostChromeLive = extensionReady();
    return;
  }
  const r = await readyHostChrome((l) => note(`  ${l}`)).catch((err: Error) => ({ ok: false as const, reason: err.message }));
  hostChromeLive = r.ok;
  if (!r.ok) {
    hostChromeReason = r.reason;
    note(`  this host's Chrome runs without the Codecast extension for now: ${r.reason}`);
  } else if (r.paired) note("  paired the Codecast extension in this host's Chrome");
}

/** What prepareHostChrome found, for status: driven through the extension, or why not. */
export const hostChromeExtension = (): { live: boolean; reason: string | null } => ({ live: hostChromeLive, reason: hostChromeReason });

/** What selectHostBrowser decided this invocation, for status. */
export const hostBrowserChoice = (): LinkVerdict | null => hostBrowserVerdict;

/** The bridge real mode talks to: the laptop's through the link, else this machine's own. */
function activeBridgeState(): BridgeState | null {
  return laptopBridge ?? readBridgeState();
}

/**
 * Is the human's Chrome reachable right now: a live host holding a proven
 * extension connection. Read off the state file the host maintains, so every
 * verb can ask without a round trip.
 */
export function extensionReady(): boolean {
  if (laptopBridge) return true;
  const state = readBridgeState();
  return !!state?.token && !!state.hostPid && isPidAlive(state.hostPid) && state.extensionConnected === true;
}

/**
 * A cloud host, shared/team Linux host, rented Mac, or screenless Linux server
 * has no human at its screen and no human's Chrome to reach: its browser is
 * the box's own Chrome, painted on the screen the live view and VNC show, with
 * logins carried in by `cast browser sync` or Vault saved sign-ins. A box
 * someone did pair an extension on keeps the ordinary default.
 */
export function hostOwnsBrowser(): boolean {
  return hostHasNoHumanChrome() && !laptopBridge;
}

/**
 * A cloud/shared/screenless host with no human-paired extension of its own: no
 * human's Chrome sits on it, whether or not its sessions reach a laptop's
 * (selectHostBrowser). What decides how its own Chrome's profile starts
 * (managedBrowser.ts).
 */
export function hostHasNoHumanChrome(isCloud = isCloudBrowserHost()): boolean {
  if (!isCloud) return false;
  const state = readBridgeState();
  return !state?.token || !state.extensionSeenAt || !!state.hostChrome;
}

/**
 * Ordinary commands use the human's Chrome, or the host's own on a remote
 * device (hostOwnsBrowser). Clone scope lasts one invocation.
 * A session that chose its desktop pane keeps it until it chooses again or
 * the pane is reported closed (desktopPane.ts resolveDesktopPane).
 */
export function stickyTarget(sessionKey: string | null, opts: { settle?: boolean } = {}): StickyMode {
  if (isAdvancedClone()) return "clone";
  if (hostOwnsBrowser()) return hostChromeLive ? "real" : "clone";
  if (selectedDevice) return "real";
  if (explicitTarget(sessionKey) === "pane") return "pane";
  if (opts.settle) setStickyTarget(sessionKey, "real");
  return "real";
}

export interface TargetFlags {
  real?: boolean;
  clone?: boolean;
  pane?: boolean;
}

export function isRealMode(opts: TargetFlags, sessionKey: string | null): boolean {
  if (opts.clone) throw new Error("The --clone shortcut is no longer supported. Ordinary browser commands use the human's Chrome; a disconnected extension is not permission to launch another browser.");
  if (opts.real) return true;
  if (opts.pane) return false;
  return stickyTarget(sessionKey, { settle: true }) === "real";
}

/**
 * Whether this verb drives the desktop pane: asked for with `--pane`, or the
 * session's sticky choice. `--real` on the line overrides the sticky pane for
 * one verb, the same way it overrides everything else.
 */
export function isPaneMode(opts: TargetFlags, sessionKey: string | null): boolean {
  if (opts.real || opts.clone || isAdvancedClone() || hostOwnsBrowser() || selectedDevice) return false;
  return opts.pane === true || explicitTarget(sessionKey) === "pane";
}

/**
 * What a session on the clone should hear when it meets a sign-in wall: the
 * human's Chrome already holds that login, and the one step that reaches it
 * from where the bridge stands. Null when the session is already there.
 */
export function realModeHint(sessionKey: string | null): string | null {
  // A host that owns its browser has no person's Chrome to send anyone to.
  if (hostOwnsBrowser() || stickyTarget(sessionKey) === "real") return null;
  if (extensionReady()) {
    return "your real Chrome is paired and holds this login: `cast browser target real` moves this session there (`open --real <url>` for one verb)";
  }
  if (extensionPaired()) {
    return `your real Chrome holds this login, but the codecast extension is not connected right now: open Chrome (or reload the extension), then \`cast browser target real\`. If it is no longer installed, \`cast browser target real\` puts the setup card in front of the person`;
  }
  return `your real Chrome holds this login: \`cast browser target real\` puts the setup card for the Codecast extension in front of the person`;
}

/**
 * Pull `--real` / `--clone` out of a raw argument list. Passthrough verbs
 * accept unknown options and forward them to the engine, so these two must
 * be taken off the line here or the engine would receive them.
 */
export function splitTargetFlags(args: string[]): TargetFlags & { args: string[] } {
  const real = args.includes("--real") || undefined;
  const clone = args.includes("--clone") || undefined;
  const pane = args.includes("--pane") || undefined;
  // `--browser <id>` picks the connected Chrome profile; it is cast's, never the engine's.
  // `--tab <name>` (alias `--session`) picks a named tab of this agent's (engine.ts
  // requestTabName); passed on, `--session` would point the engine at another agent's tab.
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--real" || a === "--clone" || a === "--pane") continue;
    if ((a === "--tab" || a === "--session") && i + 1 < args.length) {
      requestTabName(args[++i]);
      continue;
    }
    if (a.startsWith("--tab=") || a.startsWith("--session=")) {
      requestTabName(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (a === "--browser" && i + 1 < args.length) {
      requestBrowserProfile(args[++i]);
      continue;
    }
    if (a.startsWith("--browser=")) {
      requestBrowserProfile(a.slice("--browser=".length));
      continue;
    }
    rest.push(a);
  }
  return { real, clone, pane, args: rest };
}

// ---------------------------------------------------------------------------
// The bridge as the engine's browser
// ---------------------------------------------------------------------------

/** The bridge config, or the setup instruction. Sync, for callers that only
 *  need the port and token (the host itself is started on `open`). */
export function requireBridgeConfigured(): BridgeState {
  const state = activeBridgeState();
  if (!state?.token) {
    throw new Error(`the extension bridge is not set up (the Codecast extension: ${BRIDGE_STORE_URL}). No separate browser was started.\n${agentSetupLines("browser").join("\n")}`);
  }
  return state;
}

/**
 * The bridge's CDP face for raw calls (reaper, pinned tab), or null when
 * there is nothing to reach: the bridge was never set up, its host is not
 * running, or what answers on the port cannot prove it is our host. Those
 * callers are courtesies that never start a host, so all three are "no".
 */
export async function bridgeEndpointIfConfigured(session?: string | null): Promise<CdpEndpoint | null> {
  if (laptopBridge) return bridgeEndpoint(laptopBridge, session);
  const state = readBridgeState();
  if (!state?.token) return null;
  try {
    return bridgeEndpoint(await proveBridgeHost(state), session);
  } catch {
    return null;
  }
}

/** A background watch or cleanup can run while the CLI drives another machine. */
export async function routedBridge(session: string): Promise<ProvenBridge> {
  const route = routedTab(session);
  if (!route || !isRealSession(session)) throw new Error("No browser route for this tab.");
  if (route.destination === "host") {
    const state = readBridgeState();
    if (!state?.hostChrome) throw new Error("The cloud browser is offline.");
    return proveBridgeHost(state);
  }
  const link = readLaptopLinks(undefined, ownUserId()).find(l => l.port.toString(36) === route.destination);
  if (!link) throw new Error("The selected laptop is offline.");
  const result = await probeLaptopLink(link);
  if (result.mode !== "laptop") throw new Error(result.reason);
  return result.bridge;
}

/**
 * The engine options that reach the browser behind a session key: a `-real`
 * key (engine.ts realSessionKey) drives the bridge, any other key drives the
 * managed Chrome, which runEngine reaches on its own. Every engine call for a
 * session must go through this so the flags never differ between calls —
 * the daemon resets its tab when they do. The bridge URL carries the token,
 * so the host is proven (host.ts probeHost) before the URL is ever built.
 *
 * Bare, this never starts a host: a down host is an error, which is what the
 * reaper and other courtesies want. A verb about to act passes the bridge
 * `requireRealBridge` returned, which started the host if it had to and saw
 * the extension on it.
 */
export async function engineBrowserFor(session: string, bridge?: ProvenBridge): Promise<EngineOptions & { session: string }> {
  if (!isRealSession(session)) return { session };
  // The session rides on the socket URL: the host scopes what this engine
  // discovers to the tabs granted to that session (bridge/host.ts).
  const state = bridge ?? (routedTab(session) ? await routedBridge(session)
    : laptopBridge ?? await proveBridgeHost(requireBridgeConfigured()));
  return { session, cdp: withSession(bridgeWsUrl(state), bridgeEndpoint(state, session)) };
}

export function rememberRealTab(sessionKey: string | null, targetId: string): void {
  updateRealState((s) => (s.tabsBySession?.[keyOf(sessionKey)] === targetId ? null : { ...s, tabsBySession: { ...(s.tabsBySession ?? {}), [keyOf(sessionKey)]: targetId } }));
}

export function ownedRealTab(sessionKey: string | null): string | undefined {
  return readRealState().tabsBySession?.[keyOf(sessionKey)];
}

const claimedRealTabs = (): Set<string> => new Set(Object.values(readRealState().tabsBySession ?? {}));

/**
 * Drop claims on tabs that no longer exist. `live` is Chrome's list as it was
 * before this waits for the lock, so a tab another session opened and claimed
 * since is missing from it too: only a tab in `claimed`, the claims on file
 * before the list was read, counts as gone.
 */
export function pruneRealTabs(live: Set<string>, claimed: Set<string> = claimedRealTabs()): void {
  const gone = new Set([...claimed].filter((id) => !live.has(id)));
  updateRealState((s) => {
    const tabs = s.tabsBySession ?? {};
    const kept = Object.fromEntries(Object.entries(tabs).filter(([, id]) => !gone.has(id)));
    return Object.keys(kept).length === Object.keys(tabs).length ? null : { ...s, tabsBySession: kept };
  });
}

export function realTabOwnership(sessionKey: string | null): { mine?: string; others: Set<string> } {
  const tabs = readRealState().tabsBySession ?? {};
  const mine = tabs[keyOf(sessionKey)];
  const others = new Set(
    Object.entries(tabs)
      .filter(([k]) => k !== keyOf(sessionKey))
      .map(([, id]) => id),
  );
  return { mine, others };
}

// ---------------------------------------------------------------------------
// Reaching the real browser
// ---------------------------------------------------------------------------

/**
 * URLs chrome.debugger may not drive, so no extension can: Chrome's own pages
 * and the Chrome Web Store, its developer dashboard included. Page.navigate
 * to one answers "Not allowed" after the tab was already attached, which read
 * as a broken bridge; naming the wall up front sends the human to click it
 * themselves instead. Null when the URL is fine.
 */
export function walledOffFromExtension(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.includes("://") ? url : `https://${url}`);
  } catch {
    return null;
  }
  if (u.protocol === "chrome:" || u.protocol === "chrome-extension:" || u.protocol === "devtools:") {
    return `Chrome does not let an extension drive ${u.protocol}// pages`;
  }
  const host = u.hostname.toLowerCase();
  if (host === "chromewebstore.google.com" || (host === "chrome.google.com" && u.pathname.toLowerCase().startsWith("/webstore"))) {
    return "Chrome does not let an extension drive the Chrome Web Store or its developer dashboard";
  }
  return null;
}

/**
 * The waits on the way to a connected extension, each the time the previous
 * rung needs to work. The worker reconnects to a fresh host within seconds
 * on its own (GRACE). When Chrome is not running at all, it is started, and
 * a cold Chrome on a loaded machine takes a while to load its extensions
 * (LAUNCH). When Chrome runs but the worker has not called in, the worker's
 * own 30 s alarm (background.js) gets its chance first (ALARM), and only
 * then is it woken from outside, which the worker answers within a few
 * seconds of the page opening (WAKE).
 */
export const EXTENSION_RECONNECT_GRACE_MS = 8_000;
export const EXTENSION_ALARM_MS = 35_000;
export const EXTENSION_WAKE_WAIT_MS = 25_000;
export const CHROME_LAUNCH_WAIT_MS = 60_000;

export type ExtensionWaits = { grace: number; alarm: number; wake: number; launch: number };

/** Test seams for the rungs, and where progress lines go. */
export interface RealChromeDeps {
  /** Start Chrome and wake the worker when they are needed (a verb); false reports only (status). */
  repair?: boolean;
  chromeRunning?: () => boolean;
  launchChrome?: () => boolean | Promise<boolean>;
  /** Called with the outage key; false when this outage was already woken. */
  wakeExtension?: (outage: string) => boolean | Promise<boolean>;
  /** The human's Chrome process, part of the outage key: a relaunched Chrome is a new outage. */
  chromePid?: () => number | null;
  /** Progress, on stderr by default so a `--json` stdout stays clean. */
  note?: (line: string) => void;
  waits?: Partial<ExtensionWaits>;
}

/**
 * The bridge with its host up, and whether the extension is on it. Nothing
 * on the way is reported when it can be done instead: a host that is not
 * running is started; a Chrome that is not running is started, in the
 * background; a worker that Chrome ended is given its own alarm's time to
 * come back and then woken from its options page. Each rung runs only when
 * the extension has paired with this machine before, because a wake needs
 * the extension installed, and until then the setup steps are the answer.
 * Every question about the real Chrome's reachability goes through here,
 * whether it wants the answer (status) or a bridge to act on
 * (requireRealBridge). `start` is the test seam for bringing the host up.
 */
export async function connectRealBridge(
  start?: BridgeHostStarter,
  deps: RealChromeDeps = {},
): Promise<{ bridge: ProvenBridge & { started: boolean }; status: BridgeHostStatus }> {
  requireBridgeConfigured();
  // The laptop's bridge was proven this invocation; nothing here can start
  // its host or its Chrome, so its status is the whole answer.
  if (laptopBridge) return { bridge: { ...laptopBridge, started: false }, status: await bridgeStatus(laptopBridge) };
  const note = deps.note ?? ((line: string) => console.error(fmt.muted(`  ${line}`)));
  // The host's own Chrome is cast's to start and pair, never a human's to wake.
  if (hostOwnsBrowser() && hostChromeLive) {
    const { readyHostChrome } = await import("../hostExtension.js");
    const r = await readyHostChrome(note);
    if (!r.ok) throw new Error(`this host's Chrome lost its Codecast extension: ${r.reason}`);
    return { bridge: { ...r.bridge, started: false }, status: r.status };
  }
  const bridge = await ensureBridgeHost(start, { note });
  const w: ExtensionWaits = { grace: EXTENSION_RECONNECT_GRACE_MS, alarm: EXTENSION_ALARM_MS, wake: EXTENSION_WAKE_WAIT_MS, launch: CHROME_LAUNCH_WAIT_MS, ...deps.waits };
  let status = await waitForExtension(bridge, w.grace);
  if (status.extensionConnected || !extensionPaired() || deps.repair === false) return { bridge, status };

  if (!(deps.chromeRunning ?? realChromeRunning)()) {
    note("Chrome is not running; starting it in the background and waiting for the extension…");
    if (await (deps.launchChrome ?? launchRealChrome)()) status = await waitForExtension(bridge, w.launch);
    else note("no Chrome binary found to start");
    return { bridge, status };
  }

  note(`the Chrome extension has not reconnected yet; giving it up to ${Math.round(w.alarm / 1000)}s…`);
  status = await waitForExtension(bridge, Math.max(0, w.alarm - w.grace));
  if (status.extensionConnected) return { bridge, status };
  // One wake per outage machine wide (realChrome.ts takeWake): a session
  // that finds this outage already woken waits instead of adding a tab. An
  // outage is the last proven connection AND the Chrome process: a Chrome
  // relaunched during the outage never proved anything yet, and it deserves
  // its one wake even though extensionSeenAt has not moved.
  const outage = `${readBridgeState()?.extensionSeenAt ?? 0}:${(deps.chromePid ?? (() => realChromePid(undefined, bridgeBrowser())))() ?? 0}`;
  if (await (deps.wakeExtension ?? wakeExtension)(outage)) note("waking the extension from its options page (a tab opens in Chrome and closes itself)…");
  else note("the extension was already woken for this outage; waiting on that…");
  status = await waitForExtension(bridge, w.wake).catch((err) => {
    settlePairingPage(false);
    throw err;
  });
  settlePairingPage(status.extensionConnected);
  return { bridge, status };
}

/**
 * A ready bridge: host up and the extension on the other end. Failing here,
 * with the setup instructions, beats failing on the first verb with less
 * context — a host with no extension can only ever answer errors.
 */
export async function requireRealBridge(start?: BridgeHostStarter, deps?: RealChromeDeps): Promise<ProvenBridge> {
  const { bridge, status } = await connectRealBridge(start, deps);
  if (!status.extensionConnected) {
    throw new Error(
      (extensionPaired()
        ? "the cast bridge extension did not connect to this machine's bridge host, after Chrome was started or the extension was woken.\n" +
          "  Chrome's extension system is not answering: reload the extension at chrome://extensions, or restart Chrome.\n" +
          "  (The wake opens the extension's options page as a tab once per outage; it closes itself.)\n"
        : "the cast bridge extension has not been paired with this machine's bridge host.\n") +
        `  The extension is Codecast (${BRIDGE_STORE_URL}). No separate browser was started.\n` +
        agentSetupLines("browser").join("\n"),
    );
  }
  return bridge;
}

/** Live page targets in the real Chrome; also prunes stale ownership. */
export async function listRealTargets(state: ProvenBridge): Promise<CdpTarget[]> {
  const claimed = claimedRealTabs();
  const targets = await listTargets(bridgeEndpoint(state));
  pruneRealTabs(new Set(targets.map((t) => t.targetId)), claimed);
  return targets;
}

export function resolveRealTarget(
  targets: CdpTarget[],
  explicit: string | undefined,
  sessionKey: string | null,
): CdpTarget {
  if (!targets.length) throw new Error("the real browser reports no drivable tabs");

  if (explicit) {
    const match =
      targets.find((t) => t.targetId === explicit.toUpperCase()) ||
      targets.find((t) => t.targetId.startsWith(explicit.toUpperCase())) ||
      targets.find((t) => t.url.includes(explicit)) ||
      targets.find((t) => t.title.toLowerCase().includes(explicit.toLowerCase()));
    if (!match) throw new Error(`no real-browser tab matching '${explicit}' — see \`cast browser tabs --real\``);
    return match;
  }

  const owned = ownedRealTab(sessionKey);
  if (owned) {
    const match = targets.find((t) => t.targetId === owned);
    if (match) return match;
  }

  // An agent session never helps itself to the human's tabs: it either owns
  // one or opens one. A human at a bare shell gets the most recent tab.
  if (sessionKey) {
    throw new Error(
      "this session has no tab of its own in the real browser.\n" +
        "  Open one with `cast browser open --real <url>`, or name one explicitly with --tab —\n" +
        "  the other tabs there are the human's, and acting on them uninvited is off limits.",
    );
  }
  return targets[targets.length - 1];
}

/**
 * A stand-in for the clone's InstanceState, so command bodies with the shared
 * (page, state, conn) signature run unchanged. Real mode has no managed
 * process behind it, which is exactly what the zeros say.
 */
export function realStateStub(state: BridgeState): InstanceState {
  return {
    pid: state.hostPid ?? 0,
    port: state.port,
    userDataDir: "",
    headless: false,
    sourceProfile: "real Chrome (extension bridge)",
    channel: "chrome",
    startedAt: state.startedAt ?? Date.now(),
    activeTargetId: null,
  };
}

/** The real-mode counterpart of cli.ts's withPage. Throws; the caller renders. */
export async function withRealPage<T>(
  opts: { tab?: string },
  fn: (page: PageSession, state: InstanceState, conn: CdpConnection) => Promise<T>,
  sessionKey: string | null,
): Promise<T> {
  const bridge = await requireRealBridge();
  const conn = await CdpConnection.fromPort(bridgeEndpoint(bridge));
  try {
    const target = resolveRealTarget(await listRealTargets(bridge), opts.tab, sessionKey);
    const page = await attachToTarget(conn, target.targetId);
    rememberRealTab(sessionKey, target.targetId);
    // Same re-arm the clone path does: console/network capture lives in the
    // page, and only tabs the agent drives ever get it.
    await armRecorder(page);
    return await fn(page, realStateStub(bridge), conn);
  } finally {
    conn.close();
  }
}
