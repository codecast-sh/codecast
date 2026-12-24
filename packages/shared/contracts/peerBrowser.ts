/**
 * Pure contract for cross-device peer browser routing:
 *
 * A cloud or shared Linux machine (e.g. a team box where members join from the
 * app with no SSH or `hosts.json`) can drive the same person's online desktop
 * Chrome on their Mac/laptop in two ways:
 *
 *   1. Direct Tailscale link (`peer_browser_link`): requester sends only
 *      `token_hash = sha256(token)` + its tailnet address; the desktop verifies
 *      same Tailscale user and opens a tailnet-bound proxy to its bridge host.
 *   2. Relay exec (`peer_browser_exec`): when the two machines do not share a
 *      Tailscale user (typical for shared team boxes), the desktop runs a
 *      strictly validated page-driving `cast browser` verb in its real Chrome
 *      and returns stdout/stderr/exit code over `daemon_commands`.
 */

/** Tailnet identity shape matching both PeerTailnet (null) and Convex devices.tailnet (undefined). */
export interface PeerBrowserTailnet {
  ip: string;
  name: string;
  tailnet?: string | null;
  ts_user_id?: string;
  bindable?: boolean;
}

/** True when two distinct machines share the same Tailscale user and the desktop can bind its tailnet IPv4. */
export function sharesPeerTailnetUser(
  requester: PeerBrowserTailnet | null | undefined,
  desktop: PeerBrowserTailnet | null | undefined,
): boolean {
  if (!requester || !desktop) return false;
  if (!requester.ts_user_id || !desktop.ts_user_id) return false;
  if (requester.ts_user_id !== desktop.ts_user_id) return false;
  if (desktop.bindable === false) return false;
  if (requester.tailnet && desktop.tailnet && requester.tailnet !== desktop.tailnet) return false;
  return true;
}

/** Page-driving verbs safe to forward to the owner's online desktop Chrome. */
export const PEER_BROWSER_SAFE_VERBS: ReadonlySet<string> = new Set([
  "open", "snapshot", "read", "click", "type", "fill", "press", "hover", "focus", "select", "scroll",
  "wait", "text", "get", "diff", "back", "forward", "reload", "tab", "tabs",
  "console", "errors", "network", "inspect", "react", "vitals", "a11y",
  "shot", "do", "show", "find", "eval", "viewport", "dialogs",
  "status", "stop", "close", "handoff", "type-secret",
]);

/** Flags that must never cross a peer browser exec boundary (profile/host/filesystem control). */
export const PEER_BROWSER_FORBIDDEN_FLAGS: ReadonlySet<string> = new Set([
  "--on", "--remote", "--profile", "--channel", "--wipe", "--force",
  "--clone", "--pane", "--output", "-o", "--cdp", "--user-data-dir",
  "--executable-path", "--builtin-driver",
]);

/** Flags that take a following value before the verb (top-level `cast browser` options). */
const LEADING_VALUE_FLAGS = new Set(["--tab", "--session", "--deadline", "--browser"]);
const LEADING_BOOL_FLAGS = new Set(["--no-shot", "--json", "--real"]);

export const PEER_BROWSER_MAX_ARGS = 64;
export const PEER_BROWSER_MAX_BYTES = 32_768;

/**
 * Validate raw `cast browser` argv (everything after `browser` / `br`, with
 * `--on <target>` already stripped by the caller). Enforced on both the server
 * and the receiving desktop daemon.
 */
export function validatePeerBrowserArgv(argv: readonly string[]): { ok: true; verb: string } | { ok: false; reason: string } {
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, reason: "empty browser command" };
  if (argv.length > PEER_BROWSER_MAX_ARGS) return { ok: false, reason: `too many browser arguments (max ${PEER_BROWSER_MAX_ARGS})` };
  let totalBytes = 0;
  let verb: string | null = null;
  let skipValue = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") return { ok: false, reason: "browser argument must be a string" };
    totalBytes += arg.length;
    if (totalBytes > PEER_BROWSER_MAX_BYTES) return { ok: false, reason: "browser command exceeds size limit" };
    if (arg.includes("\0")) return { ok: false, reason: "null byte in browser argument" };
    const flagName = arg.startsWith("-") ? arg.split("=", 1)[0]! : null;
    if (flagName && PEER_BROWSER_FORBIDDEN_FLAGS.has(flagName)) {
      return { ok: false, reason: `flag ${flagName} is not allowed on peer browser commands` };
    }
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (!verb) {
      if (arg.startsWith("-")) {
        if (LEADING_VALUE_FLAGS.has(arg)) { skipValue = true; continue; }
        if (flagName && LEADING_VALUE_FLAGS.has(flagName) && arg.includes("=")) continue;
        if (LEADING_BOOL_FLAGS.has(arg)) continue;
        return { ok: false, reason: `unexpected leading flag ${arg}` };
      }
      verb = arg;
      if (!PEER_BROWSER_SAFE_VERBS.has(verb)) {
        return { ok: false, reason: `browser verb '${verb}' cannot run on a peer device` };
      }
    }
  }
  if (!verb) return { ok: false, reason: "missing browser verb" };
  if (skipValue) return { ok: false, reason: "missing value for leading flag" };
  return { ok: true, verb };
}

export interface PeerBrowserDeviceCandidate {
  device_id: string;
  label: string;
  platform: string;
  last_seen: number;
  is_remote?: boolean;
  team_host?: { key: string; linux_user: string };
  browser_bridge_ready?: boolean;
  peer_browser_off?: boolean;
  direct_links_off?: boolean;
  tailnet?: PeerBrowserTailnet;
}

export type PeerBrowserPick =
  | { ok: true; device: PeerBrowserDeviceCandidate; sameTailnet: boolean }
  | { ok: false; reason: string; offlineMatch?: string };

/**
 * Pick which of the user's online desktop machines should handle a peer
 * browser link or command.
 *
 * Eligible machines:
 *   - online within `onlineWindowMs`
 *   - not the requesting device itself
 *   - not a cloud host (`!is_remote`) and not a shared team machine (`!team_host`)
 *   - local Chrome extension currently connected (`browser_bridge_ready === true`)
 *   - peer browser not turned off (`peer_browser_off !== true`)
 */
export function pickPeerBrowserDevice(
  devices: readonly PeerBrowserDeviceCandidate[],
  now: number,
  opts: {
    onlineWindowMs: number;
    excludeDeviceId?: string;
    selector?: string;
    requesterTailnet?: PeerBrowserTailnet;
    requireDirect?: boolean;
  },
): PeerBrowserPick {
  const isDesktop = (d: PeerBrowserDeviceCandidate) =>
    d.device_id !== opts.excludeDeviceId && d.is_remote !== true && !d.team_host;
  const isOnline = (d: PeerBrowserDeviceCandidate) => now - d.last_seen < opts.onlineWindowMs;
  const matchesSelector = (d: PeerBrowserDeviceCandidate, raw: string) => {
    const s = raw.trim().toLowerCase();
    return d.label.toLowerCase() === s || d.device_id.toLowerCase().startsWith(s);
  };

  const eligible = devices.filter((d) =>
    isDesktop(d) &&
    isOnline(d) &&
    d.browser_bridge_ready === true &&
    d.peer_browser_off !== true &&
    (!opts.requireDirect || d.direct_links_off !== true),
  );

  const selector = opts.selector?.trim();
  const isGenericLaptop = !selector || selector.toLowerCase() === "laptop";

  if (!isGenericLaptop) {
    const hits = eligible.filter((d) => matchesSelector(d, selector!));
    if (hits.length === 1) {
      const chosen = hits[0]!;
      return { ok: true, device: chosen, sameTailnet: sharesPeerTailnetUser(opts.requesterTailnet, chosen.tailnet) };
    }
    if (hits.length > 1) {
      const names = hits.map((d) => `${d.label} (${d.device_id.slice(0, 8)})`).join(", ");
      return { ok: false, reason: `--on ${selector} matches ${names}; use more of the device id` };
    }
    // Diagnose why the named machine wasn't eligible so the message is actionable.
    const known = devices.find((d) => isDesktop(d) && matchesSelector(d, selector!));
    if (known) {
      if (!isOnline(known)) return { ok: false, reason: `${known.label} is offline or asleep`, offlineMatch: known.label };
      if (known.peer_browser_off === true) return { ok: false, reason: `${known.label} has remote browser access turned off` };
      if (opts.requireDirect && known.direct_links_off === true) return { ok: false, reason: `${known.label} has direct peer links turned off` };
      if (known.browser_bridge_ready !== true) return { ok: false, reason: `${known.label}'s Chrome extension is not connected` };
    }
    const available = eligible.map((d) => `${d.label} (${d.device_id.slice(0, 8)})`).join(", ");
    return {
      ok: false,
      reason: available
        ? `no online machine with Chrome connected matches --on ${selector}; available: ${available}`
        : `no online machine with Chrome connected matches --on ${selector}`,
    };
  }

  if (eligible.length === 0) {
    // Check if the user has a desktop that is offline so the caller can name it.
    const offline = devices
      .filter((d) => isDesktop(d) && !isOnline(d) && d.peer_browser_off !== true)
      .sort((a, b) => b.last_seen - a.last_seen)[0];
    return {
      ok: false,
      reason: offline
        ? `no online Mac/laptop has Chrome connected (${offline.label} is offline or asleep)`
        : "no online Mac/laptop has Chrome connected",
      ...(offline ? { offlineMatch: offline.label } : {}),
    };
  }

  // Prefer a machine on the same Tailscale user (faster direct path), then freshest heartbeat.
  const ranked = [...eligible].sort((a, b) => {
    const aDirect = opts.requesterTailnet && a.direct_links_off !== true && sharesPeerTailnetUser(opts.requesterTailnet, a.tailnet) ? 1 : 0;
    const bDirect = opts.requesterTailnet && b.direct_links_off !== true && sharesPeerTailnetUser(opts.requesterTailnet, b.tailnet) ? 1 : 0;
    if (aDirect !== bDirect) return bDirect - aDirect;
    return b.last_seen - a.last_seen;
  });
  const chosen = ranked[0]!;
  return {
    ok: true,
    device: chosen,
    sameTailnet: chosen.direct_links_off !== true && sharesPeerTailnetUser(opts.requesterTailnet, chosen.tailnet),
  };
}
