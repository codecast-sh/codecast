import { writeHarnessFile } from "./harness.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "./proc.js";
import { isRemoteDevice } from "./remote/device.js";
import { RUN_CONVERSATION_ENV, SESSION_ID_KEYS } from "./sessionIdentity.js";
import { NO_MEMORY_ENV, NO_MEMORY_VARS, noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import type { AgentClientId } from "@codecast/shared/contracts";
import { agyEnvWords } from "./agyUpdates.js";
import { TRIGGER_ENV } from "@codecast/shared/contracts/triggerPrecheck";

// Env a daemon-launched agent must NOT inherit from whatever started it.
//
// The tmux server, the launchd watchdog and the daemon all keep the env of the
// shell that bootstrapped them. When that shell ran inside a Claude Code
// session, they carry Claude's own session markers forward to every pane and
// every agent. CLAUDECODE / CLAUDE_CODE_ENTRYPOINT make claude refuse to
// launch "inside another session". CLAUDE_CODE_CHILD_SESSION is worse: claude
// starts fine but treats itself as a subagent and turns transcript saving
// OFF, so no JSONL is ever written, discovery times out, and the web thread
// stays at 0 messages forever (2026-08-27: six panes at once).
// CLAUDE_CODE_SESSION_ID makes `cast` inside the agent report the parent's
// session instead of its own.
//
// One list, four consumers: the daemon (its own process.env at module load,
// the tmux global env at boot, and the `env -u` prefix on every launch line),
// `cast start` (the env it hands the daemon), the watchdog shell script, and
// `cast doctor` (which reports and clears leaked markers).
export const AGENT_SCRUBBED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
] as const;

// How the daemon is told to prefer the SDK backend for Claude sessions
// (claudeSdk/select.ts). A person's setting for the daemon, never set inside a session.
export const SDK_BACKEND_ENV = "CODECAST_CLAUDE_BACKEND";

// Set in a Claude SDK session's environment (claudeSdk/options.ts). The status
// hook reads it and stands down there: the host reports status and answers
// permission prompts itself. Distinct from the selector above, so nothing a
// session runs can carry the selector to a daemon it starts.
export const SDK_SESSION_ENV = "CODECAST_SDK_SESSION";

// Variables an agent launch drops though they are no session marker (so they
// stay off the list above, which doctor reports as leaks). MCP_TOOL_TIMEOUT
// caps every MCP tool call, which fails cast's long running tools and a
// permission prompt that waits on a person. The selector would otherwise
// reach a daemon a session's command starts; the session marker would
// silence the status hook of a pane that inherited it. A trigger's precheck
// names its trigger to its own commands only, and may be what starts tmux.
export const AGENT_LAUNCH_UNSET_ENV = ["MCP_TOOL_TIMEOUT", SDK_BACKEND_ENV, SDK_SESSION_ENV, TRIGGER_ENV] as const;

// A shell-level effort override beats `--effort`, so it is dropped whenever
// codecast picks the effort.
export const EFFORT_OVERRIDE_ENV = "CLAUDE_CODE_EFFORT_LEVEL";

// Claude's own override: any session that sees this saves its transcript even
// with CLAUDE_CODE_CHILD_SESSION inherited (verified 2026-08-28: the footer
// warning clears and JSONL is written).
export const FORCE_PERSISTENCE_VAR = "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE";

// settings.json env keys codecast itself owns on a machine: never mirrored
// laptop -> host by the agent-auth push (remote/agentAuth.ts), whatever the
// allow-list says — the host pins its own persistence var and must never
// inherit a laptop's leaked session markers.
export const MIRROR_EXCLUDED_ENV_VARS: readonly string[] = [FORCE_PERSISTENCE_VAR, ...AGENT_SCRUBBED_ENV_VARS];

// Set to 1 in every agent a cloud host launches: the one test a hook, a skill
// or a script needs to tell a cloud host from the laptop, the way Claude's own
// cloud sessions carry CLAUDE_CODE_REMOTE.
export const CLOUD_ENV_VAR = "CODECAST_CLOUD";

// Launch prefix typed into every agent pane. Besides dropping the markers it
// pins transcript persistence ON, so no marker that slips past the scrub can
// silence a daemon-launched claude, and on a cloud host it names the host. On
// a held host it turns the Antigravity CLI's updates off (agyUpdates.ts), so it
// is built for each launch and never kept.
// Pane-content detection keys off the literal "env -u CLAUDECODE" head
// (daemon.ts findLaunchLine) — keep it first.
export function agentEnvScrub(remote = isRemoteDevice(), opts: { effortSet?: boolean } = {}): string {
  const unset = [...AGENT_SCRUBBED_ENV_VARS, ...AGENT_LAUNCH_UNSET_ENV, ...(opts.effortSet ? [EFFORT_OVERRIDE_ENV] : [])];
  return `env ${unset.map((v) => `-u ${v}`).join(" ")} ${FORCE_PERSISTENCE_VAR}=1${remote ? ` ${CLOUD_ENV_VAR}=1` : ""}${agyEnvWords().map((w) => ` ${w}`).join("")}`;
}
export const AGENT_ENV_SCRUB = agentEnvScrub();

// Same scrub as a POSIX sh line, for generated shell scripts.
export const AGENT_ENV_UNSET_SH = `unset ${AGENT_SCRUBBED_ENV_VARS.join(" ")}`;

// ─── Per-launch identity ─────────────────────────────────────────────────────
// Every spawn and every resume mints a token and stamps it here, so a hook post
// names the PROCESS that produced it and not merely the pane it came from. The
// daemon keeps the current token per pane (launchToken.ts) and drops posts that
// carry an older one — an orphan left in a pane by a kill or a resume used to
// keep reporting status for the session that replaced it (ct-49532).
export const LAUNCH_TOKEN_VAR = "CODECAST_LAUNCH_TOKEN";

const LAUNCH_TOKEN_RE = /^[a-f0-9]{24}$/;

export function mintLaunchToken(): string {
  return crypto.randomBytes(12).toString("hex");
}

export function isLaunchToken(value: unknown): value is string {
  return typeof value === "string" && LAUNCH_TOKEN_RE.test(value);
}

// The token as an assignment for a pane launch line, or "" when there is none.
// Goes AFTER the `env -u …` head, which every launch line keeps first for
// findLaunchLine. Hex by construction, so it stays inert in `send-keys -l` text.
export function launchTokenEnv(token: string | null | undefined): string {
  return isLaunchToken(token) ? ` ${LAUNCH_TOKEN_VAR}=${token}` : "";
}

// Drop the markers from an env object in place and return it.
export function scrubAgentEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const v of AGENT_SCRUBBED_ENV_VARS) delete env[v];
  delete env[SDK_SESSION_ENV];
  delete env.PASEO_AGENT_ID;
  delete env.CODECAST_SERVER;
  delete env[TRIGGER_ENV];
  for (const v of Object.keys(env)) if (v.startsWith("HERDR_")) delete env[v];
  return env;
}

// The daemon belongs to no session. When the shell that started it ran inside an
// agent (a Codex or managed session, whose ids scrubAgentEnv leaves), the daemon's
// own calls would name that agent to the server, and a session started without
// memory is refused its listings: its reads would fail or come back shorter. Not
// among the markers above, which `cast doctor` reports as leaks. What the daemon
// hands an agent it launches names that agent explicitly, never by inheritance.
// The same goes for that shell's no-memory flag: every launch asks the server row,
// and an inherited one would start ordinary sessions without memory.
export const SESSION_NAMING_ENV_VARS: readonly string[] = [...SESSION_ID_KEYS, "CODECAST_CONVERSATION_ID", RUN_CONVERSATION_ENV];
export function dropSessionNames<T extends Record<string, string | undefined>>(env: T): T {
  for (const v of SESSION_NAMING_ENV_VARS) delete env[v];
  return dropNoMemory(env);
}

/** Drop the flag of a session without memory and the agents' switches that came with it. A switch without the flag is the person's own setting and stays. */
export function dropNoMemory<T extends Record<string, string | undefined>>(env: T): T {
  if (env[NO_MEMORY_ENV] === undefined) return env;
  for (const v of NO_MEMORY_VARS) delete env[v];
  return env;
}

// The switches of a session started without memory (shared/contracts/noMemoryLaunch.ts) as ` K=V` words for a launch line
// after `env`, or "" for a session with memory. Fixed tokens, shell-safe.
export function noMemoryEnvPrefix(agent: AgentClientId, noMemory: boolean): string {
  return noMemory ? Object.entries(noMemorySwitches(agent).env).map(([k, v]) => ` ${k}=${v}`).join("") : "";
}

/**
 * `cmd` with the words that append the no-memory line to Claude's system prompt. Claude keeps only the last
 * `--append-system-prompt`, so a command that already carries one (the person's own arguments) stays as it is:
 * their prompt matters more than the line, and the switches and the server's refusals do not depend on it.
 */
export function withLineWords(cmd: string, words: string | undefined): string {
  return words && !/(^|\s)--append-system-prompt(?=[\s=]|-file)/.test(cmd) ? `${cmd}${words}` : cmd;
}

// Markers currently persisted in the tmux server's global environment.
export function leakedTmuxGlobalMarkers(showEnvironmentOutput: string): string[] {
  const set = new Set<string>(showEnvironmentOutput.split("\n").map((l) => l.split("=")[0]));
  return AGENT_SCRUBBED_ENV_VARS.filter((v) => set.has(v));
}

// ─── Settings-level persistence pin ──────────────────────────────────────────
// The launch prefix and the tmux scrub only protect claudes codecast launches.
// A claude the user opens by hand in a pane seeded by a leaked marker — or any
// launch path we don't own — still inherits CLAUDE_CODE_CHILD_SESSION and goes
// silent. Claude applies the `env` block of ~/.claude/settings.json to every
// session on this machine, so pinning the override there disables the feature
// globally and permanently. The daemon re-asserts it on every boot and
// `cast doctor` reports it, so every machine with codecast installed converges
// without the user doing anything.

export type PersistencePinResult =
  | "wrote" // key was absent (or the file was) — pinned it
  | "already-pinned" // key present with value "1"
  | "left-alone" // key present with another value: an authored choice we respect
  | "unparseable"; // file exists but is not valid JSON — nothing safe to rewrite

/** Pure planner: the new settings.json text, or null when nothing to write. */
export function planClaudeSettingsPersistence(text: string | null): string | null {
  if (text === null) return JSON.stringify({ env: { [FORCE_PERSISTENCE_VAR]: "1" } }, null, 4) + "\n";
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
    if (FORCE_PERSISTENCE_VAR in parsed.env) return null; // pinned or authored — either way not ours to change
  } else {
    parsed.env = {};
  }
  parsed.env[FORCE_PERSISTENCE_VAR] = "1";
  // Keep the file's own indent (installStableHook writes 4, older tools 2).
  const indent = /^\{\n( +)"/.exec(text)?.[1]?.length ?? 4;
  return JSON.stringify(parsed, null, indent) + (text.endsWith("\n") ? "\n" : "");
}

/** Reconcile ~/.claude/settings.json on disk. Creates the file when absent. */
export function ensureClaudeSettingsPersistence(home: string = process.env.HOME || ""): PersistencePinResult {
  if (!home) return "left-alone";
  const file = path.join(home, ".claude", "settings.json");
  let text: string | null = null;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {}
  const next = planClaudeSettingsPersistence(text);
  if (next !== null) {
    writeHarnessFile(file, next, "env", text === null ? { mode: 0o644 } : {});
    return "wrote";
  }
  if (text === null) return "left-alone"; // unreachable (null text always plans), kept for type honesty
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unparseable";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unparseable";
  return parsed.env?.[FORCE_PERSISTENCE_VAR] === "1" ? "already-pinned" : "left-alone";
}

/** The line /etc/passwd holds for a uid, split: `name:x:uid:…:home:shell`, the first that carries it, as getpwuid reads it. */
function passwdFields(passwd: string, uid: number): string[] | null {
  for (const line of passwd.split("\n")) {
    const fields = line.trim().split(":");
    if (fields[0] && fields[2] === String(uid)) return fields;
  }
  return null;
}

export const passwdName = (passwd: string, uid: number): string | null => passwdFields(passwd, uid)?.[0] ?? null;

/** The home folder: the field before the shell, also in the longer line macOS's `id -P` prints. */
export const passwdHome = (passwd: string, uid: number): string | null => passwdFields(passwd, uid)?.at(-2) || null;

let known: string | undefined;

/**
 * The login name of the user this process runs as, read from its uid. Bun's os.userInfo().username is $USER, and the
 * word "unknown" when USER is unset, as cron leaves it. macOS and directory accounts are not in /etc/passwd: `id` knows them.
 */
export function osUserName(): string {
  if (known) return known;
  const uid = process.getuid?.();
  if (uid === undefined) return os.userInfo().username;
  let name: string | null = null;
  try { name = passwdName(fs.readFileSync("/etc/passwd", "utf-8"), uid); } catch { /* ask id */ }
  if (!name) {
    const id = spawnSync("id", ["-un"], { encoding: "utf-8", timeout: 5_000 });
    name = id.status === 0 ? String(id.stdout).trim() : null;
  }
  return (known = name || os.userInfo().username);
}

let knownHome: string | null | undefined;

/**
 * The home folder the machine gives the user this process runs as, whatever $HOME says; null when it knows none (a
 * container's bare uid, Windows). Bun's os.homedir() and os.userInfo().homedir both answer $HOME.
 */
export function osUserHome(): string | null {
  if (knownHome !== undefined) return knownHome;
  const uid = process.getuid?.();
  if (uid === undefined) return (knownHome = null);
  let home: string | null = null;
  try { home = passwdHome(fs.readFileSync("/etc/passwd", "utf-8"), uid); } catch { /* ask the directory */ }
  if (!home) {
    const [command, args] = process.platform === "darwin" ? ["/usr/bin/id", ["-P"]] as const : ["getent", ["passwd", String(uid)]] as const;
    const entry = spawnSync(command, args, { encoding: "utf-8", timeout: 5_000 });
    home = entry.status === 0 ? passwdHome(String(entry.stdout), uid) : null;
  }
  return (knownHome = home);
}

/** Give an environment without USER its user's name: cron starts a process with none, and what it starts inherits the gap. */
export function nameUser<T extends Record<string, string | undefined>>(env: T): T {
  if (!env.USER && process.platform !== "win32") (env as Record<string, string | undefined>).USER = osUserName();
  return env;
}

/** What a tmux server's global environment says about the no-memory flag (`tmux show-environment -g`'s text): every variable of a session without memory when the flag is set there, else none, since a switch without the flag is the person's own setting. */
export function quietLeakVars(showEnvironmentOutput: string): readonly string[] {
  return showEnvironmentOutput.split("\n").some((l) => l.startsWith(`${NO_MEMORY_ENV}=`)) ? NO_MEMORY_VARS : [];
}

/**
 * The global environment of a tmux server that is already running, which every new pane starts from: drop the markers a
 * Claude session or a trigger's precheck left there, and the flag of a session without memory with the switches that came with it, and name the
 * user, since a server first started from cron has no USER to give. `tmux` must answer with the command's text.
 */
export function cleanTmuxGlobalEnv(tmux: (args: string[]) => unknown, user = osUserName()): void {
  let shown = "";
  try { shown = String(tmux(["show-environment", "-g"]) ?? ""); } catch { /* no server */ }
  for (const args of [...[...AGENT_SCRUBBED_ENV_VARS, ...new Set([NO_MEMORY_ENV, ...quietLeakVars(shown)]), TRIGGER_ENV].map((v) => ["set-environment", "-gu", v]), ["set-environment", "-g", "USER", user]]) {
    try { tmux(args); } catch { /* no server, or the marker is not set */ }
  }
}

export const homeHere = (): string => process.env.HOME || os.homedir();

/** Whether $HOME is a folder other than the home of the user cast runs as: a test's, or somebody else's. */
export const inAnotherHome = (home = homeHere(), userHome = osUserHome()): boolean => !!userHome && real(home) !== real(userHome);

/** Why this process installs no forced release either, or null. The machine's own daemon, in the user's own home, installs it for everyone. */
export function forcedUpdateRefusal(managed: boolean, otherHome = inAnotherHome()): string | null {
  if (managed) return "installed by the organization's MDM, so waiting for a newer Codecast.pkg";
  return otherHome ? "HOME is not the user's home folder, so the daemon in that home installs it" : null;
}

function real(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}
