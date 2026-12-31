// THE GATED CONVEX PUSHER: what dev.sh runs instead of a raw `convex dev`.
//
// `convex dev` pushes the working tree to PROD on every save. Its typecheck
// does not make that safe: the CLI bundles the tree, THEN runs tsc against the
// disk, so two saves inside one push window can bundle a broken state and
// typecheck a fixed one. On 2026-09-21 that shipped a getTeamMembers with its
// `feedFilter` declaration removed and its use still present, and every open
// avatar bar latched "Failed to load" on the ReferenceError.
//
// This pusher makes a push a proof instead of a reflex:
//   1. wait until everything the backend bundles (the functions directory,
//      packages/shared and platform/packages) has been quiet for QUIET_MS;
//   2. refuse while the tree is behind origin/main (a snapshot push from a
//      stale tree deletes newer functions from prod, the 2026-07-15 outage), and
//      while `git fetch` fails, since only main as it is now can tell. Asked
//      again right before the push, since main moves while the typecheck runs.
//      Refuse a tree without the held list of the shared folders the same two
//      times, whatever prod has (scripts/held-list.ts);
//   3. take a signature of every file that ships;
//   4. run the whole-program typecheck (`cast check convex`; a plain tsc when
//      cast is not on PATH) and stop on any error;
//   5. take the signature again and start over if it moved, then push once
//      (`convex dev --once --typecheck disable`);
//   6. take the signature again. If it moved, the push may have bundled a
//      mid-edit state, so it is dirty again and goes around once more.
// Around the push it also says what prod gains and loses: before it, the
// diff against prod (scripts/prod-diff.ts) prints what the push would take
// off prod and which recorded push put each thing there; after it, the push
// is recorded as a dev push (`cast ship mark --via "dev watcher"`, never a
// deploy) with this machine, the commit and uncommitted file count it pushed
// and those changes, so a later push that drops this work can name who to
// tell. Nothing in the diff or the record blocks a push.
// Function logs keep streaming in the same pane through `convex logs`.
//
// The state machine is `Gate`, with every side effect injected, so the test
// beside this file drives it with fakes; `main` below wires the real ones.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pushRefusal, type Refusal } from "./held-list";
import { typecheck, type CheckResult } from "./typecheck";

export const QUIET_MS = 3_000;
export const STALE_RETRY_MS = 60_000;
export const FAILED_PUSH_RETRY_MS = 60_000;

/** Files whose change is worth a push. Codegen output is written BY the push
 *  and must not retrigger it; tests and their fixtures (`*.testkit.ts`,
 *  `*.testing.ts`) never ship; editors leave dotfiles. `rel` is relative to
 *  the functions directory, or repo-relative for the other bundled sources. */
export function shipsToProd(rel: string): boolean {
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") || p === "_generated" || p === "node_modules")) return false;
  const last = parts[parts.length - 1] ?? "";
  if (/\.(test|testkit|testing)\.[cm]?[jt]sx?$/.test(last)) return false;
  return /\.[cm]?[jt]sx?$|\.json$/.test(last);
}

/** One string that changes when any shipping file's bytes could have. */
export function signatureOf(entries: Iterable<{ rel: string; mtimeMs: number; size: number }>): string {
  return [...entries]
    .filter((e) => shipsToProd(e.rel))
    .map((e) => `${e.rel}\u0000${Math.round(e.mtimeMs)}\u0000${e.size}`)
    .sort()
    .join("\n");
}

/** Every directory the backend bundles, the same set deploy.sh reads: the
 *  functions, the shared package they import (`@codecast/shared`) and the
 *  vendored platform packages. `prefix` namespaces a file in the signature
 *  and the log; functions keep their bare path. */
export function bundledSources(root: string): { dir: string; prefix: string }[] {
  return [
    { dir: join(root, "packages", "convex", "convex"), prefix: "" },
    { dir: join(root, "packages", "shared"), prefix: "packages/shared/" },
    { dir: join(root, "platform", "packages"), prefix: "platform/packages/" },
  ];
}

export type { CheckResult };

/** What a push puts on prod and takes off it, by name (scripts/prod-diff.ts). */
export type PushChanges = { adds: string[]; drops: string[]; read_at?: number };

export type GateIO = {
  now: () => number;
  /** Is HEAD a superset of `base`? "unfetched" when `base` could not be fetched, so nobody can say. */
  treeIsFresh: () => Promise<boolean | "unfetched">;
  /** The ref freshness is judged against, for the log. Defaults to origin/main. */
  base?: string;
  signature: () => Promise<string>;
  typecheck: () => Promise<CheckResult>;
  /** Exit code of the push. */
  push: () => Promise<number>;
  /** What the push would change on prod, printed for the person; null when prod or the tree can't be read. */
  diff: () => Promise<PushChanges | null>;
  /** Why this tree must not be pushed (held-list.ts), or null. */
  refusal: () => Promise<Refusal | null>;
  /** Record a push that went out as a deploy. Must not throw: a push is never undone by its record. */
  record: (changes: PushChanges | null) => Promise<void>;
  log: (line: string) => void;
};

export class Gate {
  private dirty = true; // a fresh pusher pushes once, the way `convex dev` did
  private lastChangeAt: number;
  private retryAt = 0;
  private busy = false;
  /** Why the tree could not be taken for fresh at the last try, logged once until it changes. */
  private notFresh: string | null = null;
  pushes = 0;

  constructor(private io: GateIO) {
    this.lastChangeAt = io.now() - QUIET_MS; // startup: no quiet wait
  }

  /** A shipping file changed on disk. */
  onChange(rel?: string): void {
    if (rel !== undefined && !shipsToProd(rel)) return;
    this.dirty = true;
    this.lastChangeAt = this.io.now();
    this.retryAt = 0;
  }

  /** Null when the tree holds all of main as it is now; else says why not, once, and sets the next try. */
  private async refuseUnlessFresh(): Promise<"stale" | "unfetched" | null> {
    const fresh = await this.io.treeIsFresh();
    if (fresh === true) {
      if (this.notFresh) this.io.log("Tree is fresh again.");
      this.notFresh = null;
      return null;
    }
    const base = this.io.base ?? "origin/main";
    const why = fresh === "unfetched"
      ? `REFUSING to push: 'git fetch' of ${base} failed, so nobody can say whether this tree is behind it. Trying again every ${STALE_RETRY_MS / 1000}s; the push resumes on its own.`
      : `REFUSING to push: this tree is BEHIND ${base}. Run: git pull --rebase ${base.replace("/", " ")} — the push resumes on its own.`;
    if (this.notFresh !== why) this.io.log(why);
    this.notFresh = why;
    this.dirty = true;
    this.retryAt = this.io.now() + STALE_RETRY_MS;
    return fresh === "unfetched" ? "unfetched" : "stale";
  }

  /** Whether this tree lacks the held list, or cannot say (held-list.ts). */
  private async refused(): Promise<boolean> {
    const refusal = await this.io.refusal();
    if (!refusal) return false;
    this.io.log(refusal.reason);
    // A tree that did not load is asked again by itself; one that lacks the list waits for the next save or pull.
    if (refusal.retry) {
      this.dirty = true;
      this.retryAt = this.io.now() + FAILED_PUSH_RETRY_MS;
    }
    return true;
  }

  /** One turn of the loop. Returns what it did, for the log and the tests. */
  async tick(): Promise<"idle" | "quiet" | "stale" | "unfetched" | "errors" | "refused" | "pushed" | "failed" | "moved"> {
    if (this.busy || !this.dirty) return "idle";
    const now = this.io.now();
    if (now - this.lastChangeAt < QUIET_MS || now < this.retryAt) return "quiet";
    this.busy = true;
    try {
      const old = await this.refuseUnlessFresh();
      if (old) return old;
      this.dirty = false; // before the question, so a save while it is asked counts
      if (await this.refused()) return "refused";
      this.dirty = true;

      const before = await this.io.signature();
      const check = await this.io.typecheck();
      if (check.errors > 0) {
        this.io.log(`NOT pushing: ${check.errors} type error(s) in the convex program. Prod keeps the last good push.`);
        for (const line of check.diagnostics.split("\n")) if (line.trim()) this.io.log(`  ${line}`);
        // Wait for the next save; a red tree does not change by itself.
        this.dirty = false;
        return "errors";
      }

      this.dirty = false;
      this.io.log("Typecheck green.");
      const changes = await this.io.diff();
      // Main moves while the typecheck waits its turn: the tree that was fresh above may now delete what landed since.
      const outrun = await this.refuseUnlessFresh();
      if (outrun) return outrun;
      // So may the files: the push bundles what is on disk, so nothing that was checked above may have changed by the
      // time it starts.
      if (await this.refused()) return "refused";
      if ((await this.io.signature()) !== before) {
        this.io.log("Files changed since the typecheck began; nothing was pushed, checking again after the tree settles.");
        this.dirty = true;
        this.lastChangeAt = this.io.now();
        return "moved";
      }
      this.io.log("Pushing to prod…");
      const code = await this.io.push();
      // Read the tree before recording, so a save while the record runs is not taken for a mid-push edit.
      const after = await this.io.signature();
      // A push that went out changed prod, even one that has to go around again.
      if (code === 0) await this.io.record(changes);
      if (after !== before) {
        this.io.log("Files changed while the push ran; that push may hold a mid-edit state, pushing again after the tree settles.");
        this.dirty = true;
        this.lastChangeAt = this.io.now();
        return "moved";
      }
      if (code !== 0) {
        this.io.log(`Push failed (exit ${code}). Retrying in ${FAILED_PUSH_RETRY_MS / 1000}s, or on the next save.`);
        this.dirty = true;
        this.retryAt = this.io.now() + FAILED_PUSH_RETRY_MS;
        return "failed";
      }
      this.pushes += 1;
      this.io.log("Pushed.");
      return "pushed";
    } finally {
      this.busy = false;
    }
  }
}

// ---- the real IO -----------------------------------------------------------

const PKG = join(import.meta.dir, "..");
const ROOT = join(PKG, "..", "..");
const FUNCTIONS = join(PKG, "convex");
const SOURCES = bundledSources(ROOT);

function stamp(): string {
  return new Date().toTimeString().slice(0, 8);
}
function log(line: string): void {
  console.log(`\x1b[90m[${stamp()}]\x1b[0m \x1b[36mconvex-push\x1b[0m ${line}`);
}

function run(cmd: string[], opts: { cwd: string; timeoutMs?: number; inherit?: boolean; env?: Record<string, string> }): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), {
      cwd: opts.cwd,
      stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "inherit"],
      env: { ...process.env, ...opts.env },
    });
    let stdout = "";
    child.stdout?.on("data", (d) => { stdout += d; });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs) : null;
    child.on("error", () => { if (timer) clearTimeout(timer); resolve({ code: 127, stdout }); });
    child.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? 1, stdout }); });
  });
}

// The remote freshness is judged against: codecast-sh/codecast's, not a
// fork's origin, which can sit far behind it while looking fresh.
async function baseRemote(): Promise<string> {
  const r = await run(["bash", join(ROOT, "scripts", "convex-base-remote.sh")], { cwd: ROOT, timeoutMs: 10_000 });
  return (r.code === 0 && r.stdout.trim()) || "origin";
}

export function treeIsFreshAgainst(remote: string, root = ROOT, fetchTimeoutMs = 20_000): GateIO["treeIsFresh"] {
  return async () => {
    // The last-known <remote>/main says nothing about what landed since, so a
    // failed or hanging fetch is no answer. Main is asked for by name: a plain
    // fetch succeeds without it in a clone that tracks other branches only.
    const main = `refs/remotes/${remote}/main`;
    const fetched = await run(["git", "fetch", "--quiet", remote, `+refs/heads/main:${main}`], { cwd: root, timeoutMs: fetchTimeoutMs });
    if (fetched.code !== 0) return "unfetched";
    const r = await run(["git", "merge-base", "--is-ancestor", main, "HEAD"], { cwd: root, timeoutMs: 30_000 });
    return r.code === 0;
  };
}

async function signature(): Promise<string> {
  const entries: { rel: string; mtimeMs: number; size: number }[] = [];
  // Walk by hand so dependency and dot directories are never descended into.
  const walk = (dir: string, prefix: string): void => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules" || name === "_generated") continue;
      const abs = join(dir, name);
      let st;
      try { st = statSync(abs); } catch { continue; }
      if (st.isDirectory()) walk(abs, `${prefix}${name}/`);
      else if (st.isFile()) entries.push({ rel: `${prefix}${name}`, mtimeMs: st.mtimeMs, size: st.size });
    }
  };
  for (const source of SOURCES) walk(source.dir, source.prefix);
  // The package manifest ships too (a dependency change re-bundles).
  const pkg = statSync(join(PKG, "package.json"));
  entries.push({ rel: "package.json", mtimeMs: pkg.mtimeMs, size: pkg.size });
  return signatureOf(entries);
}

export async function push(): Promise<number> {
  // Step 4 already proved the tree green; the CLI's own pass would be a second fresh whole-program tsc per push.
  // The bundle takes @convex-dev/auth from node_modules, so a tree installed before a patch landed is patched here (deploy.sh does the same).
  const patched = await run(["bash", "patches/convex-auth-iss-fix.sh"], { cwd: ROOT, inherit: true, timeoutMs: 60_000 });
  if (patched.code !== 0) return patched.code;
  // The push header says the push comes from here (push-header.cjs). Asked first, because production may refuse a push without it.
  const load = (file: string) => `--require="${join(PKG, "scripts", file)}"`;
  const marked = await run(["node", "-e", "process.exit(fetch.marksPushes ? 0 : 1)"], { cwd: PKG, timeoutMs: 30_000, env: { NODE_OPTIONS: load("push-header.cjs") } });
  if (marked.code !== 0) {
    log("REFUSING to push: packages/convex/scripts/push-header.cjs, which marks the push as coming from this watcher, did not load into node. Nothing was pushed.");
    return marked.code;
  }
  // The filter leaves out files that register no function, as deploy.sh does.
  const NODE_OPTIONS = [process.env.NODE_OPTIONS, load("entry-filter.cjs"), load("push-header.cjs")].filter(Boolean).join(" ");
  const r = await run([join(PKG, "node_modules", ".bin", "convex"), "dev", "--once", "--typecheck", "disable"], { cwd: PKG, inherit: true, timeoutMs: 15 * 60_000, env: { NODE_OPTIONS } });
  return r.code;
}

/** HEAD and the uncommitted count as the push bundles them: read before the push, recorded after it. */
let atPush: { sha: string; dirty: number } | null = null;

async function diff(): Promise<PushChanges | null> {
  const head = await run(["git", "rev-parse", "HEAD"], { cwd: ROOT, timeoutMs: 10_000 });
  atPush = head.code === 0 && head.stdout.trim() ? { sha: head.stdout.trim(), dirty: await uncommittedCount() } : null;
  // The summary (and each drop's adder) prints on stderr, straight into this pane.
  const r = spawn("bun", [join(PKG, "scripts", "prod-diff.ts"), "--json"], { cwd: PKG, stdio: ["ignore", "pipe", "inherit"], env: process.env });
  let stdout = "";
  r.stdout?.on("data", (d) => { stdout += d; });
  const code = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => r.kill("SIGTERM"), 3 * 60_000);
    r.on("error", () => { clearTimeout(timer); resolve(127); });
    r.on("close", (c) => { clearTimeout(timer); resolve(c ?? 1); });
  });
  if (code !== 0) {
    log("Could not read what this push changes on prod.");
    return null;
  }
  try {
    const { adds, drops, read_at } = JSON.parse(stdout);
    return { adds, drops, ...(typeof read_at === "number" ? { read_at } : {}) };
  } catch {
    return null;
  }
}

/** Uncommitted files under what the backend bundles: the count deploy.sh records. */
async function uncommittedCount(): Promise<number> {
  const r = await run(["git", "status", "--porcelain", "--", "packages/convex/convex", "packages/shared", "platform/packages"], { cwd: ROOT, timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout.split("\n").filter((l) => l.trim()).length : 0;
}

/** The `cast ship mark` that records a watcher push, or null when this cast
 *  can't say the push came from the watcher (no `--via`): a plain mark would
 *  read as a deploy, finishing and superseding the line's deploys and firing
 *  deploy triggers on every save. */
export function watcherMarkArgs(markHelp: string, sha: string, dirty: number, changesFile?: string): string[] | null {
  if (!markHelp.includes("--changes")) return null;
  return ["cast", "ship", "mark", "--surface", "backend", "--sha", sha, "--via", "dev watcher",
    ...(dirty > 0 ? ["--dirty", String(dirty)] : []), ...(changesFile ? ["--changes", changesFile] : [])];
}

let markHelp: string | null = null;

async function record(changes: PushChanges | null): Promise<void> {
  try {
    if (markHelp === null) {
      const help = await run(["cast", "ship", "mark", "--help"], { cwd: ROOT, timeoutMs: 15_000 });
      // Only a real answer is kept: a slow or missing cast is asked again at the next push.
      if (help.code !== 0) return log("Push not recorded: `cast ship mark --help` did not answer (cast missing or busy); the push itself went out.");
      markHelp = help.stdout;
    }
    if (!watcherMarkArgs(markHelp, "", 0)) return log("Push not recorded: this cast is older than `cast ship mark --via`; update cast to record watcher pushes.");
    if (!atPush) return log("Push not recorded: no HEAD commit.");
    const { sha, dirty } = atPush;
    const dir = changes ? mkdtempSync(join(tmpdir(), "convex-push-")) : null;
    try {
      if (dir) writeFileSync(join(dir, "changes.json"), JSON.stringify(changes));
      const r = await run(watcherMarkArgs(markHelp, sha, dirty, dir ? join(dir, "changes.json") : undefined)!, { cwd: ROOT, timeoutMs: 30_000 });
      log(r.code === 0 ? `Recorded this push${dirty ? ` (${dirty} uncommitted file${dirty === 1 ? "" : "s"})` : ""}.` : "Push not recorded (cast missing, logged out or offline); the push itself went out.");
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    log(`Push not recorded: ${(e as Error)?.message ?? e}`);
  }
}

function tailLogs(): void {
  // `convex dev` used to stream function logs into this pane; keep that.
  const child = spawn(join(PKG, "node_modules", ".bin", "convex"), ["logs"], { cwd: PKG, stdio: "inherit", env: process.env });
  child.on("close", () => setTimeout(tailLogs, 5_000));
}

async function main(): Promise<void> {
  if (!existsSync(FUNCTIONS)) throw new Error(`no functions directory at ${FUNCTIONS}`);
  const remote = await baseRemote();
  const gate = new Gate({ now: Date.now, treeIsFresh: treeIsFreshAgainst(remote), base: `${remote}/main`, signature, typecheck, push, diff, refusal: async () => pushRefusal(), record, log });
  for (const source of SOURCES) {
    if (!existsSync(source.dir)) continue;
    watch(source.dir, { recursive: true }, (_event, filename) => {
      const rel = filename == null ? undefined : source.prefix + String(filename).split(sep).join("/");
      if (rel === undefined || shipsToProd(rel)) gate.onChange(rel);
    });
  }
  log(`Watching ${SOURCES.map((s) => relative(ROOT, s.dir)).join(", ")}: a push waits ${QUIET_MS / 1000}s of quiet, a tree not behind ${remote}/main and a green typecheck.`);
  tailLogs();
  for (;;) {
    await gate.tick();
    await new Promise((r) => setTimeout(r, 500));
  }
}

if (import.meta.main) main().catch((e) => { console.error(e); process.exit(1); });
