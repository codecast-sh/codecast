// Paths needed on a future start outlive the processes using them. Both manual
// destruction and automatic cleanup ask this before moving a checkout.
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import { sdkHostDir } from "./claudeSdk/paths.js";
import { installedCastPath, resolveCastInvocation } from "./castInvocation.js";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { whichBin } from "./proc.js";
import { probeDaemonPid, processStartedAtMs } from "./daemonPid.js";
import { shellWords } from "@codecast/shared/contracts/shellWords";

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
function inside(tree: string, candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  return [candidate, real(candidate)].some(p => { const rel = path.relative(tree, p); return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); });
}
function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; }
}

/** Published by this daemon generation at boot. Older daemons still consume saved prefixes. */
export function recordDaemonLaunchPaths(configDir = defaultConfigDir()): void {
  const { cmd, prefixArgs } = resolveCastInvocation();
  fs.writeFileSync(path.join(configDir, "daemon-launch.json"), JSON.stringify({ pid: process.pid, startedAt: processStartedAtMs(process.pid), argv: [cmd, ...prefixArgs], freshWrapper: true }), { mode: 0o600 });
}

export interface LaunchPathDeps {
  configDir?: string;
  sdkDir?: string;
  processes?: () => Promise<ProcRow[]>;
  installedCast?: () => string | null;
  ownArgv?: string[];
}

/** A reason to keep the tree, including an unreadable dependency record. No saved session names are logged. */
export async function launchPathKeepReason(tree: string, deps: LaunchPathDeps = {}): Promise<string | null> {
  if (!fs.existsSync(tree)) return null;
  tree = real(tree);
  const configDir = deps.configDir ?? defaultConfigDir();
  try {
    const { cmd, prefixArgs } = resolveCastInvocation();
    if ((deps.ownArgv ?? [cmd, ...prefixArgs]).some(p => inside(tree, p))) return "this cast starts from it";
    const installed = (deps.installedCast ?? installedCastPath)();
    if (installed) {
      if (inside(tree, installed)) return "the installed cast starts from it";
      // A source install is a shell launcher, often outside the source checkout.
      const fd = fs.openSync(installed, "r");
      let text: string;
      try { const buf = Buffer.alloc(65536); text = buf.subarray(0, fs.readSync(fd, buf)).toString("utf8"); }
      finally { fs.closeSync(fd); }
      if (text.startsWith("#!") && (text.includes(`${tree}${path.sep}`) || shellWords(text).some(p => inside(tree, p)))) return "the installed cast launcher starts from it";
    }
    const daemonPid = Number((() => { try { return fs.readFileSync(path.join(configDir, "daemon.pid"), "utf8"); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return "0"; throw err; } })());
    let oldDaemon = false;
    if (daemonPid > 0) {
      const daemon = (await (deps.processes ?? snapshotProcessTableAsync)()).find(p => p.pid === daemonPid);
      if (!daemon && probeDaemonPid(daemonPid)) return "could not read the running daemon start path";
      if (daemon) {
        const stamp = readJson(path.join(configDir, "daemon-launch.json"));
        const started = daemon.startedAt ? Date.parse(daemon.startedAt) : NaN;
        const current = stamp?.pid === daemon.pid && Number.isFinite(started) && stamp.startedAt === started;
        oldDaemon = !current || stamp.freshWrapper !== true;
        const argv = current && Array.isArray(stamp.argv) ? stamp.argv : shellWords(daemon.command);
        if (argv.some((p: string) => inside(tree, p)) || daemon.command.includes(`${tree}${path.sep}`)) return "the running daemon starts from it";
      }
    }
    const saved = readJson(path.join(deps.sdkDir ?? sdkHostDir(), "conversations.json"));
    for (const binding of Object.values(saved ?? {}) as any[]) {
      const spec = binding?.spec;
      if (!binding?.sessionId || !spec) continue;
      // The session's own folder holds nothing: a resume finds another when it is gone (backend.ts ensure), and a killed
      // session's record is dropped only after its worktree is released, so keeping it here would keep both for good.
      if (typeof spec.executable === "string") {
        const executable = path.isAbsolute(spec.executable) ? spec.executable
          : spec.executable.includes(path.sep) && typeof spec.cwd === "string" ? path.resolve(spec.cwd, spec.executable)
          : whichBin(spec.executable);
        if (executable && inside(tree, executable)) return "a saved session executable is in it";
      }
      if (oldDaemon && Array.isArray(spec.spawnPrefix) && spec.spawnPrefix.some((p: string) => inside(tree, p))) return "an older daemon uses a saved session wrapper in it";
    }
    return null;
  } catch (err) {
    return `could not read session start paths: ${(err as Error).message.split("\n")[0]}`;
  }
}

export async function requireUnusedLaunchPaths(tree: string, say?: (line: string) => void): Promise<void> {
  const reason = await launchPathKeepReason(tree);
  if (!reason) return;
  const message = `kept ${tree}: ${reason}`;
  say?.(message);
  throw new Error(message);
}
