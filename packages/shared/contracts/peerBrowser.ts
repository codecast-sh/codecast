/**
 * Pure contract for cross-device peer browser routing:
 *
 * A cloud or shared Linux machine can drive the same person's online desktop
 * Chrome on their Mac/laptop in two ways:
 *
 *   1. Direct Tailscale link (`peer_browser_link`): requester sends only
 *      `token_hash = sha256(token)` + its tailnet address; the desktop verifies
 *      same Tailscale user and opens a tailnet-bound proxy to its bridge host.
 *   2. Relay exec (`peer_browser_exec`): when the two machines do not share a
 *      Tailscale user, the desktop runs a strictly validated page-driving
 *      `cast browser` verb in its real Chrome and returns stdout/stderr/exit
 *      code (plus any captured screenshots) over `daemon_commands`.
 *
 * Security rule (consistent across SSH links, Tailscale peer links, and relay):
 * - Single-owner cloud hosts (where no teammate admin has root) are allowed by
 *   default unless the desktop turns peer access off (`extension peer off`).
 * - Shared team machines (in `team_host_members`, or any host with
 *   `is_remote !== true` — where a teammate admin may have root) are REFUSED
 *   by default; the person opts a specific shared-host device in on their own
 *   desktop (`cast browser extension peer allow <device-id>`).
 */

import { parseEvalStep, tokenize } from "./stepTokenize";

/** Page-driving verbs safe to forward to the owner's online desktop Chrome. */
export const PEER_BROWSER_SAFE_VERBS: ReadonlySet<string> = new Set([
  "open", "snapshot", "read", "click", "type", "fill", "press", "hover", "focus", "select", "scroll",
  "wait", "text", "get", "diff", "back", "forward", "reload", "tab", "tabs",
  "console", "errors", "network", "inspect", "react", "vitals", "a11y",
  "shot", "do", "show", "find", "eval", "viewport", "dialogs",
  "status", "stop", "close", "handoff", "type-secret",
]);

/** Max lifetime of a queued peer_browser_exec command (expires inside the client's 130s wait). */
export const PEER_BROWSER_EXEC_TTL_MS = 125_000;
export const PEER_BROWSER_MAX_ARGS = 64;
export const PEER_BROWSER_MAX_BYTES = 32_768;
export const PEER_BROWSER_MAX_DO_STEPS = 24;

/** Global / leading flags safe on every peer browser verb (none touch files, profiles, or hosts). */
const COMMON_BOOL_FLAGS = new Set(["--json", "--no-shot", "--no-capture", "--real"]);
const COMMON_VALUE_FLAGS = new Set(["--tab", "--session", "--deadline", "--browser"]);

export interface PeerBrowserVerbSpec {
  boolFlags?: readonly string[];
  valueFlags?: readonly string[];
  minPositional?: number;
  maxPositional?: number;
  /** True when bare `-` means stdin and must be refused over relay. */
  rejectDashStdin?: boolean;
  /** True when negative numeric positionals like `scroll -800` are allowed. */
  allowNegativeNumericPositional?: boolean;
  /** Restrict the first positional subcommand (e.g. blocks `get cdp-url`, `network har`, `diff screenshot`). */
  allowedFirstPositionals?: readonly string[];
}

/**
 * Strict per-verb allowlist of flags and positional limits derived from the
 * real CLI verb definitions and parsers (`cliEngine.ts`, `handoff.ts`,
 * `secretInput.ts`, `stepBatch.ts`, `flowStep.ts`).
 *
 * Anything NOT listed here is rejected — never relies on a denylist.
 * In particular: no `--out`, `-o`, `--output`, `--path`, `--file`, `-f`,
 * `--stdin`, `--baseline`, `--download`, `--init-script`, `--on`, `--remote`,
 * `--profile`, `--channel`, `--wipe`, `--all` on `stop`, `--clone`, `--pane`,
 * `--cdp`, `--user-data-dir`, `upload`, `download`, `cookies`, `storage`,
 * `get cdp-url`, `network har`, `diff screenshot`, or positional output path on
 * `shot`.
 */
export const PEER_BROWSER_VERB_SPECS: Record<string, PeerBrowserVerbSpec> = {
  open: {
    boolFlags: ["--new-tab", "--background", "--wait-idle", "--no-wait", "--reload"],
    valueFlags: ["--wait", "--timeout", "--headers"],
    minPositional: 0,
    maxPositional: 1,
  },
  snapshot: {
    boolFlags: ["-i", "--interactive", "-u", "--urls", "-c", "--compact", "--cursor", "--show-values", "--redact-values", "--full"],
    valueFlags: ["-s", "--selector", "-d", "--depth", "--max-chars", "--timeout"],
    maxPositional: 0,
  },
  read: {
    boolFlags: ["--full", "--raw", "--require-md", "--outline", "--content-boundaries"],
    valueFlags: ["-s", "--selector", "--llms", "--filter", "--headers", "--allowed-domains", "--max-output", "--max-chars", "--timeout"],
    maxPositional: 1,
  },
  // Bare `click`, `hover`, `focus` use the last `find` match; multi-word selectors are joined in `do`.
  click: { boolFlags: ["--double", "--right", "--new-tab", "--force"], valueFlags: ["--timeout", "--button"], minPositional: 0, maxPositional: 8 },
  type: { boolFlags: ["--submit", "--clear", "--per-key"], valueFlags: ["--vault", "--delay", "--timeout"], minPositional: 1, maxPositional: 2, rejectDashStdin: true },
  fill: { boolFlags: ["--submit", "--clear"], valueFlags: ["--vault", "--timeout"], minPositional: 1, maxPositional: 2, rejectDashStdin: true },
  press: { valueFlags: ["--timeout"], minPositional: 1, maxPositional: 2 },
  hover: { valueFlags: ["--timeout"], minPositional: 0, maxPositional: 8 },
  focus: { valueFlags: ["--timeout"], minPositional: 0, maxPositional: 8 },
  select: { valueFlags: ["--timeout"], minPositional: 1, maxPositional: 8 },
  scroll: {
    boolFlags: ["--up"],
    valueFlags: ["-s", "--selector", "--timeout", "--px", "--amount"],
    minPositional: 0,
    maxPositional: 3,
    allowNegativeNumericPositional: true,
  },
  // `wait` NEVER accepts `--download` (which writes files on the Mac).
  wait: {
    boolFlags: ["--idle", "--network-idle"],
    valueFlags: ["-s", "--selector", "--text", "--url", "--load", "--fn", "--state", "--ref", "--timeout"],
    minPositional: 0,
    maxPositional: 8,
  },
  text: { boolFlags: ["--outline", "--raw"], valueFlags: ["-s", "--selector", "--filter", "--timeout"], minPositional: 0, maxPositional: 8 },
  // `get` NEVER allows `cdp-url`.
  get: {
    valueFlags: ["--timeout"],
    minPositional: 1,
    maxPositional: 8,
    allowedFirstPositionals: ["text", "html", "value", "attr", "title", "url", "count", "box", "styles"],
  },
  // `diff` NEVER allows `screenshot` or `--baseline`/`--output`.
  diff: {
    boolFlags: ["-i", "--interactive", "-c", "--compact", "--full"],
    valueFlags: ["-s", "--selector", "--timeout"],
    minPositional: 1,
    maxPositional: 3,
    allowedFirstPositionals: ["snapshot", "url"],
  },
  back: { valueFlags: ["--timeout"], maxPositional: 0 },
  forward: { valueFlags: ["--timeout"], maxPositional: 0 },
  reload: { boolFlags: ["--hard"], valueFlags: ["--timeout"], maxPositional: 0 },
  tab: { boolFlags: ["--show", "--new", "--close"], valueFlags: ["--label", "--timeout"], maxPositional: 3 },
  tabs: { boolFlags: ["--all"], maxPositional: 0 },
  console: { boolFlags: ["--clear", "--errors"], valueFlags: ["--limit", "--tail"], maxPositional: 0 },
  errors: { boolFlags: ["--clear"], valueFlags: ["--limit", "--tail"], maxPositional: 0 },
  // `network` NEVER allows `har` (which writes HAR files to disk).
  network: {
    boolFlags: ["--clear", "--failed", "--headers", "--abort"],
    valueFlags: ["--filter", "--type", "--method", "--status", "--body", "--limit", "--tail"],
    maxPositional: 3,
    allowedFirstPositionals: ["requests", "request", "route", "unroute"],
  },
  inspect: { valueFlags: ["--timeout"], minPositional: 0, maxPositional: 8 },
  react: { valueFlags: ["--timeout"], maxPositional: 1 },
  vitals: { valueFlags: ["--timeout"], maxPositional: 1 },
  a11y: { valueFlags: ["-s", "--selector", "--tags", "--timeout"], maxPositional: 1 },
  // `shot` matches SHOT_FLAGS in cliEngine.ts minus `-o`/`--out`/`--path` and NEVER takes a positional path.
  shot: {
    boolFlags: ["--full", "--full-page", "--annotate", "--share", "--no-inline"],
    valueFlags: ["-s", "--selector", "--ref", "--alt", "--format", "--quality", "--timeout"],
    maxPositional: 0,
  },
  do: { boolFlags: ["--keep-going"], minPositional: 1, maxPositional: PEER_BROWSER_MAX_DO_STEPS, rejectDashStdin: true },
  show: { maxPositional: 0 },
  find: { boolFlags: ["--all"], valueFlags: ["--limit"], minPositional: 1 },
  // `eval` NEVER accepts `--file`, `-f`, `--stdin`, or bare `-`.
  eval: { valueFlags: ["-b", "--base64", "--timeout"], rejectDashStdin: true },
  viewport: { boolFlags: ["--reset", "--mobile"], valueFlags: ["--scale"], maxPositional: 2 },
  dialogs: { boolFlags: ["--accept", "--dismiss"], valueFlags: ["--text"], maxPositional: 1 },
  status: { maxPositional: 0 },
  stop: { maxPositional: 0 },
  close: { maxPositional: 0 },
  handoff: { boolFlags: ["--show", "--status", "--cancel"], valueFlags: ["--timeout", "--note"], minPositional: 0 },
  "type-secret": { boolFlags: ["--append", "--submit"], valueFlags: ["--field", "--why", "--timeout"], minPositional: 2, maxPositional: 2 },
};

const FORBIDDEN_IO_FLAGS = new Set([
  "--stdin", "--file", "-f", "--out", "-o", "--output", "--path",
  "--baseline", "--download", "--init-script",
]);

function parseFlagToken(arg: string): { name: string; hasInlineValue: boolean } {
  const eq = arg.indexOf("=");
  if (eq > 0) return { name: arg.slice(0, eq), hasInlineValue: true };
  return { name: arg, hasInlineValue: false };
}

/** What to do instead of a refused stdin or file read. An argument shows in process lists and command logs, so nothing here sends a secret through one. */
const insteadOfStdin = (verb: string): string =>
  verb === "fill" || verb === "type"
    ? `for a secret use '${verb} <field> --vault <name>', or give the step to your person with cast browser handoff "<step>"; only text that is no secret goes in as an argument`
    : "pass what it would read as an argument, unless it holds a secret: that goes into a field with 'fill <field> --vault <name>'";

function validateVerbTokens(
  verb: string,
  rest: readonly string[],
  inDoStep: boolean,
): { ok: true; verb: string } | { ok: false; reason: string } {
  if (!PEER_BROWSER_SAFE_VERBS.has(verb)) {
    return { ok: false, reason: `browser verb '${verb}' cannot run on a peer device` };
  }
  if (inDoStep && verb === "do") {
    return { ok: false, reason: "nested 'do' steps are not allowed on peer browser commands" };
  }
  const spec = PEER_BROWSER_VERB_SPECS[verb];
  if (!spec) return { ok: false, reason: `browser verb '${verb}' has no peer allowlist` };

  // Defense-in-depth: refuse local file/stdin flags anywhere in the token list
  // (some downstream parsers like `readEvalScript` scan `args.findIndex(...)`
  // linearly regardless of preceding flags).
  for (const arg of rest) {
    const { name } = parseFlagToken(arg);
    if (FORBIDDEN_IO_FLAGS.has(name)) {
      return { ok: false, reason: `flag '${name}' accesses local stdin or files and cannot run over peer relay; ${insteadOfStdin(verb)}` };
    }
  }

  const bools = new Set([...COMMON_BOOL_FLAGS, ...(spec.boolFlags ?? [])]);
  // Outer-command routing flags (`--tab`, `--session`, `--deadline`, `--browser`)
  // are parsed by Commander on the outer `cast browser` invocation only. Inside a
  // `do` step they would pass unparsed to `agent-browser` (where `--session`
  // overrides the isolated peer session), so disallow them inside `do` steps.
  const vals = new Set([...(inDoStep ? [] : COMMON_VALUE_FLAGS), ...(spec.valueFlags ?? [])]);
  const positionals: string[] = [];
  let hasBase64Script = false;
  let hasVaultFlag = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-") {
      if (spec.rejectDashStdin) {
        return { ok: false, reason: `'${verb} -' reads stdin and cannot run over peer relay; ${insteadOfStdin(verb)}` };
      }
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      return { ok: false, reason: `'--' separator is not allowed in peer '${verb}' commands` };
    }
    if (spec.allowNegativeNumericPositional && /^-\d+(?:\.\d+)?$/.test(arg)) {
      positionals.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      // Reject joined short-flag forms like `-o/tmp/x` or `-f/etc/passwd` that don't use `=`.
      if (!arg.startsWith("--") && arg.length > 2 && !arg.includes("=")) {
        return { ok: false, reason: `flag '${arg}' is not allowed on peer browser '${verb}'` };
      }
      const { name, hasInlineValue } = parseFlagToken(arg);
      if (FORBIDDEN_IO_FLAGS.has(name)) {
        return { ok: false, reason: `flag '${name}' accesses local stdin or files and cannot run over peer relay; ${insteadOfStdin(verb)}` };
      }
      if (bools.has(name)) {
        if (hasInlineValue) return { ok: false, reason: `boolean flag '${name}' takes no value` };
        continue;
      }
      if (vals.has(name)) {
        if (name === "-b" || name === "--base64") hasBase64Script = true;
        if (name === "--vault") hasVaultFlag = true;
        if (!hasInlineValue) {
          if (i + 1 >= rest.length) return { ok: false, reason: `missing value for flag '${name}'` };
          const next = rest[i + 1]!;
          if (next.startsWith("-")) {
            return { ok: false, reason: `flag '${name}' cannot take flag-shaped value '${next}' on peer relay` };
          }
          i++;
        }
        continue;
      }
      return { ok: false, reason: `flag '${name}' is not allowed on peer browser '${verb}'` };
    }
    positionals.push(arg);
  }

  if (spec.allowedFirstPositionals && positionals.length > 0 && !spec.allowedFirstPositionals.includes(positionals[0]!)) {
    return { ok: false, reason: `'${verb} ${positionals[0]}' cannot run on a peer device` };
  }

  const minPos =
    verb === "eval" && hasBase64Script
      ? 0
      : (verb === "type" || verb === "fill") && hasVaultFlag
        ? 0
        : (spec.minPositional ?? 0);
  const maxPos =
    verb === "eval" && hasBase64Script
      ? 0
      : (verb === "type" || verb === "fill") && hasVaultFlag
        ? 1
        : spec.maxPositional;
  if (verb === "eval" && !hasBase64Script && positionals.length === 0) {
    return { ok: false, reason: "eval requires an inline script expression (or --base64)" };
  }
  if (positionals.length < minPos) {
    return { ok: false, reason: `'${verb}' requires at least ${minPos} argument(s)` };
  }
  if (maxPos !== undefined && positionals.length > maxPos) {
    return { ok: false, reason: `'${verb}' accepts at most ${maxPos} positional argument(s) on peer relay` };
  }

  if (verb === "do") {
    for (const rawStep of positionals) {
      if (!rawStep.trim()) return { ok: false, reason: "empty step in 'do'" };
      if (rawStep.trim() === "-") {
        return { ok: false, reason: `'do -' reads stdin and cannot run over peer relay; ${insteadOfStdin(verb)}` };
      }
      // Split with the EXACT same `tokenize` that `runFlow` (`cliEngine.ts`) uses
      // so quotes and apostrophes are parsed identically on both sides.
      const tokens = tokenize(rawStep);
      if (!tokens.length) return { ok: false, reason: "empty step in 'do'" };
      const [stepVerb, ...stepRest] = tokens;
      if (stepVerb === "eval") {
        // Mirror `runFlow` (`cliEngine.ts`): `parseEvalStep` extracts inline JS
        // directly (arbitrary expressions, quotes, semicolons) without invoking
        // `readEvalScript`; only when `step.script === null` does `runFlow` fall
        // back to `readEvalScript(rest, null)` which we validate strictly below.
        const evalStep = parseEvalStep(rawStep);
        if (evalStep.script !== null) {
          if (!evalStep.script.trim()) return { ok: false, reason: "invalid 'do' step (empty eval script)" };
          continue;
        }
      }
      const stepCheck = validateVerbTokens(stepVerb!, stepRest, true);
      if (!stepCheck.ok) return { ok: false, reason: `invalid 'do' step (${stepCheck.reason})` };
    }
  }

  return { ok: true, verb };
}

/**
 * Validate raw `cast browser` argv (everything after `browser` / `br`, with
 * `--on <target>` already stripped by the caller). Enforced on both the server
 * and the receiving desktop daemon.
 */
export function validatePeerBrowserArgv(argv: readonly string[]): { ok: true; verb: string } | { ok: false; reason: string } {
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, reason: "empty browser command" };
  if (argv.length > PEER_BROWSER_MAX_ARGS) return { ok: false, reason: `too many browser arguments (max ${PEER_BROWSER_MAX_ARGS})` };
  let totalBytes = 0;
  for (const arg of argv) {
    if (typeof arg !== "string") return { ok: false, reason: "browser argument must be a string" };
    totalBytes += arg.length;
    if (totalBytes > PEER_BROWSER_MAX_BYTES) return { ok: false, reason: "browser command exceeds size limit" };
    if (arg.includes("\0")) return { ok: false, reason: "null byte in browser argument" };
  }

  let i = 0;
  while (i < argv.length && argv[i]!.startsWith("-")) {
    const arg = argv[i]!;
    if (!arg.startsWith("--") && arg.length > 2 && !arg.includes("=")) {
      return { ok: false, reason: `unexpected leading flag '${arg}'` };
    }
    const { name, hasInlineValue } = parseFlagToken(arg);
    if (COMMON_BOOL_FLAGS.has(name)) {
      if (hasInlineValue) return { ok: false, reason: `boolean flag '${name}' takes no value` };
      i++;
      continue;
    }
    if (COMMON_VALUE_FLAGS.has(name)) {
      if (!hasInlineValue) {
        if (i + 1 >= argv.length) return { ok: false, reason: `missing value for leading flag '${name}'` };
        if (argv[i + 1]!.startsWith("-")) {
          return { ok: false, reason: `leading flag '${name}' cannot take flag-shaped value '${argv[i + 1]}'` };
        }
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    return { ok: false, reason: `unexpected leading flag '${name}'` };
  }
  if (i >= argv.length) return { ok: false, reason: "missing browser verb" };
  const verb = argv[i]!;
  return validateVerbTokens(verb, argv.slice(i + 1), false);
}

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

export interface PeerBrowserDeviceCandidate {
  device_id: string;
  label: string;
  platform: string;
  last_seen: number;
  is_remote?: boolean;
  /** True when this device belongs to a shared/team machine (from team_host_members). */
  is_team_host?: boolean;
  browser_bridge_ready?: boolean;
  peer_browser_off?: boolean;
  /** Shared/team host device ids this desktop's owner explicitly allowed (`cast browser extension peer allow <id>`). */
  peer_browser_allowed_devices?: string[];
  direct_links_off?: boolean;
  tailnet?: PeerBrowserTailnet;
}

export type PeerBrowserPick =
  | { ok: true; device: PeerBrowserDeviceCandidate; sameTailnet: boolean }
  | {
      ok: false;
      reason: string;
      offlineMatch?: string;
      /** Online desktop with Chrome connected that requires explicit per-host opt-in for a shared team machine. */
      needsApproval?: { device_id: string; label: string };
    };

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
 *   - if the requester is a shared team host (`requesterIsSharedHost === true`),
 *     this requester's device_id must be explicitly opted in on that desktop
 *     (`peer_browser_allowed_devices` contains `excludeDeviceId`)
 */
export function pickPeerBrowserDevice(
  devices: readonly PeerBrowserDeviceCandidate[],
  now: number,
  opts: {
    onlineWindowMs: number;
    excludeDeviceId?: string;
    requesterIsSharedHost?: boolean;
    selector?: string;
    requesterTailnet?: PeerBrowserTailnet;
    requireDirect?: boolean;
  },
): PeerBrowserPick {
  const isDesktop = (d: PeerBrowserDeviceCandidate) =>
    d.device_id !== opts.excludeDeviceId && d.is_remote !== true && d.is_team_host !== true;
  const isOnline = (d: PeerBrowserDeviceCandidate) => now - d.last_seen < opts.onlineWindowMs;
  const matchesSelector = (d: PeerBrowserDeviceCandidate, raw: string) => {
    const s = raw.trim().toLowerCase();
    return d.label.toLowerCase() === s || d.device_id.toLowerCase().startsWith(s);
  };
  const sharedHostAllowed = (d: PeerBrowserDeviceCandidate) => {
    if (!opts.requesterIsSharedHost) return true;
    return !!opts.excludeDeviceId && (d.peer_browser_allowed_devices ?? []).includes(opts.excludeDeviceId);
  };

  const readyDesktops = devices.filter((d) =>
    isDesktop(d) &&
    isOnline(d) &&
    d.browser_bridge_ready === true &&
    d.peer_browser_off !== true &&
    (!opts.requireDirect || d.direct_links_off !== true),
  );
  const eligible = readyDesktops.filter(sharedHostAllowed);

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
    const unapproved = readyDesktops.find((d) => matchesSelector(d, selector!) && !sharedHostAllowed(d));
    if (unapproved) {
      return {
        ok: false,
        reason: `${unapproved.label} has not opted this shared host in to drive its Chrome`,
        needsApproval: { device_id: unapproved.device_id, label: unapproved.label },
      };
    }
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
    const unapproved = [...readyDesktops].sort((a, b) => b.last_seen - a.last_seen)[0];
    if (unapproved && !sharedHostAllowed(unapproved)) {
      return {
        ok: false,
        reason: `${unapproved.label} has not opted this shared host in to drive its Chrome`,
        needsApproval: { device_id: unapproved.device_id, label: unapproved.label },
      };
    }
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
