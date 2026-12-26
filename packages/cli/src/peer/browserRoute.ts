/**
 * Cloud / shared-host browser routing & per-tab-slot page memory.
 *
 * Each tab slot (`<session>` or `<session>::tab:<name>`, matching `--tab`,
 * `--session`, and `CAST_BROWSER_TAB`) remembers where its page was opened —
 * `host`, `link` (SSH or direct Tailscale bridge), or `relay`
 * (`peer_browser_exec`) — along with whether an explicit `--on` tab destination
 * (`"host"` or `"link-<port>"`) was used.
 *
 * Rules:
 *   1. Only page-opening commands (`open`, `tab new`, `do` containing an `open`
 *      or `tab new` step, or runtime `recordActiveBrowserPageOpened()` once
 *      `cliEngine.ts` or `cli.ts` finishes opening a page) record or replace
 *      a tab slot's remembered browser. Non-page commands (`--on host sync`,
 *      `--on host status`, `do -` running `"status"`) leave memory untouched.
 *   2. Explicit `--on <target> open` (or `--on <target> tab new` / `--on <target>
 *      do -` that opens a page) replaces what was remembered for THAT tab slot.
 *   3. A transient link drop on a `link` slot never overwrites sticky memory
 *      with `host` and never silently jumps to peer relay (different session
 *      namespace on the Mac): as soon as the link returns, bare commands resume
 *      on the laptop.
 *   4. `browserDestination()` and `setBrowserDestination()` stay in agreement:
 *      a bare `open` on host leaves `browserDestination()` and tab destination
 *      `undefined` (plain `<session>` slot, quiet auto-shots), while `--on host
 *      open` sets both to `"host"` (`<session>__h_`).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { browserHome } from "../browser/profile.js";
import { BROWSER_TAB_ENV } from "../browser/engine.js";
import { hostHasNoHumanChrome } from "../browser/bridge/real.js";
import { isCloudBrowserHost } from "../browser/hostScreen.js";
import { fmt } from "../colors.js";
import type { LinkVerdict } from "../browser/bridge/laptopLink.js";
import { PEER_BROWSER_SAFE_VERBS, validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { tokenize } from "@codecast/shared/contracts/stepTokenize";
import {
  markDirectPeerUnavailable,
  peerBrowserEnabled,
  rawBrowserArgv,
  sharedHostPeerApprovalHint,
  tryPeerBrowserExec,
  tryPeerBrowserLink,
  writeStreamAll,
} from "./browserClient.js";
import { relayedStepShotReason, takeShotOutput } from "./relayedShot.js";

const APPROVAL_HINT_DEDUP_MS = 10 * 60 * 1000;
const PEER_SESSION_STICKY_TTL_MS = 2 * 60 * 60 * 1000;

function approvalHintedPath(): string {
  return path.join(browserHome(), "peer-approval-hinted.json");
}

export type PeerSessionSticky =
  | { mode: "relay"; laptop: string; device?: string; at: number }
  | { mode: "host"; destination?: string; at: number }
  | { mode: "link"; laptop: string; destination?: string; selector?: string; at: number };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PeerSessionStickyInput = DistributiveOmit<PeerSessionSticky, "at">;

export interface PeerSessionStickyStore {
  read(slotKey: string): PeerSessionSticky | null;
  write(slotKey: string, info: PeerSessionSticky): void;
  clear(slotKey: string): void;
}

function stickyFileFor(slotKey: string, home = browserHome()): string {
  const hash = crypto.createHash("sha256").update(slotKey).digest("hex").slice(0, 16);
  return path.join(home, "peer-sessions", `${hash}.json`);
}

export function filePeerSessionStickyStore(home = browserHome(), now = Date.now): PeerSessionStickyStore {
  return {
    read(slotKey: string): PeerSessionSticky | null {
      try {
        const raw = JSON.parse(fs.readFileSync(stickyFileFor(slotKey, home), "utf-8")) as {
          mode?: string;
          laptop?: string;
          device?: string;
          destination?: string;
          selector?: string;
          at?: number;
        };
        if (typeof raw.at !== "number" || now() - raw.at > PEER_SESSION_STICKY_TTL_MS) return null;
        if (raw.mode === "host") {
          return {
            mode: "host",
            ...(typeof raw.destination === "string" ? { destination: raw.destination } : {}),
            at: raw.at,
          };
        }
        if (raw.mode === "link" && typeof raw.laptop === "string") {
          return {
            mode: "link",
            laptop: raw.laptop,
            ...(typeof raw.destination === "string" ? { destination: raw.destination } : {}),
            ...(typeof raw.selector === "string" ? { selector: raw.selector } : {}),
            at: raw.at,
          };
        }
        if (typeof raw.laptop === "string") {
          return {
            mode: "relay",
            laptop: raw.laptop,
            ...(typeof raw.device === "string" ? { device: raw.device } : {}),
            at: raw.at,
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    write(slotKey: string, info: PeerSessionSticky): void {
      try {
        const file = stickyFileFor(slotKey, home);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
      } catch { /* advisory */ }
    },
    clear(slotKey: string): void {
      try { fs.rmSync(stickyFileFor(slotKey, home), { force: true }); } catch { /* ignore */ }
    },
  };
}

export interface ApprovalHintTracker {
  claim(slotKey: string, desktopDeviceId: string): boolean;
}

export function fileApprovalHintTracker(file = approvalHintedPath(), now = Date.now): ApprovalHintTracker {
  return {
    claim(slotKey: string, desktopDeviceId: string): boolean {
      const key = `${slotKey || "default"}:${desktopDeviceId}`;
      let entries: Record<string, number> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (parsed && typeof parsed === "object") entries = parsed as Record<string, number>;
      } catch { /* fresh */ }
      const ts = now();
      if (typeof entries[key] === "number" && ts - entries[key]! < APPROVAL_HINT_DEDUP_MS) {
        return false;
      }
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === "number" && ts - v < APPROVAL_HINT_DEDUP_MS) next[k] = v;
      }
      next[key] = ts;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
      } catch { /* advisory */ }
      return true;
    },
  };
}

/**
 * Extract the named tab (`--tab`, `--session`, or `CAST_BROWSER_TAB`) from raw
 * CLI args before the engine's later `preAction` hook runs.
 */
export function extractTabName(argv?: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  let tab: string | undefined;
  let session: string | undefined;
  if (argv) {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--") break;
      if (a === "--tab" && i + 1 < argv.length) { tab = argv[++i]; continue; }
      if (a.startsWith("--tab=")) { tab = a.slice("--tab=".length); continue; }
      if (a === "--session" && i + 1 < argv.length) { session = argv[++i]; continue; }
      if (a.startsWith("--session=")) { session = a.slice("--session=".length); continue; }
    }
  }
  return tab ?? session ?? env[BROWSER_TAB_ENV] ?? undefined;
}

/**
 * Per-tab-slot sticky key: keeps a worker's `--tab w` completely isolated from
 * its parent session's default tab (and from other named tabs).
 */
export function stickySlotKey(sessionKey: string | undefined, tabName?: string): string | undefined {
  if (!sessionKey) return undefined;
  const clean = (tabName ?? "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean ? `${sessionKey}::tab:${clean}` : sessionKey;
}

const VALUE_FLAGS_ON_COMMAND = new Set(["--tab", "--session", "--deadline", "--browser", "--on", "--remote", "--timeout", "--wait"]);

/**
 * True when this invocation's arguments visibly open a page (`open`, `tab new`,
 * or `do` containing an `open` / `tab new` step). For stdin flows (`do -`), the
 * steps are unknown in `preAction`, so `recordActiveBrowserPageOpened()` records
 * the slot once `cliEngine.ts` or `cli.ts` actually finishes opening a page.
 */
export function isPageOpeningVerb(verb: string, argv?: readonly string[]): boolean {
  if (verb === "open") return true;
  if (verb === "tab" && argv?.length) {
    let seenTab = false;
    for (let i = 0; i < argv.length; i++) {
      const tok = argv[i]!;
      if (!seenTab) {
        if (tok === "tab") { seenTab = true; continue; }
        if (!tok.includes("=") && VALUE_FLAGS_ON_COMMAND.has(tok)) i++;
        continue;
      }
      if (tok === "--") continue;
      if (tok.startsWith("-")) {
        if (!tok.includes("=") && VALUE_FLAGS_ON_COMMAND.has(tok)) i++;
        continue;
      }
      return tok === "new";
    }
    return false;
  }
  if (verb !== "do" || !argv?.length) return false;
  let seenDo = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!seenDo) {
      if (tok === "do") { seenDo = true; continue; }
      if (!tok.includes("=") && VALUE_FLAGS_ON_COMMAND.has(tok)) i++;
      continue;
    }
    if (tok === "--") continue;
    if (tok === "-") continue;
    if (tok.startsWith("-")) {
      if (!tok.includes("=") && VALUE_FLAGS_ON_COMMAND.has(tok)) i++;
      continue;
    }
    const words = tokenize(tok);
    if (words[0] === "open" || (words[0] === "tab" && words[1] === "new")) return true;
  }
  return false;
}

export const PAGE_OPENED_MARKER_ENV = "CAST_BROWSER_PAGE_OPENED_FILE";

/**
 * Per-invocation hook armed by `runCloudBrowserPreAction` and called by
 * `cliEngine.ts` (`runFlow`/`runVerb`) once a page/tab actually opens (after
 * navigation/step success). Also stamps `CAST_BROWSER_PAGE_OPENED_FILE` when
 * running as a relayed child on a desktop so `peer_browser_exec` reports
 * `page_opened: true` even if a later `do` step fails.
 */
let activePageOpenedRecorder: (() => void) | null = null;

export function recordActiveBrowserPageOpened(): void {
  activePageOpenedRecorder?.();
  const marker = process.env[PAGE_OPENED_MARKER_ENV];
  if (marker) {
    try { fs.writeFileSync(marker, "1", { mode: 0o600 }); } catch { /* advisory */ }
  }
}

export function clearActiveBrowserRouteRecord(): void {
  activePageOpenedRecorder = null;
}

export type CloudBrowserRouteOutcome =
  | { action: "continue"; choice: LinkVerdict | null; destination?: string; notice?: string }
  | { action: "relayed"; code: number; stdout: string; stderr: string; laptop: string }
  | { action: "error"; message: string };

export interface CloudBrowserRouteDeps {
  /** True on a cloud/shared host whose own Chrome is NOT a human-paired Chrome (`hostHasNoHumanChrome()`). */
  hostHasNoHumanChrome?: () => boolean;
  /** @deprecated Back-compat alias used when `hostHasNoHumanChrome` is omitted. */
  isCloudHost?: () => boolean;
  selectHostBrowser: (note?: (l: string) => void, on?: string, opts?: { explicitDestination?: boolean }) => Promise<LinkVerdict | null>;
  peerEnabled: () => boolean;
  tryPeerLink: typeof tryPeerBrowserLink;
  tryPeerExec: typeof tryPeerBrowserExec;
  rawArgv: () => string[];
  selfDeviceId?: () => string;
  stickySession?: PeerSessionStickyStore;
  approvalHintTracker?: ApprovalHintTracker;
  recordDirectUnavailable?: (selector?: string) => void;
  /** Arms a callback invoked once a deferred command (e.g. `do -` from stdin) actually opens a page. */
  onArmPageOpened?: (record: (() => void) | null) => void;
}

const PAGE_OR_PROFILE_UNSAFE_VERBS = new Set([
  "upload", "download", "cookies", "storage", "drag", "trace", "record", "raw",
  "grant", "login", "sync", "start", "subscribe",
]);

function explicitDestination(on: string | undefined, choice: LinkVerdict | null): string | undefined {
  if (on === undefined) return undefined;
  return choice?.mode === "laptop" ? `link-${choice.bridge.port}` : "host";
}

export async function resolveCloudBrowserRoute(
  opts: {
    verb: string;
    on: string | undefined;
    conversationId?: string;
    sessionKey?: string;
    tabName?: string;
    env?: NodeJS.ProcessEnv;
    noPeerRelay?: boolean;
    /** When true (CLI preAction), defer local sticky writes until the verb actually opens a page (`recordActiveBrowserPageOpened`). */
    deferLocalRecord?: boolean;
  },
  deps: CloudBrowserRouteDeps,
): Promise<CloudBrowserRouteOutcome> {
  const sticky = deps.stickySession ?? filePeerSessionStickyStore();
  const hintTracker = deps.approvalHintTracker ?? fileApprovalHintTracker();
  const rawArgvForRoute = deps.rawArgv();
  const baseKey = opts.sessionKey || opts.conversationId || undefined;
  const tabName = opts.tabName ?? extractTabName(rawArgvForRoute, opts.env);
  const cleanTabName = (tabName ?? "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const slotKey = stickySlotKey(baseKey, tabName);
  // If the tab name came from CAST_BROWSER_TAB (or opts.tabName) rather than
  // argv flags, inject `--tab <name>` into the relayed argv so the Mac isolates
  // the worker's tab instead of overwriting the parent session's tab.
  const { argv: relayedArgv, out: shotOut } = takeShotOutput(cleanTabName && !extractTabName(rawArgvForRoute, {})
    ? ["--tab", cleanTabName, ...rawArgvForRoute]
    : rawArgvForRoute);
  const checkRelayed = () => {
    const valid = validatePeerBrowserArgv(relayedArgv);
    return valid.ok ? valid : { ok: false as const, reason: relayedStepShotReason(relayedArgv) ?? valid.reason };
  };
  const noHumanChrome = (deps.hostHasNoHumanChrome ?? deps.isCloudHost ?? hostHasNoHumanChrome)();
  const isClosingVerb = opts.verb === "stop" || opts.verb === "close";
  const peerAllowed = noHumanChrome || (opts.on !== undefined && opts.on !== "host" && (deps.isCloudHost?.() ?? isCloudBrowserHost()));
  const opensPage = isPageOpeningVerb(opts.verb, rawArgvForRoute);
  const recordUpfront = opensPage && !opts.deferLocalRecord;

  const priorSticky = slotKey && !opts.noPeerRelay ? sticky.read(slotKey) : null;
  deps.onArmPageOpened?.(null);

  const makeRecorder = (entry: PeerSessionStickyInput, allowOverwrite: boolean): (() => void) | undefined => {
    if (!slotKey) return undefined;
    if (!allowOverwrite && priorSticky) return undefined;
    return () => { sticky.write(slotKey, { ...entry, at: Date.now() } as PeerSessionSticky); };
  };

  // 1. Explicit `--on host`: run on host with destination "host". Only write
  //    sticky memory when a page is opened (immediately for standalone calls,
  //    or via `onArmPageOpened` once the command succeeds in the CLI).
  if (opts.on === "host") {
    try {
      const choice = await deps.selectHostBrowser(undefined, "host");
      const recordPageOpened = makeRecorder({ mode: "host", destination: "host" }, true);
      deps.onArmPageOpened?.(recordPageOpened ?? null);
      if (slotKey) {
        if (isClosingVerb && priorSticky?.mode === "host") sticky.clear(slotKey);
        else if (recordUpfront) recordPageOpened?.();
      }
      return { action: "continue", choice, destination: "host" };
    } catch (err) {
      return { action: "error", message: (err as Error).message };
    }
  }

  // 2. Bare command on a slot whose page is on host Chrome: force host Chrome
  //    while keeping `browserDestination()` and tab destination in agreement
  //    (bare-opened host keeps both undefined; `--on host`-opened keeps "host").
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "host") {
    try {
      const choice = await deps.selectHostBrowser(
        undefined,
        "host",
        priorSticky.destination === "host" ? undefined : { explicitDestination: false },
      );
      if (slotKey) {
        if (isClosingVerb) sticky.clear(slotKey);
        else sticky.write(slotKey, {
          mode: "host",
          ...(priorSticky.destination ? { destination: priorSticky.destination } : {}),
          at: Date.now(),
        });
      }
      return { action: "continue", choice, destination: priorSticky.destination };
    } catch (err) {
      return { action: "error", message: (err as Error).message };
    }
  }

  // 3. Bare command on a slot whose page is on an SSH or direct Tailscale link:
  //    keep using the link (renewing direct Tailscale if needed). On a brief
  //    drop, never overwrite sticky with `host` and never jump to peer relay.
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "link") {
    const pickLink = async (): Promise<LinkVerdict | null> => {
      if (priorSticky.destination) {
        try {
          const picked = await deps.selectHostBrowser(undefined, priorSticky.selector ?? "laptop");
          if (picked?.mode === "laptop") return picked;
        } catch { /* link dropped; fall through to default check */ }
      }
      return deps.selectHostBrowser(undefined, undefined);
    };
    let choice: LinkVerdict | null = null;
    try {
      choice = await pickLink();
    } catch { choice = null; }
    if (choice?.mode !== "laptop" && deps.peerEnabled() && PEER_BROWSER_SAFE_VERBS.has(opts.verb)) {
      const linkAttempt = await deps.tryPeerLink({ selector: priorSticky.selector, conversationId: opts.conversationId });
      if (linkAttempt.mode === "direct") {
        try { choice = await pickLink(); } catch { /* keep prior choice */ }
      }
    }
    if (choice?.mode === "laptop") {
      if (slotKey) {
        if (isClosingVerb) sticky.clear(slotKey);
        else sticky.write(slotKey, {
          mode: "link",
          laptop: choice.laptop,
          ...(priorSticky.destination ? { destination: priorSticky.destination } : {}),
          ...(priorSticky.selector ? { selector: priorSticky.selector } : {}),
          at: Date.now(),
        });
      }
      return { action: "continue", choice, destination: priorSticky.destination };
    }
    // Link is down: keep `link` memory for non-page verbs (so a transient drop
    // resumes on the laptop), but if the user opens a NEW page in host Chrome
    // while the link is down, record `{ mode: "host" }` so follow-up commands
    // stay on the new host page instead of jumping back to the old laptop page.
    const recordHostPage = makeRecorder({ mode: "host" }, true);
    deps.onArmPageOpened?.(recordHostPage ?? null);
    if (recordUpfront) recordHostPage?.();
    return { action: "continue", choice, destination: undefined };
  }

  // 4. Bare command on a slot whose page is on peer relay: keep it on relay
  //    (never jump to a direct link or host), while permitting local non-page
  //    diagnostic commands (`extension`, `hosts`, `audit`, `target`, …).
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "relay") {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      if (PAGE_OR_PROFILE_UNSAFE_VERBS.has(opts.verb)) {
        return {
          action: "error",
          message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and '${opts.verb}' cannot run over peer relay — run it on ${priorSticky.laptop} directly. ${HOST_BROWSER_NEEDS_YES}`,
        };
      }
      return { action: "continue", choice: null, destination: undefined };
    }
    if (!deps.peerEnabled()) {
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is unavailable now. ${HOST_BROWSER_NEEDS_YES}`,
      };
    }
    const valid = checkRelayed();
    if (!valid.ok) {
      return {
        action: "error",
        message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and ${valid.reason}. ${HOST_BROWSER_NEEDS_YES}`,
      };
    }
    const execAttempt = await deps.tryPeerExec({
      argv: relayedArgv,
      selector: priorSticky.device || priorSticky.laptop,
      conversationId: opts.conversationId,
      sessionKey: opts.sessionKey,
      ...(shotOut ? { shotOut } : {}),
    });
    if (execAttempt.mode === "executed") {
      if (slotKey) {
        if (isClosingVerb && execAttempt.code === 0) sticky.clear(slotKey);
        else sticky.write(slotKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
      }
      return relayedOutcome(relayedArgv, execAttempt);
    }
    if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
    if (execAttempt.needsApproval) {
      const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is no longer opted in (${hint}). ${HOST_BROWSER_NEEDS_YES}`,
      };
    }
    return {
      action: "error",
      message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is now unavailable (${execAttempt.reason}) — reconnect ${priorSticky.laptop}. ${HOST_BROWSER_NEEDS_YES}`,
    };
  }

  // 5. Fresh slot (no prior page) or explicit `--on <laptop|device>`:
  let choice: LinkVerdict | null = null;
  let selectErr: Error | null = null;
  try {
    choice = await deps.selectHostBrowser(undefined, opts.on);
  } catch (err) {
    selectErr = err as Error;
  }

  if (choice?.mode === "laptop") {
    const dest = explicitDestination(opts.on, choice);
    const recordPageOpened = makeRecorder(
      {
        mode: "link",
        laptop: choice.laptop,
        ...(dest ? { destination: dest } : {}),
        ...(opts.on !== undefined ? { selector: opts.on } : {}),
      },
      opts.on !== undefined,
    );
    deps.onArmPageOpened?.(recordPageOpened ?? null);
    if (slotKey) {
      if (isClosingVerb && priorSticky?.mode === "link") sticky.clear(slotKey);
      else if (recordUpfront) recordPageOpened?.();
    }
    return { action: "continue", choice, destination: dest };
  }

  const hostFallbackOutcome = (notice?: string): CloudBrowserRouteOutcome => {
    const recordPageOpened = makeRecorder({ mode: "host" }, false);
    deps.onArmPageOpened?.(recordPageOpened ?? null);
    if (recordUpfront) recordPageOpened?.();
    return {
      action: "continue",
      choice,
      destination: undefined,
      ...(notice ? { notice } : {}),
    };
  };

  if (peerAllowed && opts.on !== "host" && !opts.noPeerRelay) {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      // Non-relayable verb on a fresh slot: fall through without pinning upfront.
    } else if (!deps.peerEnabled()) {
      return hostFallbackOutcome();
    } else {
      const linkAttempt = await deps.tryPeerLink({ selector: opts.on, conversationId: opts.conversationId });
      let shouldTryRelay = linkAttempt.mode === "relay";
      if (linkAttempt.mode === "direct") {
        let directChoice: LinkVerdict | null = null;
        try {
          directChoice = await deps.selectHostBrowser(undefined, opts.on);
          selectErr = null;
        } catch (err) {
          selectErr = err as Error;
        }
        if (directChoice?.mode === "laptop") {
          const dest = explicitDestination(opts.on, directChoice);
          const recordPageOpened = makeRecorder(
            {
              mode: "link",
              laptop: directChoice.laptop,
              ...(dest ? { destination: dest } : {}),
              ...(opts.on !== undefined ? { selector: opts.on } : {}),
            },
            opts.on !== undefined,
          );
          deps.onArmPageOpened?.(recordPageOpened ?? null);
          if (recordUpfront) recordPageOpened?.();
          return { action: "continue", choice: directChoice, destination: dest };
        }
        choice = directChoice;
        (deps.recordDirectUnavailable ?? markDirectPeerUnavailable)(opts.on);
        shouldTryRelay = true;
      }
      if (linkAttempt.mode === "none" && linkAttempt.needsApproval) {
        const hint = sharedHostPeerApprovalHint(linkAttempt.needsApproval.label, deps.selfDeviceId?.());
        if (opts.on !== undefined) return { action: "error", message: hint };
        const showNotice = hintTracker.claim(slotKey ?? "default", linkAttempt.needsApproval.device_id);
        return hostFallbackOutcome(showNotice ? `browser: ${hint}; using this host's own Chrome` : undefined);
      }
      if (shouldTryRelay) {
        const valid = checkRelayed();
        if (!valid.ok) {
          if (opts.on !== undefined) return { action: "error", message: valid.reason };
          return hostFallbackOutcome(`browser: ${valid.reason}; using this host's own Chrome`);
        }
        const execAttempt = await deps.tryPeerExec({
          argv: relayedArgv,
          selector: opts.on,
          conversationId: opts.conversationId,
          sessionKey: opts.sessionKey,
          ...(shotOut ? { shotOut } : {}),
        });
        if (execAttempt.mode === "executed") {
          const opened = execAttempt.pageOpened ?? (opensPage && execAttempt.code === 0);
          if (slotKey) {
            if (isClosingVerb && execAttempt.code === 0 && (!priorSticky || priorSticky.mode === "relay")) sticky.clear(slotKey);
            else if (opened) sticky.write(slotKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
          }
          return relayedOutcome(relayedArgv, execAttempt);
        }
        if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
        if (execAttempt.needsApproval) {
          const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
          if (opts.on !== undefined) return { action: "error", message: hint };
          const showNotice = hintTracker.claim(slotKey ?? "default", execAttempt.needsApproval.device_id);
          return hostFallbackOutcome(showNotice ? `browser: ${hint}; using this host's own Chrome` : undefined);
        }
        if (opts.on !== undefined) return { action: "error", message: execAttempt.reason };
        return hostFallbackOutcome();
      } else if (opts.on !== undefined) {
        return { action: "error", message: linkAttempt.mode === "none" ? linkAttempt.reason : selectErr?.message ?? "no linked laptop available" };
      } else {
        return hostFallbackOutcome();
      }
    }
  }

  if (selectErr) return { action: "error", message: selectErr.message };
  deps.onArmPageOpened?.(peerAllowed ? (makeRecorder({ mode: "host" }, false) ?? null) : null);
  return {
    action: "continue",
    choice,
    destination: explicitDestination(opts.on, choice),
  };
}

/** Said wherever an agent on a host might reach for that host's browser: cast never offers it as the way round a page that will not load. */
export const HOST_BROWSER_NEEDS_YES = "This host's own browser (--on host) is a separate one: use it only once your person has said yes to that.";

/**
 * A page this host serves on its own loopback, opened in a desktop's Chrome
 * from here: there 127.0.0.1 is the desktop, so Chrome reports a refused
 * connection and nothing says why. Null when that is not what failed.
 */
export function relayedLoopbackNote(argv: readonly string[], output: string, laptop: string): string | null {
  if (!output.includes("ERR_CONNECTION_REFUSED")) return null;
  const local = argv.join(" ").match(/(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d+[^\s"']*/i)?.[0];
  if (!local) return null;
  return `this page ran in ${laptop}'s Chrome, where ${new URL(/^http/i.test(local) ? local : `http://${local}`).hostname} is ${laptop} and not this host, so it cannot load there. ${HOST_BROWSER_NEEDS_YES} Without it, check the page another way: run the tests that cover it, or read what it answers with curl (cast dev --fixture serves a test copy with no account, where the project has one).`;
}

/** The desktop whose Chrome this command drives over the direct link, set by the pre-action. */
let linkedDesktop: string | null = null;

/** The same note for a page the direct link opened: that Chrome is on the desktop too. */
export function linkedLoopbackNote(argv: readonly string[], output: string): string | null {
  return linkedDesktop ? relayedLoopbackNote(argv, output, linkedDesktop) : null;
}

/** What the desktop answered, with the note above when it explains the failure. */
function relayedOutcome(argv: readonly string[], ran: { code: number; stdout: string; stderr: string; laptop: string }): CloudBrowserRouteOutcome {
  const note = ran.code === 0 ? null : relayedLoopbackNote(argv, `${ran.stdout}\n${ran.stderr}`, ran.laptop);
  return { action: "relayed", code: ran.code, stdout: ran.stdout, stderr: note ? `${ran.stderr}  ${note}\n` : ran.stderr, laptop: ran.laptop };
}

/** Pre-action driver called from `packages/cli/src/browser/cli.ts`. */
export async function runCloudBrowserPreAction(opts: {
  verb: string;
  on: string | undefined;
  sessionKey: string | undefined;
  tabName?: string;
  selectHostBrowser: (note?: (l: string) => void, on?: string, opts?: { explicitDestination?: boolean }) => Promise<LinkVerdict | null>;
  die: (msg: string) => never;
}): Promise<{ choice: LinkVerdict | null; destination: string | undefined }> {
  activePageOpenedRecorder = null;
  const route = await resolveCloudBrowserRoute(
    {
      verb: opts.verb,
      on: opts.on,
      conversationId: process.env.CODECAST_CONVERSATION_ID || undefined,
      sessionKey: opts.sessionKey,
      tabName: opts.tabName,
      noPeerRelay: process.env.CAST_BROWSER_NO_PEER_RELAY === "1",
      deferLocalRecord: true,
    },
    {
      hostHasNoHumanChrome,
      isCloudHost: isCloudBrowserHost,
      selectHostBrowser: opts.selectHostBrowser,
      peerEnabled: peerBrowserEnabled,
      tryPeerLink: tryPeerBrowserLink,
      tryPeerExec: tryPeerBrowserExec,
      rawArgv: rawBrowserArgv,
      onArmPageOpened: (fn) => { activePageOpenedRecorder = fn; },
    },
  );
  if (route.action === "error") return opts.die(route.message);
  if (route.action === "relayed") {
    await writeStreamAll(process.stderr, `${fmt.muted(`browser: using ${route.laptop}'s Chrome (via peer relay)`)}\n`);
    if (route.stdout) await writeStreamAll(process.stdout, route.stdout);
    if (route.stderr) await writeStreamAll(process.stderr, route.stderr);
    process.exit(route.code);
  }
  if (route.notice) console.error(fmt.muted(route.notice));
  linkedDesktop = route.choice?.mode === "laptop" ? route.choice.laptop : null;
  return { choice: route.choice, destination: route.destination };
}
