// `cast opencode profile add|list|remove`: the profiles of opencodeProfileEnv.ts
// on this machine. Loaded on demand through the "opencode" command group.
//
// A key never passes through codecast: `add` runs OpenCode's own `auth login`
// in the person's terminal, under the profile's environment, so the key is typed
// into OpenCode's prompt and lands in the profile's own data dir. Nothing here
// reads a profile's files, and no path leaves this process except as a line the
// person reads in their own terminal.

import type { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import { isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { commandGroup } from "./commandGroupLookup.js";
import { defaultConfigDir } from "./config/configDir.js";
import { opencodeProfileDirs, opencodeProfileEnv, opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import { collectOpencodeProfiles } from "./opencodeProfileInventory.js";
import { childDone, execFileAsync, spawn, spawnSync, whichBin } from "./proc.js";

/** What the commands print and ask, so a test can read it. Each returns the process exit code. */
export type ProfileIo = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Whether a person can answer a question: stdin is a terminal. */
  canAsk: () => boolean;
  /** A [y/N] question at the terminal. */
  confirm: (question: string) => Promise<boolean>;
};

export const consoleIo = (): ProfileIo => ({
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  canAsk: () => process.stdin.isTTY === true,
  confirm: async (question) => (await import("./terminalAsk.js")).askYesNo(question),
});

const badId = (id: string): string => `"${id}" is not a valid profile id: use lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit`;

/** A running process as far as the liveness check needs it: its pid, its command line and, when it could be read, its
 *  environment as `NAME=value` entries (null: not readable, as another user's process is not). */
export type ProcessInfo = { pid: number; command: string; env: string[] | null };

/** Every process this user can see, or throws. Injected by tests; the default reads /proc on Linux and `ps eww` on macOS. */
export type ProcessReader = () => Promise<ProcessInfo[]>;

/** The program a command line starts: its first word, or the script after a JavaScript runtime (`node /x/opencode`,
 *  `bun /x/opencode`), by base name with any `.exe` dropped. `cast opencode profile remove` starts `cast`, so it never counts. */
function startsOpencode(words: string[]): boolean {
  const name = (word: string | undefined): string => path.basename((word ?? "").replace(/\\/g, "/")).replace(/\.exe$/i, "");
  return name(words[0]) === "opencode" || (/^(node|nodejs|bun|deno)$/.test(name(words[0])) && name(words[1]) === "opencode");
}

async function readLinuxProcesses(): Promise<ProcessInfo[]> {
  const out: ProcessInfo[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const words = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (!startsOpencode(words)) continue;
      let env: string[] | null = null;
      try { env = fs.readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").filter(Boolean); } catch {}
      out.push({ pid: Number(entry), command: words.join(" "), env });
    } catch {} // gone between the listing and the read, or not ours
  }
  return out;
}

/** `ps eww` prints each process's environment after its command, on one line: a process is kept when its command
 *  starts opencode, and its environment is the line itself (matched by `XDG_DATA_HOME=<dir>` followed by a space or the end). */
/** The opencode processes of `ps eww -ax -o pid=,command=` output. */
export function opencodeProcessesFromPs(stdout: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    const found = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (found && startsOpencode(found[2].split(" "))) out.push({ pid: Number(found[1]), command: found[2], env: [found[2]] });
  }
  return out;
}

async function readPsProcesses(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync("ps", ["eww", "-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  return opencodeProcessesFromPs(String(stdout));
}

/** The reader for a platform, or null when there is no way to look (Windows and the rest). */
function readerFor(platform: NodeJS.Platform): ProcessReader | null {
  if (platform === "linux") return readLinuxProcesses;
  if (platform === "darwin") return readPsProcesses;
  return null;
}

/** Whether an `opencode` process runs under a profile: `live`, `not-live`, or `unknown` when this machine cannot say. */
export type Liveness = "live" | "not-live" | "unknown";

/** Whether an `opencode` process is running under this profile: one whose environment holds the profile's
 *  XDG_DATA_HOME. OpenCode keeps OAuth logins (Anthropic, Copilot) in the profile, and two processes on one login at
 *  once break it, and a removed folder under a live session loses its store. `live` only on evidence. `unknown` when
 *  the probe itself fails (a `ps` timeout, an unreadable /proc) or the platform has none (Windows): absence of
 *  evidence there says nothing. A process whose environment cannot be read (another user's) is not evidence either
 *  way and counts as not live. Never throws. `platform` is injected by tests; a `readProcesses` they inject is used on any. */
export async function profileLiveness(id: string, readProcesses?: ProcessReader, platform: NodeJS.Platform = process.platform): Promise<Liveness> {
  const read = readProcesses ?? readerFor(platform);
  if (!read) return "unknown";
  try {
    const entry = `XDG_DATA_HOME=${opencodeProfileEnv(id, {}).XDG_DATA_HOME}`;
    const holds = (env: string[]): boolean => env.some((item) => item === entry || item.includes(` ${entry} `) || item.endsWith(` ${entry}`));
    return (await read()).some((proc) => proc.pid !== process.pid && proc.env !== null && holds(proc.env)) ? "live" : "not-live";
  } catch {
    return "unknown";
  }
}

/** What is at the profile's dir: nothing, a real directory, or something else (a symlink, a file). */
function dirState(dir: string): "missing" | "dir" | "other" {
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() ? "dir" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "other";
  }
}

/** A line that is only a version: "opencode v2.5.1", "2.6.4", "v2.5.1-beta.1". */
const VERSION_LINE = /^(?:opencode\s+)?v?(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/i;

/** OpenCode's major version from `opencode --version` ("opencode v2.5.1"), or null when it printed none. Only a line
 *  that is nothing but a version counts, the last such line, so a warning that mentions a version number is not read. */
export function opencodeMajorVersion(output: string): number | null {
  for (const line of output.split(/\r?\n/).reverse()) {
    const found = VERSION_LINE.exec(line.trim());
    if (found) return Number(found[1]);
  }
  return null;
}

type Probe = { ok: true; bin: string } | { ok: false; message: string };

/** The opencode binary and whether it is v2, probed under the profile's own environment. */
function probeOpencode(env: NodeJS.ProcessEnv, retry: string): Probe {
  const bin = whichBin("opencode", env.PATH ?? env.Path ?? "");
  if (!bin) return { ok: false, message: `OpenCode is not installed, or not on PATH. Install OpenCode, then run: ${retry}` };
  const ran = spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  const major = ran.error || ran.status !== 0 ? null : opencodeMajorVersion(`${ran.stdout ?? ""}`);
  if (major === null) return { ok: false, message: `Could not read OpenCode's version. Update OpenCode to use profiles, then run: ${retry}` };
  if (major < 2) return { ok: false, message: `This OpenCode is version ${major}. Profiles need OpenCode v2: update OpenCode to use profiles, then run: ${retry}` };
  return { ok: true, bin };
}

/** Takes the profile's dir. A non-recursive mkdir is the claim: of two runs adding one id, only the one whose mkdir
 *  succeeds made the tree, so only it may remove the tree when its login fails. */
function claimProfileDir(dir: string): "created" | "existing" | "other" {
  fs.mkdirSync(opencodeProfilesRoot(), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    return "created";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return dirState(dir) === "dir" ? "existing" : "other";
}

/** Makes the rest of the profile's tree, every directory this run makes owner-only, and the profile's own dir
 *  owner-only even when it was there before. What was already inside keeps the mode it had. */
function makeTree(id: string): void {
  const { dir, data, config, state } = opencodeProfileDirs(id);
  fs.chmodSync(dir, 0o700);
  for (const d of [data, config, state].flatMap((x) => [x, path.join(x, "opencode")])) {
    try {
      fs.mkdirSync(d, { mode: 0o700 });
      // The mode of mkdir is cut by the umask, and a new directory should be exactly owner-only.
      fs.chmodSync(d, 0o700);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/** Runs `opencode auth login --standalone` in the person's terminal and resolves its exit code (null: a signal ended it).
 *  A v2 plain command with a moved XDG_STATE_HOME would look for the background service on the default port, which
 *  is the machine's own login; --standalone starts a private server that inherits the profile's environment instead. */
async function runLogin(bin: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  const ignore = () => {};
  // Ctrl C at OpenCode's prompt reaches this process too; it must outlive it to say how to retry.
  process.on("SIGINT", ignore);
  try {
    return await childDone(spawn(bin, ["auth", "login", "--standalone"], { env, stdio: "inherit" }));
  } finally {
    process.off("SIGINT", ignore);
  }
}

export async function addOpencodeProfile(id: string, io: ProfileIo = consoleIo(), readProcesses?: ProcessReader, platform: NodeJS.Platform = process.platform): Promise<number> {
  if (!isOpencodeProfileId(id)) {
    io.err(badId(id));
    return 2;
  }
  const retry = `cast opencode profile add ${id}`;
  const { dir } = opencodeProfileDirs(id);
  const notReal = `Profile "${id}" is not a real directory (a link or a file), so codecast will not use it. Remove it by hand, or pick another id.`;
  if (dirState(dir) === "other") {
    io.err(notReal);
    return 1;
  }
  const live = await profileLiveness(id, readProcesses, platform);
  if (live === "live") {
    io.err(`A session is running in profile "${id}". End it, then run: ${retry}`);
    return 1;
  }
  // Signing in again to a profile in use is the lesser harm: it is the person's own command, and nothing is deleted.
  if (live === "unknown") io.err(`Could not check whether a session is running in profile "${id}". Make sure none is before you sign in.`);
  const claim = claimProfileDir(dir);
  if (claim === "other") {
    io.err(notReal);
    return 1;
  }
  const created = claim === "created";
  makeTree(id);
  const env = opencodeProfileEnv(id);
  const probe = probeOpencode(env, retry);
  if (!probe.ok) {
    if (created) fs.rmSync(dir, { recursive: true, force: true });
    io.err(probe.message);
    return 1;
  }
  io.out(created ? `Signing in to OpenCode for profile "${id}". The key goes into OpenCode's own prompt, never through codecast.` : `Profile "${id}" exists. Signing in to OpenCode again.`);
  let code: number | null;
  try {
    code = await runLogin(probe.bin, env);
  } catch {
    code = null;
  }
  if (code !== 0) {
    // A profile this run made and whose login did not finish holds nothing worth keeping, and its folder alone would
    // list as a profile with no login. One that was there before is left as it was.
    if (created) fs.rmSync(dir, { recursive: true, force: true });
    io.err(`OpenCode's login did not finish${code === null ? "" : ` (exit ${code})`}. ${created ? "Nothing was kept. " : ""}Run it again: ${retry}`);
    return 1;
  }
  io.out(`Profile "${id}" is ready.`);
  io.out(`Its folder, for linking agents, MCP or plugin config into config/opencode: ${dir}`);
  return 0;
}

export async function listOpencodeProfiles(io: ProfileIo = consoleIo()): Promise<number> {
  const profiles = await collectOpencodeProfiles();
  if (profiles.length === 0) {
    io.out("No OpenCode profiles. Add one with: cast opencode profile add <id>");
    return 0;
  }
  for (const p of profiles) io.out(`${p.id}  ${p.models.length} ${p.models.length === 1 ? "model" : "models"}`);
  return 0;
}

export async function removeOpencodeProfile(id: string, opts: { yes?: boolean; force?: boolean } = {}, io: ProfileIo = consoleIo(), readProcesses?: ProcessReader, platform: NodeJS.Platform = process.platform): Promise<number> {
  if (!isOpencodeProfileId(id)) {
    io.err(badId(id));
    return 2;
  }
  const { dir } = opencodeProfileDirs(id);
  const state = dirState(dir);
  if (state === "missing") {
    io.err(`No OpenCode profile "${id}". List them with: cast opencode profile list`);
    return 1;
  }
  if (state === "other") {
    io.err(`Profile "${id}" is not a real directory (a link or a file), so codecast will not remove it. Remove it by hand if you mean to.`);
    return 1;
  }
  const live = await profileLiveness(id, readProcesses, platform);
  if (live === "live") {
    io.err(`A session is running in profile "${id}". End it, then remove the profile.`);
    return 1;
  }
  if (live === "unknown" && !opts.force) {
    io.err(readProcesses === undefined && !readerFor(platform)
      ? `Profile "${id}" is not removed: codecast cannot check for a running session on this platform. Make sure none is running, then pass --force to remove it.`
      : `Profile "${id}" is not removed: could not check whether a session is running in it. Retry, or make sure none is running and pass --force.`);
    return 1;
  }
  if (!opts.yes && !io.canAsk()) {
    io.err(`Profile "${id}" is not removed: there is no terminal to ask on. Pass --yes to remove it.`);
    return 1;
  }
  if (!opts.yes && !(await io.confirm(`Remove OpenCode profile "${id}"? Its login and config on this machine are deleted. [y/N] `))) {
    io.err("Not removed. Pass --yes to remove without asking.");
    return 1;
  }
  // The sessions its store holds go on the removed list first: once the folder is gone nothing says they lived here, and
  // an idle session the daemon never scanned would be rebuilt on the machine's login. A store that cannot be read only
  // leaves the list as it was.
  try {
    const storage = await import("./opencodeStorage.js");
    const ids = storage.opencodeStoreSessionIds(path.join(opencodeProfileDirs(id).data, "opencode", "opencode.db"));
    if (ids === null) io.err(`Could not read the sessions in profile "${id}", so they are not marked as its own: one the daemon has not seen may resume on this machine's login.`);
    else storage.rememberRemovedProfileSessions(ids, id);
  } catch {
    io.err(`Could not record the sessions in profile "${id}": one the daemon has not seen may resume on this machine's login.`);
  }
  // Links inside the profile (agents, MCP or plugin config) are removed as links; what they point at is untouched.
  fs.rmSync(dir, { recursive: true, force: true });
  // The env file a launch sources holds only this profile's paths, and is of no use without it.
  fs.rmSync(path.join(defaultConfigDir(), `opencode-profile-${id}.sh`), { force: true });
  io.out(`Removed profile "${id}".`);
  return 0;
}

export function registerOpencodeCommand(program: Command): void {
  const done = (code: number) => { if (code !== 0) process.exitCode = code; };
  const profile = program.command("opencode").description(commandGroup("opencode").description)
    .command("profile").description("OpenCode logins that stay apart from this machine's own: add, list, remove");
  profile.command("add <id>")
    .description("Create the profile and sign in to OpenCode in it (OpenCode v2)")
    .action(async (id: string) => done(await addOpencodeProfile(id)));
  profile.command("list")
    .description("The profiles on this machine, with the models their config names")
    .action(async () => done(await listOpencodeProfiles()));
  profile.command("remove <id>")
    .description("Delete a profile and its login from this machine. Refused while a session runs in it, and where that cannot be checked (Windows) unless --force")
    .option("--yes", "skip the confirmation")
    .option("--force", "remove even when a running session cannot be ruled out (the check failed, or Windows has none)")
    .action(async (id: string, o: { yes?: boolean; force?: boolean }) => done(await removeOpencodeProfile(id, o)));
}
