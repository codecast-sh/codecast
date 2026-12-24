/**
 * Cloud / shared-host browser routing & per-session page memory.
 *
 * A session remembers where its page was opened — `host`, `link` (SSH or direct
 * Tailscale bridge), or `relay` (`peer_browser_exec`) — along with its tab
 * destination key (`"host"`, `"link-<port>"`, or default `undefined`).
 *
 * Rules:
 *   1. Only page-opening verbs (`open`, or `do` containing an `open` step)
 *      record or replace a session's remembered browser and tab destination.
 *      Non-page commands (`--on host sync <site>`, `--on host status`, etc.)
 *      run once on the requested target and leave the session's remembered
 *      browser untouched.
 *   2. Explicit `--on <target> open` replaces any previously remembered
 *      browser (e.g. `--on host open` then `--on laptop open` moves bare
 *      follow-ups to the laptop's tab).
 *   3. A transient link drop on a `link` session never overwrites the
 *      remembered `link` choice with `host` and never silently jumps to peer
 *      relay (different session namespace on the Mac): as soon as the link
 *      returns, bare commands resume on the laptop.
 *   4. A `host` or `link` session restores the exact `destination` key it was
 *      opened under so `setBrowserDestination` hits the same tab slot on bare
 *      follow-up verbs.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { browserHome } from "../browser/profile.js";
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

const APPROVAL_HINT_DEDUP_MS = 10 * 60 * 1000;
const PEER_SESSION_STICKY_TTL_MS = 2 * 60 * 60 * 1000;

function approvalHintedPath(): string {
  return path.join(browserHome(), "peer-approval-hinted.json");
}

export type PeerSessionSticky =
  | { mode: "relay"; laptop: string; device?: string; at: number }
  | { mode: "host"; destination?: string; at: number }
  | { mode: "link"; laptop: string; destination?: string; selector?: string; at: number };

export interface PeerSessionStickyStore {
  read(sessionKey: string): PeerSessionSticky | null;
  write(sessionKey: string, info: PeerSessionSticky): void;
  clear(sessionKey: string): void;
}

function stickyFileFor(sessionKey: string, home = browserHome()): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
  return path.join(home, "peer-sessions", `${hash}.json`);
}

export function filePeerSessionStickyStore(home = browserHome(), now = Date.now): PeerSessionStickyStore {
  return {
    read(sessionKey: string): PeerSessionSticky | null {
      try {
        const raw = JSON.parse(fs.readFileSync(stickyFileFor(sessionKey, home), "utf-8")) as {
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
    write(sessionKey: string, info: PeerSessionSticky): void {
      try {
        const file = stickyFileFor(sessionKey, home);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
      } catch { /* advisory */ }
    },
    clear(sessionKey: string): void {
      try { fs.rmSync(stickyFileFor(sessionKey, home), { force: true }); } catch { /* ignore */ }
    },
  };
}

export interface ApprovalHintTracker {
  claim(sessionKey: string, desktopDeviceId: string): boolean;
}

export function fileApprovalHintTracker(file = approvalHintedPath(), now = Date.now): ApprovalHintTracker {
  return {
    claim(sessionKey: string, desktopDeviceId: string): boolean {
      const key = `${sessionKey || "default"}:${desktopDeviceId}`;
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

const VALUE_FLAGS_BEFORE_DO = new Set(["--tab", "--session", "--deadline", "--browser", "--on", "--remote", "--timeout", "--wait"]);

/**
 * True when this invocation opens a page (`open`, or `do` containing an `open`
 * step). Only page-opening commands establish or replace a session's remembered
 * browser and tab destination; commands like `sync`, `status`, `tabs`, or
 * `click` never re-pin the session.
 */
export function isPageOpeningVerb(verb: string, argv?: readonly string[]): boolean {
  if (verb === "open") return true;
  if (verb !== "do" || !argv?.length) return false;
  let seenDo = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!seenDo) {
      if (tok === "do") { seenDo = true; continue; }
      if (VALUE_FLAGS_BEFORE_DO.has(tok)) { i++; continue; }
      continue;
    }
    if (tok === "--") continue;
    if (tok.startsWith("-")) {
      if (!tok.includes("=") && VALUE_FLAGS_BEFORE_DO.has(tok)) i++;
      continue;
    }
    const words = tokenize(tok);
    if (words[0] === "open") return true;
  }
  return false;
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
  selectHostBrowser: (note?: (l: string) => void, on?: string) => Promise<LinkVerdict | null>;
  peerEnabled: () => boolean;
  tryPeerLink: typeof tryPeerBrowserLink;
  tryPeerExec: typeof tryPeerBrowserExec;
  rawArgv: () => string[];
  selfDeviceId?: () => string;
  stickySession?: PeerSessionStickyStore;
  approvalHintTracker?: ApprovalHintTracker;
  recordDirectUnavailable?: (selector?: string) => void;
}

/**
 * Verbs that act on a page or browser profile (cookies, files, tabs, logins)
 * and are NOT in `PEER_BROWSER_SAFE_VERBS`. A session already bound to a peer
 * relay must error on these instead of silently running them against the host's
 * own Chrome — while diagnostic/management commands (`extension`, `hosts`,
 * `audit`, `target`, `chrome`, `profiles`, `shots`, `pane`, `skills`, etc.)
 * still run locally without interruption.
 */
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
    noPeerRelay?: boolean;
  },
  deps: CloudBrowserRouteDeps,
): Promise<CloudBrowserRouteOutcome> {
  const sticky = deps.stickySession ?? filePeerSessionStickyStore();
  const hintTracker = deps.approvalHintTracker ?? fileApprovalHintTracker();
  const stickyKey = opts.sessionKey || opts.conversationId || undefined;
  const noHumanChrome = (deps.hostHasNoHumanChrome ?? deps.isCloudHost ?? hostHasNoHumanChrome)();
  const isClosingVerb = opts.verb === "stop" || opts.verb === "close";
  const peerAllowed = noHumanChrome || (opts.on !== undefined && opts.on !== "host" && (deps.isCloudHost?.() ?? isCloudBrowserHost()));
  const opensPage = isPageOpeningVerb(opts.verb, opts.verb === "do" ? deps.rawArgv() : undefined);

  const priorSticky = stickyKey && !opts.noPeerRelay ? sticky.read(stickyKey) : null;

  const rememberFreshHostPage = () => {
    // Only record host sticky when a fresh session opens its page on host —
    // never from non-page commands and never as a fallback over a prior choice.
    if (stickyKey && opensPage && !priorSticky) {
      sticky.write(stickyKey, { mode: "host", at: Date.now() });
    }
  };

  // 1. Explicit `--on host`: run on host with destination "host". Only replace
  //    sticky memory when opening a page (`--on host open`); non-page commands
  //    like `--on host sync` or `--on host status` never hijack a laptop session.
  if (opts.on === "host") {
    try {
      const choice = await deps.selectHostBrowser(undefined, "host");
      if (stickyKey) {
        if (isClosingVerb && priorSticky?.mode === "host") sticky.clear(stickyKey);
        else if (opensPage) sticky.write(stickyKey, { mode: "host", destination: "host", at: Date.now() });
      }
      return { action: "continue", choice, destination: "host" };
    } catch (err) {
      return { action: "error", message: (err as Error).message };
    }
  }

  // 2. Bare command on a session whose page is on host Chrome: stay on host
  //    with the exact tab destination it opened under, and refresh its timestamp.
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "host") {
    try {
      const choice = await deps.selectHostBrowser(undefined, "host");
      if (stickyKey) {
        if (isClosingVerb) sticky.clear(stickyKey);
        else sticky.write(stickyKey, {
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

  // 3. Bare command on a session whose page is on an SSH or direct Tailscale
  //    laptop link: keep using the link (renewing direct Tailscale if needed).
  //    On a brief drop, never overwrite sticky with `host` and never silently
  //    jump to peer relay (different session namespace on the Mac).
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "link") {
    const pickLink = async (): Promise<LinkVerdict | null> => {
      if (priorSticky.selector && priorSticky.selector !== "laptop") {
        try {
          const picked = await deps.selectHostBrowser(undefined, priorSticky.selector);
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
      if (stickyKey) {
        if (isClosingVerb) sticky.clear(stickyKey);
        else sticky.write(stickyKey, {
          mode: "link",
          laptop: choice.laptop,
          ...(priorSticky.destination ? { destination: priorSticky.destination } : {}),
          ...(priorSticky.selector ? { selector: priorSticky.selector } : {}),
          at: Date.now(),
        });
      }
      return { action: "continue", choice, destination: priorSticky.destination };
    }
    return { action: "continue", choice, destination: undefined };
  }

  // 4. Bare command on a session whose page is on peer relay: keep it on relay
  //    (never silently jump to a direct link or host), while permitting local
  //    non-page diagnostic commands (`extension`, `hosts`, `audit`, `target`, …).
  if (peerAllowed && opts.on === undefined && priorSticky?.mode === "relay") {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      if (PAGE_OR_PROFILE_UNSAFE_VERBS.has(opts.verb)) {
        return {
          action: "error",
          message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and '${opts.verb}' cannot run over peer relay — run it on ${priorSticky.laptop} directly, or pass --on host open <url> to switch to this host's own Chrome`,
        };
      }
      return { action: "continue", choice: null, destination: undefined };
    }
    if (!deps.peerEnabled()) {
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is unavailable now — pass --on host open <url> to switch to this host's own Chrome`,
      };
    }
    const argv = deps.rawArgv();
    const valid = validatePeerBrowserArgv(argv);
    if (!valid.ok) {
      return {
        action: "error",
        message: `this session is driving ${priorSticky.laptop}'s Chrome via peer relay, and ${valid.reason} — pass --on host open <url> to switch to this host's own Chrome`,
      };
    }
    const execAttempt = await deps.tryPeerExec({
      argv,
      selector: priorSticky.device || priorSticky.laptop,
      conversationId: opts.conversationId,
      sessionKey: opts.sessionKey,
    });
    if (execAttempt.mode === "executed") {
      if (stickyKey) {
        if (isClosingVerb && execAttempt.code === 0) sticky.clear(stickyKey);
        else sticky.write(stickyKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
      }
      return { action: "relayed", code: execAttempt.code, stdout: execAttempt.stdout, stderr: execAttempt.stderr, laptop: execAttempt.laptop };
    }
    if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
    if (execAttempt.needsApproval) {
      const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
      return {
        action: "error",
        message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is no longer opted in (${hint}) — pass --on host open <url> to switch to this host's own Chrome`,
      };
    }
    return {
      action: "error",
      message: `this session was driving ${priorSticky.laptop}'s Chrome via peer relay, which is now unavailable (${execAttempt.reason}) — reconnect ${priorSticky.laptop}, or pass --on host open <url> to switch to this host's own Chrome`,
    };
  }

  // 5. Fresh session (no prior page) or explicit `--on <laptop|device>`:
  let choice: LinkVerdict | null = null;
  let selectErr: Error | null = null;
  try {
    choice = await deps.selectHostBrowser(undefined, opts.on);
  } catch (err) {
    selectErr = err as Error;
  }

  if (choice?.mode === "laptop") {
    const dest = explicitDestination(opts.on, choice);
    if (stickyKey) {
      if (isClosingVerb && priorSticky?.mode === "link") sticky.clear(stickyKey);
      else if (opensPage) {
        sticky.write(stickyKey, {
          mode: "link",
          laptop: choice.laptop,
          ...(dest ? { destination: dest } : {}),
          ...(opts.on !== undefined ? { selector: opts.on } : {}),
          at: Date.now(),
        });
      }
    }
    return { action: "continue", choice, destination: dest };
  }

  if (peerAllowed && opts.on !== "host" && !opts.noPeerRelay) {
    const canRelayVerb = PEER_BROWSER_SAFE_VERBS.has(opts.verb);
    if (!canRelayVerb) {
      // Non-relayable verb on a fresh session: fall through without pinning.
    } else if (!deps.peerEnabled()) {
      rememberFreshHostPage();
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
          if (stickyKey && opensPage) {
            sticky.write(stickyKey, {
              mode: "link",
              laptop: directChoice.laptop,
              ...(dest ? { destination: dest } : {}),
              ...(opts.on !== undefined ? { selector: opts.on } : {}),
              at: Date.now(),
            });
          }
          return { action: "continue", choice: directChoice, destination: dest };
        }
        choice = directChoice;
        (deps.recordDirectUnavailable ?? markDirectPeerUnavailable)(opts.on);
        shouldTryRelay = true;
      }
      if (linkAttempt.mode === "none" && linkAttempt.needsApproval) {
        const hint = sharedHostPeerApprovalHint(linkAttempt.needsApproval.label, deps.selfDeviceId?.());
        if (opts.on !== undefined) return { action: "error", message: hint };
        rememberFreshHostPage();
        const showNotice = hintTracker.claim(stickyKey ?? "default", linkAttempt.needsApproval.device_id);
        return showNotice
          ? { action: "continue", choice, destination: undefined, notice: `browser: ${hint}; using this host's own Chrome` }
          : { action: "continue", choice, destination: undefined };
      }
      if (shouldTryRelay) {
        const argv = deps.rawArgv();
        const valid = validatePeerBrowserArgv(argv);
        if (!valid.ok) {
          if (opts.on !== undefined) return { action: "error", message: valid.reason };
          rememberFreshHostPage();
          return { action: "continue", choice, destination: undefined, notice: `browser: ${valid.reason}; using this host's own Chrome` };
        }
        const execAttempt = await deps.tryPeerExec({
          argv,
          selector: opts.on,
          conversationId: opts.conversationId,
          sessionKey: opts.sessionKey,
        });
        if (execAttempt.mode === "executed") {
          if (stickyKey) {
            if (isClosingVerb && execAttempt.code === 0 && (!priorSticky || priorSticky.mode === "relay")) sticky.clear(stickyKey);
            else if (opensPage) sticky.write(stickyKey, { mode: "relay", laptop: execAttempt.laptop, device: execAttempt.device, at: Date.now() });
          }
          return { action: "relayed", code: execAttempt.code, stdout: execAttempt.stdout, stderr: execAttempt.stderr, laptop: execAttempt.laptop };
        }
        if (execAttempt.mode === "queued_failed") return { action: "error", message: execAttempt.reason };
        if (execAttempt.needsApproval) {
          const hint = sharedHostPeerApprovalHint(execAttempt.needsApproval.label, deps.selfDeviceId?.());
          if (opts.on !== undefined) return { action: "error", message: hint };
          rememberFreshHostPage();
          const showNotice = hintTracker.claim(stickyKey ?? "default", execAttempt.needsApproval.device_id);
          return showNotice
            ? { action: "continue", choice, destination: undefined, notice: `browser: ${hint}; using this host's own Chrome` }
            : { action: "continue", choice, destination: undefined };
        }
        if (opts.on !== undefined) return { action: "error", message: execAttempt.reason };
        rememberFreshHostPage();
      } else if (opts.on !== undefined) {
        return { action: "error", message: linkAttempt.mode === "none" ? linkAttempt.reason : selectErr?.message ?? "no linked laptop available" };
      } else {
        rememberFreshHostPage();
      }
    }
  }

  if (selectErr) return { action: "error", message: selectErr.message };
  return { action: "continue", choice, destination: explicitDestination(opts.on, choice) };
}

/** Pre-action driver called from `packages/cli/src/browser/cli.ts`. */
export async function runCloudBrowserPreAction(opts: {
  verb: string;
  on: string | undefined;
  sessionKey: string | undefined;
  selectHostBrowser: (note?: (l: string) => void, on?: string) => Promise<LinkVerdict | null>;
  die: (msg: string) => never;
}): Promise<{ choice: LinkVerdict | null; destination: string | undefined }> {
  const route = await resolveCloudBrowserRoute(
    {
      verb: opts.verb,
      on: opts.on,
      conversationId: process.env.CODECAST_CONVERSATION_ID || undefined,
      sessionKey: opts.sessionKey,
      noPeerRelay: process.env.CAST_BROWSER_NO_PEER_RELAY === "1",
    },
    {
      hostHasNoHumanChrome,
      isCloudHost: isCloudBrowserHost,
      selectHostBrowser: opts.selectHostBrowser,
      peerEnabled: peerBrowserEnabled,
      tryPeerLink: tryPeerBrowserLink,
      tryPeerExec: tryPeerBrowserExec,
      rawArgv: rawBrowserArgv,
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
  return { choice: route.choice, destination: route.destination };
}
