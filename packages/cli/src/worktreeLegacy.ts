// The plain-git worktree path (daemon.ts createWorktree's fallback when a repo has
// no workspace.toml): add the worktree under .codecast/worktrees, retrying git's
// lock contention, and copy the setup files a checkout needs.
import { MANIFEST_REL_PATH, ManifestError, readManifestFile } from "./workspace/manifest.js";
import { copySetupEntry } from "./workspace/copy.js";
import { leftOutNames } from "./workspace/leftOut.js";
import { hasStarters } from "./workspace/starter.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync, execSync, spawn } from "./proc.js";
import { worktreeDiskRefusal } from "./diskFull.js";
import { makeWorktreesDir } from "./workspace/worktreesDir.js";

/**
 * Run a command with stderr in a temp file rather than a pipe, and stdout
 * discarded. git runs hooks with its own stdout and stderr, so a post-checkout
 * hook that backgrounds a job (`npm run build:watch &`) leaves the job holding
 * any pipe git was given. Bun 1.4's sync spawns return only when every holder
 * of a piped stdout or stderr has closed it, and node's async ones wait for
 * 'close' on every runtime, so with a pipe the call outlasts git for as long
 * as the job lives. A file can be held without keeping the call open: both
 * return when the command exits. A failure carries the output as `stderr` and
 * appended to `message`, the way a piped call's would.
 */
type Stderr = { dir?: string; out?: string; fd?: number };
function openStderr(): Stderr {
  const held: Stderr = {};
  try {
    held.dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-exec-"));
    held.out = path.join(held.dir, "stderr");
    held.fd = fs.openSync(held.out, "w");
  } catch (err) {
    closeStderr(held);
    throw err;
  }
  return held;
}
function closeStderr(held: Stderr): string {
  let text = "";
  try { if (held.out) text = fs.readFileSync(held.out, "utf-8"); } catch { /* nothing was written */ }
  // A hook job still holding the file makes removal fail on Windows.
  try { if (held.fd !== undefined) fs.closeSync(held.fd); } catch { /* closed */ }
  try { if (held.dir) fs.rmSync(held.dir, { recursive: true, force: true }); } catch { /* left for the OS temp sweep */ }
  return text;
}
function failure(err: Error, stderr: string): Error {
  const text = stderr.trim();
  Object.assign(err, { stderr });
  if (text) err.message = `${err.message}\n${text}`;
  return err;
}

export function execFileSyncToFile(file: string, args: string[], options: { cwd?: string } = {}): void {
  const held = openStderr();
  try {
    execFileSync(file, args, { ...options, stdio: ["ignore", "ignore", held.fd!] });
  } catch (err) {
    throw failure(err as Error, closeStderr(held));
  }
  closeStderr(held);
}

/** The async twin of execFileSyncToFile: settles when the command exits, not when its stdio closes. */
export function execFileToFile(file: string, args: string[], options: { cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    let held: Stderr;
    try { held = openStderr(); } catch (err) { reject(err); return; }
    const child = spawn(file, args, { ...options, stdio: ["ignore", "ignore", held.fd!] });
    child.once("error", (err) => { closeStderr(held); reject(err); });
    child.once("exit", (code, signal) => {
      const stderr = closeStderr(held);
      if (code === 0) { resolve(); return; }
      reject(failure(Object.assign(new Error(`Command failed: ${[file, ...args].join(" ")}`), { code, status: code, signal }), stderr));
    });
  });
}

const CODECAST_WORKTREE_DIR = ".codecast/worktrees";

export interface WorktreeResult {
  worktreePath: string;
  worktreeName: string;
  worktreeBranch: string;
  portIndex: number;
}

/**
 * Whether git sees `dir` as the top of a checkout of its own. A folder a killed
 * `git worktree add` left behind has no .git link, so git run inside it reaches
 * the checkout it sits in: a line hand working in one ran `git reset --hard
 * origin/main` twice on its line host's main checkout on Dec 1 (Union
 * ct-104207).
 */
export function ownCheckout(dir: string): boolean {
  try {
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return fs.realpathSync(top) === fs.realpathSync(dir);
  } catch {
    return false;
  }
}

/** Why an existing folder at a worktree's path cannot be taken for that worktree. */
export function halfMadeWorktree(worktreePath: string, name: string): string {
  return `${worktreePath} exists but git does not see it as a checkout of its own (a half-made worktree, with no .git link); remove it (cast ws destroy ${name}) and start again`;
}

/**
 * Throw when the folder at `worktreePath` is there and is no checkout of its own. Asked before anything resets, cleans or
 * commits in a worktree found by its path: git would do it to the checkout around the folder. One that is gone passes.
 */
export function requireOwnCheckout(worktreePath: string, name = path.basename(worktreePath)): void {
  if (fs.existsSync(worktreePath) && !ownCheckout(worktreePath)) throw new Error(halfMadeWorktree(worktreePath, name));
}

/**
 * Why this repository may not take the legacy route, or null: one that names [setup.starter] files (here or in its main
 * checkout), or may in a manifest that cannot be read, makes trees only through acquire, which writes them; the legacy
 * copy would bring the private files instead.
 */
export function legacyRouteRefusal(repoRoot: string): string | null {
  try {
    return hasStarters(repoRoot) ? "this repository names [setup.starter] files, which only cast ws acquire writes" : null;
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return `the workspace manifest cannot be read and speaks of starter files, so no worktree is made: ${err.message}`;
  }
}

/**
 * The daemon's worktree create. Two routes:
 *   1. With .codecast/workspace.toml: the workspace module (manifest-driven copy, starters, install, hooks, contract),
 *      projected to the WorktreeResult shape.
 *   2. LEGACY: a plain git worktree and a .wt-setup-files copy, for repositories that never opted in, and as a fallback
 *      when the first route fails, except where legacyRouteRefusal says that copy would be wrong.
 */
export async function createWorktreeEitherRoute(
  repoRoot: string,
  name: string,
  opts: { log: (message: string) => void; onManifest?: () => void },
): Promise<WorktreeResult | { error: string }> {
  const { log } = opts;
  let newPathError: string | undefined;
  if (fs.existsSync(path.join(repoRoot, ".codecast/workspace.toml"))) {
    try {
      opts.onManifest?.();
      const ws = await import("./workspace/index.js");
      const result = await ws.acquireWorkspace(repoRoot, name);
      log(`[WORKTREE] new-path: ${name} state=${result.workspace.state} detected=${result.workspace.manifest.detected ?? "none"}`);
      if (result.workspace.state === "ready") return ws.toWorktreeResult(result.workspace);
      // Broken contract: log details and fall through to legacy as safety net.
      const failures = result.workspace.contract?.checks
        .filter((c) => !c.ok)
        .map((c) => `${c.name}${c.reason ? `: ${c.reason}` : ""}`)
        .join("; ");
      newPathError = `workspace ${name} is broken: ${failures}`;
      log(`[WORKTREE] new-path ${name} broken, falling back. failures: ${failures}`);
    } catch (err) {
      newPathError = (err as Error).message;
      log(`[WORKTREE] new-path ${name} threw, falling back: ${newPathError}`);
    }
  }
  const refusal = legacyRouteRefusal(repoRoot);
  if (refusal) {
    log(`[WORKTREE] ${name}: no legacy route: ${refusal}`);
    return { error: newPathError ?? refusal };
  }
  const legacy = createWorktreeLegacy(repoRoot, name, log);
  // The workspace's own error says why far better than the legacy retry's.
  return "error" in legacy && newPathError ? { error: newPathError } : legacy;
}

export function createWorktreeLegacy(repoRoot: string, name: string, log: (message: string) => void): WorktreeResult | { error: string } {
  const refusal = legacyRouteRefusal(repoRoot);
  if (refusal) return { error: refusal };
  const worktreeDir = path.join(repoRoot, CODECAST_WORKTREE_DIR);
  const worktreePath = path.join(worktreeDir, name);
  const branchName = `codecast/${name}`;

  if (fs.existsSync(worktreePath)) {
    if (!ownCheckout(worktreePath)) return { error: halfMadeWorktree(worktreePath, name) };
    const existingBranch = (() => {
      try {
        return execSync(`git rev-parse --abbrev-ref HEAD`, {
          cwd: worktreePath, encoding: "utf-8", stdio: ["pipe", "pipe", "ignore"],
        }).trim();
      } catch { return branchName; }
    })();
    return {
      worktreePath,
      worktreeName: name,
      worktreeBranch: existingBranch,
      portIndex: assignPortIndex(repoRoot),
    };
  }

  // The daemon falls back to this when acquireWorkspace throws, so the disk's refusal holds here too.
  const full = worktreeDiskRefusal(repoRoot);
  if (full) return { error: full };

  makeWorktreesDir(repoRoot);

  // Retry loop to handle concurrent git lock contention
  let created = false;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      try { execSync(`sleep ${(200 + attempt * 300) / 1000}`, { stdio: "ignore" }); } catch {}
    }
    try {
      execFileSyncToFile("git", ["worktree", "add", "--no-track", "-b", branchName, worktreePath], { cwd: repoRoot });
      created = true;
      break;
    } catch (err) {
      // Branch already exists — try without -b
      try {
        execFileSyncToFile("git", ["worktree", "add", worktreePath, branchName], { cwd: repoRoot });
        created = true;
        break;
      } catch (err2) {
        lastErr = err2;
      }
    }
  }

  if (!created) {
    log(`[WORKTREE] Failed to create worktree: ${lastErr}`);
    const e = lastErr as { stderr?: string | Buffer; message?: string } | undefined;
    return { error: (e?.stderr?.toString().trim() || e?.message || String(lastErr)).split("\n").find((l) => /^(fatal|error):/.test(l.trim())) ?? (e?.message || String(lastErr)).split("\n")[0] };
  }

  copySetupFiles(repoRoot, worktreePath, log);

  return {
    worktreePath,
    worktreeName: name,
    worktreeBranch: branchName,
    portIndex: assignPortIndex(repoRoot),
  };
}

function assignPortIndex(repoRoot: string): number {
  const worktreeDir = path.join(repoRoot, CODECAST_WORKTREE_DIR);
  if (!fs.existsSync(worktreeDir)) return 0;
  const existing = fs.readdirSync(worktreeDir).filter(f => {
    try { return fs.statSync(path.join(worktreeDir, f)).isDirectory(); } catch { return false; }
  });
  return Math.min(existing.length - 1, 9);
}

function copySetupFiles(mainRoot: string, worktreePath: string, log: (msg: string) => void): void {
  // A written copy list wins whatever its length, `copy = []` included; a manifest that is there but cannot be read
  // copies nothing. Only no file, or no copy key, keeps .wt-setup-files or the .env defaults.
  const manifestFile = path.join(mainRoot, MANIFEST_REL_PATH);
  const manifest = readManifestFile(manifestFile);
  if (manifest.kind === "unreadable") {
    log(`[WORKTREE] ${manifestFile} cannot be read, so no setup files were copied`);
    return;
  }
  const written = manifest.kind === "read" && manifest.manifest.setup.copyWritten ? manifest.manifest.setup.copy : null;
  const configFile = path.join(mainRoot, ".wt-setup-files");
  const patterns = written ?? (fs.existsSync(configFile)
    ? fs.readFileSync(configFile, "utf-8").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"))
    : [".env", ".env.local"]);

  const names = leftOutNames(mainRoot);
  for (const pattern of patterns) {
    const src = path.join(mainRoot, pattern);
    const dest = path.join(worktreePath, pattern);
    if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
    try {
      const destDir = path.dirname(dest);
      fs.mkdirSync(destDir, { recursive: true });
      if (names.length) {
        copySetupEntry(src, dest, pattern, names, 0, (held) => log(`[WORKTREE] ${held.message}`));
      } else if (fs.statSync(src).isDirectory()) {
        fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
      } else {
        fs.copyFileSync(src, dest);
      }
    } catch {}
  }
}
