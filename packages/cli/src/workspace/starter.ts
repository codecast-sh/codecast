// [setup.starter]: a private file a repository never copies into a new
// worktree, and the tracked file that worktree starts from instead.
//
//   [setup.starter]
//   "app/.env" = "app/.env.worktree"
//   "app/.env.local" = ""              # a file with one comment line
//
// Two halves live here.
//
// Never copied. A path counts as a starter path when any manifest at hand
// names it: the input root's, the main checkout's, the tree's own or the one a
// record saved. Every copy list (resolver, copyFiles, cloud and move copies,
// .wt-setup-files) is filtered through `withoutStarters`, and a copied folder
// skips starter paths and links that lead to one (`leadsToStarter`).
//
// Written by one program. `writeStarters` reads each source as a git object
// (the new tree's commit, else HEAD of the main checkout), checks every path,
// then writes. The program is plain JS so a session move can run the same
// checks and writes on a host over ssh (`remoteStarterCommand`).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mainCheckoutOf } from "../mainCheckout.js";
import { spawnSync } from "../proc.js";
import { createRequire } from "node:module";
import { shq } from "../shq.js";
import { MANIFEST_REL_PATH, ManifestError, parseManifest, readManifestFile, refuseStarterInShare } from "./manifest.js";
import { isUnderPath, normalizeStarterPath, starterCompareKey } from "./starterPath.js";
import type { PersistedWorkspaceState } from "./contract.js";
import type { WorkspaceManifest } from "./types.js";

export { normalizeStarterPath, starterCompareKey };

/**
 * Where a cloud start puts the laptop's starter sources for one worktree (`<prefix>/<name>`), a commit
 * holding them at their paths: the host's own checkout may be older. Tried after the tree's own commit.
 */
export const STARTER_SOURCE_REF_PREFIX = "refs/codecast/starter";

/** Private path -> tracked path it starts from ("" = one comment line). */
export type StarterMap = Readonly<Record<string, string>>;

/** A starter that cannot be written safely; nothing was written. */
export class StarterRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StarterRefusal";
  }
}

/** Whether the text at `file` speaks of starters, however broken: also when it cannot be opened, never when nothing or a folder is there. */
function speaksOfStarters(file: string): boolean {
  try {
    return !!fs.statSync(file, { throwIfNoEntry: false })?.isFile() && NAMES_STARTERS.test(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
}
const NAMES_STARTERS = /starter/i;

/**
 * The starter table of the manifest at `root`, or {} when it has none. One that cannot be parsed and never says
 * "starter" names none, so whoever asks goes on as it would without starters; any other that cannot be read throws
 * ManifestError.
 */
export function manifestStartersAt(root: string): Record<string, string> {
  const file = path.join(root, MANIFEST_REL_PATH);
  const read = readManifestFile(file);
  if (read.kind === "read") return { ...(read.manifest.setup.starter ?? {}) };
  if (read.kind === "missing" || !speaksOfStarters(file)) return {};
  try {
    return { ...(parseManifest(file)?.setup.starter ?? {}) };
  } catch (err) {
    throw err instanceof ManifestError ? err : new ManifestError("the workspace manifest cannot be read", file);
  }
}

/**
 * Every starter path any manifest at hand names: the manifests given (a saved
 * record's, a resolved one), and the files at each root and at that root's
 * main checkout. The first to name a path gives its source. Throws
 * ManifestError when one of those files cannot be read.
 */
export function startersAtHand(roots: ReadonlyArray<string | null | undefined>, manifests: ReadonlyArray<WorkspaceManifest | null | undefined> = []): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  const add = (map: StarterMap | undefined) => {
    for (const [rel, source] of Object.entries(map ?? {})) {
      const key = starterCompareKey(rel);
      if (seen.has(key)) continue;
      seen.add(key);
      out[rel] = source;
    }
  };
  for (const m of manifests) add(m?.setup.starter);
  const visited = new Set<string>();
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const dir of [root, mainCheckoutOf(root)]) {
      if (!dir) continue;
      const real = fs.realpathSync(dir);
      if (visited.has(real)) continue;
      visited.add(real);
      add(manifestStartersAt(real));
    }
  }
  return out;
}

/** Whether `rel` is a starter path. */
export function isStarterPath(rel: string, starters: StarterMap): boolean {
  const key = starterCompareKey(rel);
  return Object.keys(starters).some((s) => starterCompareKey(s) === key);
}

/** A copy list without its starter paths, in any spelling. */
export function withoutStarters(entries: readonly string[], starters: StarterMap): string[] {
  if (!Object.keys(starters).length) return [...entries];
  return entries.filter((entry) => !isStarterPath(entry, starters));
}

/**
 * Whether `abs` leads to a starter path under one of `roots`, by any name or link: it is that file, or it is itself a
 * link to a folder that holds one (a link to `app` exposes `app/.env` through the new tree). A real folder never
 * matches: it is walked, and only its starter paths stay out.
 */
export function leadsToStarter(abs: string, roots: ReadonlyArray<string | null | undefined>, starters: StarterMap): boolean {
  const rels = Object.keys(starters);
  if (!rels.length) return false;
  let real: string;
  try { real = fs.realpathSync(abs); } catch { return false; }
  const target = fs.statSync(real, { throwIfNoEntry: false });
  const isLink = !!fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink();
  for (const root of roots) {
    if (!root) continue;
    let realRoot: string;
    try { realRoot = fs.realpathSync(root); } catch { continue; }
    const inside = path.relative(realRoot, real);
    if (!inside.startsWith("..") && !path.isAbsolute(inside) && isStarterPath(inside.split(path.sep).join("/"), starters)) return true;
    for (const rel of rels) {
      const starter = path.join(realRoot, rel);
      const st = fs.statSync(starter, { throwIfNoEntry: false });
      if (st && target && st.dev === target.dev && st.ino === target.ino) return true;
      if (isLink && target?.isDirectory()) {
        // The folder the starter sits in, followed through any link on the way, compared with the link's target.
        let parent = path.dirname(starter);
        try { parent = fs.realpathSync(parent); } catch { /* not there: compared as written */ }
        const holder = path.join(parent, path.basename(starter));
        if (holder.startsWith(`${real}${path.sep}`) || starter.startsWith(`${real}${path.sep}`)) return true;
      }
    }
  }
  return false;
}

/** Whether a path under `fromRoot` stays out of a copy: a starter path, or a link that leads to one. Undefined when none is named. */
export function starterFilter(fromRoot: string, starters: StarterMap): ((abs: string) => boolean) | undefined {
  if (!Object.keys(starters).length) return undefined;
  const roots = [fromRoot, fs.existsSync(fromRoot) ? mainCheckoutOf(fromRoot) : null];
  return (abs) => isStarterPath(path.relative(fromRoot, abs).split(path.sep).join("/"), starters) || leadsToStarter(abs, roots, starters);
}

/** The starter table a resolved manifest carries, with a share entry around one refused. */
export function withStartersAtHand(manifest: WorkspaceManifest, starters: Record<string, string>): WorkspaceManifest {
  if (!Object.keys(starters).length) return manifest;
  refuseStarterInShare(starters, manifest.setup.share);
  return { ...manifest, setup: { ...manifest.setup, copy: withoutStarters(manifest.setup.copy, starters), starter: starters } };
}

// ---------------------------------------------------------------------------
// Sources: git objects, never files on disk
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): { ok: boolean; out: Buffer } {
  const r = spawnSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout as Buffer | null) ?? Buffer.alloc(0) };
}

/** The bytes of `source` in `commit`, null when the commit lacks it. Throws when it is there as anything but a regular file. */
function blobAt(repoDir: string, commit: string, source: string): Buffer | null {
  const listed = git(repoDir, ["ls-tree", "-z", commit, "--", source]);
  if (!listed.ok) return null;
  const line = listed.out.toString("utf-8").split("\0").find(Boolean);
  if (!line) return null;
  const [meta] = line.split("\t");
  const [mode, type, sha] = meta.split(" ");
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
    throw new StarterRefusal(`refused: ${source} in ${commit.slice(0, 10)} is not a regular file (mode ${mode}); a starter is written only from one`);
  }
  const blob = git(repoDir, ["cat-file", "blob", sha]);
  if (!blob.ok) throw new StarterRefusal(`refused: git could not read ${source} from ${commit.slice(0, 10)}`);
  return blob.out;
}

function commitOf(repoDir: string, rev: string): string | null {
  const r = git(repoDir, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]);
  return r.ok ? r.out.toString("utf-8").trim() : null;
}

/** The one comment line a `""` starter holds. */
export function emptyStarterText(rel: string): string {
  return `# ${rel}: this worktree has no copy of its own ([setup.starter] in ${MANIFEST_REL_PATH})\n`;
}

export interface StarterEntry { rel: string; content: Buffer }

export interface StarterSourceOptions {
  /** Commits tried after the tree's own and before the main checkout's HEAD (a cloud start's laptop source). */
  fallbackCommits?: readonly string[];
}

/**
 * Reads a starter's bytes: the tree's own commit, then each fallback, then HEAD of the tree's main checkout (never of
 * the folder a command ran in). A source in none of them throws StarterRefusal, naming it. Asked only for a path that
 * will be written: a regular file already there needs no source.
 */
export function starterSourceReader(tree: string, opts: StarterSourceOptions = {}): (rel: string, source: string) => Buffer {
  const own = commitOf(tree, "HEAD");
  const main = mainCheckoutOf(tree) ?? tree;
  const mainHead = commitOf(main, "HEAD");
  const tries: Array<{ dir: string; commit: string }> = [];
  if (own) tries.push({ dir: tree, commit: own });
  for (const rev of opts.fallbackCommits ?? []) {
    const c = commitOf(tree, rev);
    if (c) tries.push({ dir: tree, commit: c });
  }
  if (mainHead) tries.push({ dir: main, commit: mainHead });
  return (rel, source) => {
    if (!source) return Buffer.from(emptyStarterText(rel));
    for (const t of tries) {
      const content = blobAt(t.dir, t.commit, source);
      if (content) return content;
    }
    throw new StarterRefusal(`${source}, the starter of ${rel}, is in neither ${own ? `the tree's commit ${own.slice(0, 10)}` : "the tree"} nor HEAD of the main checkout ${main}; commit it first`);
  };
}

/** Every starter with its bytes, for a tree where all of them will be written (a clone a move just made). */
export function starterEntries(tree: string, starters: StarterMap, opts: StarterSourceOptions = {}): StarterEntry[] {
  const read = starterSourceReader(tree, opts);
  return Object.entries(starters).map(([rawRel, source]) => {
    const rel = normalizeStarterPath(rawRel);
    return { rel, content: read(rel, source) };
  });
}

/**
 * A commit holding the starter sources this checkout would write from (its own HEAD's, else its main checkout's), at
 * their source paths: what a cloud start pushes to `${STARTER_SOURCE_REF_PREFIX}/<name>` so the host need not have
 * them in its own, possibly older, checkout. Null when there is nothing to send.
 */
export function starterSourceCommit(checkout: string, starters: StarterMap): string | null {
  const entries = new Map<string, { mode: string; sha: string }>();
  const main = mainCheckoutOf(checkout) ?? checkout;
  for (const source of new Set(Object.values(starters).filter(Boolean))) {
    for (const [dir, rev] of [[checkout, "HEAD"], [main, "HEAD"]] as const) {
      const commit = commitOf(dir, rev);
      if (!commit) continue;
      const line = git(dir, ["ls-tree", "-z", commit, "--", source]).out.toString("utf-8").split("\0").find(Boolean);
      const [mode, type, sha] = (line?.split("\t")[0] ?? "").split(" ");
      if (type === "blob" && (mode === "100644" || mode === "100755")) {
        entries.set(source, { mode, sha });
        break;
      }
    }
  }
  if (!entries.size) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-starter-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    const run = (args: string[]) => {
      const r = spawnSync("git", ["-C", checkout, ...args], { env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
      if (r.status !== 0) throw new Error(`git ${args[0]}: ${String(r.stderr).trim().split("\n").pop()}`);
      return String(r.stdout).trim();
    };
    for (const [source, e] of entries) run(["update-index", "--add", "--cacheinfo", `${e.mode},${e.sha},${source}`]);
    const tree = run(["write-tree"]);
    return run(["-c", "user.name=codecast", "-c", "user.email=codecast@localhost", "commit-tree", tree, "-m", "starter sources"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------

/**
 * What kind of tree is being written, which decides how a link or a problem at a starter path is met.
 *  - false: the tree was never ready (made just now, or a start killed halfway): a link is replaced, any problem refuses.
 *  - "leave": a ready or broken tree being attached to or resumed: a link stays, and a problem (a missing source, a
 *    linked parent folder, a folder at the path) is named and skipped. Attach never fails over a starter.
 *  - "refuse": a tree that was ready being healed or deployed: refused for a link, or for a path it would have to write
 *    and cannot. A regular file needs nothing.
 */
export type StarterReady = false | "leave" | "refuse";

export interface StarterWriteRequest {
  tree: string;
  /** `content` (base64) for a path to write; `missing` says why its source could not be read. */
  entries: Array<{ rel: string; content?: string; missing?: string }>;
  ready: StarterReady;
  /** "plan": check every path and say what each needs, writing nothing and refusing nothing. */
  phase?: "plan" | "write";
  /** The workspace name, for the refusal that names `cast ws starter`. */
  name?: string;
}

export interface StarterReport {
  /** Written where nothing was. */
  written: string[];
  /** A link replaced by the starter. */
  replaced: string[];
  /** A regular file already there, kept as it is. */
  kept: string[];
  /** A link left in a ready tree. */
  linked: string[];
  /** Its parent folder is not in this tree. */
  skipped: string[];
  /** Left as it is in a tree being attached to, with why ("rel (why)"). */
  named: string[];
}

/**
 * The checks and writes, as plain JS run with (require, req). Every path is
 * checked before the first write:
 *  1. a parent folder that is a link, or a folder at the path: refused; a missing parent folder: skipped;
 *  2. a regular file stays as it is;
 *  3. a link is replaced in a tree that was never ready, else left or refused (req.ready);
 *  4. the file is written to a temporary file beside it (mode 600, never through a link) and renamed over the path.
 */
export const STARTER_WRITE_PROGRAM = String.raw`
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const tree = fs.realpathSync(req.tree);
const plan = [];
for (const e of req.entries) {
  const parts = e.rel.split("/");
  if (!e.rel || e.rel.startsWith("/") || parts.some((p) => !p || p === "." || p === "..")) throw new Error("refused: " + JSON.stringify(e.rel) + " is not a path inside the tree; nothing was written");
  let at = tree, missing = false, problem = null;
  for (const part of parts.slice(0, -1)) {
    at = path.join(at, part);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) { missing = true; break; }
    if (st.isSymbolicLink()) { problem = e.rel + " is under the link " + path.relative(tree, at); break; }
    if (!st.isDirectory()) { problem = e.rel + " is under " + path.relative(tree, at) + ", which is not a folder"; break; }
  }
  if (problem) { plan.push({ e, act: "problem", why: problem }); continue; }
  if (missing) { plan.push({ e, act: "skipped" }); continue; }
  const st = fs.lstatSync(path.join(tree, e.rel), { throwIfNoEntry: false });
  if (!st) plan.push({ e, act: "written" });
  else if (st.isSymbolicLink()) {
    if (!req.ready) plan.push({ e, act: "replaced" });
    else if (req.ready === "leave") plan.push({ e, act: "linked" });
    else plan.push({ e, act: "problem", why: e.rel + " is a link in a tree that was ready; replace it on purpose with cast ws starter " + (req.name || "<name>") });
  } else if (st.isDirectory()) plan.push({ e, act: "problem", why: e.rel + " is a folder" });
  else if (st.isFile()) plan.push({ e, act: "kept" });
  else plan.push({ e, act: "problem", why: e.rel + " is not a regular file" });
}
if (req.phase === "plan") return plan.map(({ e, act, why }) => ({ rel: e.rel, act, why }));
// A path to write whose source could not be read is a problem like any other.
for (const p of plan) if ((p.act === "written" || p.act === "replaced") && p.e.content === undefined) { p.act = "problem"; p.why = p.e.missing || p.e.rel + " has no source"; }
const report = { written: [], replaced: [], kept: [], linked: [], skipped: [], named: [] };
for (const p of plan) {
  if (p.act !== "problem") continue;
  if (req.ready !== "leave") throw new Error("refused: " + p.why + "; nothing was written");
  report.named.push(p.e.rel + " (" + p.why + ")");
}
const C = fs.constants;
for (const { e, act } of plan) {
  if (act === "problem") continue;
  report[act].push(e.rel);
  if (act !== "written" && act !== "replaced") continue;
  const dest = path.join(tree, e.rel);
  const tmp = path.join(path.dirname(dest), "." + path.basename(dest) + ".starter-" + crypto.randomBytes(6).toString("hex"));
  let fd;
  try {
    fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW || 0), 0o600);
    fs.writeSync(fd, Buffer.from(e.content, "base64"));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, dest);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}
return report;
`;

type StarterProgram = (require: NodeJS.Require, req: StarterWriteRequest) => unknown;
let compiled: StarterProgram | null = null;
const localRequire = createRequire(import.meta.url);

/** Run the writer on this machine. */
export function runStarterProgram(req: StarterWriteRequest & { phase: "plan" }): Array<{ rel: string; act: string; why?: string }>;
export function runStarterProgram(req: StarterWriteRequest): StarterReport;
export function runStarterProgram(req: StarterWriteRequest): unknown {
  compiled ??= new Function("require", "req", STARTER_WRITE_PROGRAM) as StarterProgram;
  try {
    return compiled(localRequire, req);
  } catch (err) {
    throw new StarterRefusal(err instanceof Error ? err.message : String(err));
  }
}

/** The shell command that runs the same writer on a host (bun ships with every host). */
export function remoteStarterCommand(req: StarterWriteRequest, pathExport: string): string {
  const boot = `const r=new Function("require","req",${JSON.stringify(STARTER_WRITE_PROGRAM)})(require,JSON.parse(process.argv[1]));process.stdout.write(JSON.stringify(r))`;
  return `${pathExport}; bun -e ${shq(boot)} -- ${shq(JSON.stringify(req))}`;
}

export function starterRequest(tree: string, entries: StarterEntry[], ready: StarterReady, name?: string): StarterWriteRequest {
  return { tree, entries: entries.map((e) => ({ rel: e.rel, content: e.content.toString("base64") })), ready, ...(name ? { name } : {}) };
}

export interface WriteStartersOptions extends StarterSourceOptions {
  ready: StarterReady;
  name?: string;
}

const EMPTY_REPORT = (): StarterReport => ({ written: [], replaced: [], kept: [], linked: [], skipped: [], named: [] });

/**
 * Write a tree's starters: every path checked, the sources read for the paths that will be written and no others, then
 * the writes, each path checked again. A main checkout never gets one. Throws StarterRefusal before the first write
 * when a path or source is refused, except in a tree being attached to ("leave"), where it is named and skipped.
 */
export function writeStarters(tree: string, starters: StarterMap, opts: WriteStartersOptions): StarterReport {
  if (!Object.keys(starters).length) return EMPTY_REPORT();
  if (!mainCheckoutOf(tree)) return EMPTY_REPORT();
  const sources = new Map(Object.entries(starters).map(([rel, source]) => [normalizeStarterPath(rel), source]));
  const plan = runStarterProgram({ tree, entries: [...sources.keys()].map((rel) => ({ rel })), ready: opts.ready, phase: "plan" });
  const read = starterSourceReader(tree, opts);
  const entries = plan.map(({ rel, act }): StarterWriteRequest["entries"][number] => {
    if (act !== "written" && act !== "replaced") return { rel };
    try {
      return { rel, content: read(rel, sources.get(rel) ?? "").toString("base64") };
    } catch (err) {
      if (!(err instanceof StarterRefusal)) throw err;
      return { rel, missing: err.message };
    }
  });
  return runStarterProgram({ tree, entries, ready: opts.ready, ...(opts.name ? { name: opts.name } : {}) });
}

/**
 * The git options a plain `git worktree add` or checkout of `at` from `root` takes: none, or, where a manifest of the checkout, its
 * main checkout or that commit speaks of starters, no hooks, since a checkout hook could link the private file in.
 */
export function hooklessAdd(root: string, at = "HEAD"): readonly string[] {
  const speaks = [root, mainCheckoutOf(root)].some((dir) => dir && speaksOfStarters(path.join(dir, MANIFEST_REL_PATH)))
    || NAMES_STARTERS.test(git(root, ["show", `${at}:${MANIFEST_REL_PATH}`]).out.toString("utf-8"));
  return speaks ? ["-c", "core.hooksPath=/dev/null"] : [];
}

/**
 * Write a tree's starters from every manifest at hand (the one given, the input root's, the checkout's and its main
 * checkout's) through the one writer. A cloud start's laptop source, pushed beside its seed, is tried after the
 * tree's own commit.
 */
export function treeStarters(manifest: WorkspaceManifest, repoRoot: string, tree: string, name: string, ready: StarterReady, inputRoot?: string): StarterReport {
  let starters: Record<string, string>;
  try {
    starters = startersAtHand([inputRoot, repoRoot, tree], [manifest]);
  } catch (err) {
    // Attaching never fails over a starter: a manifest in the middle of an edit is named, and nothing is written.
    if (ready !== "leave" || !(err instanceof ManifestError)) throw err;
    return { ...EMPTY_REPORT(), named: [`any starter (${err.message})`] };
  }
  return writeStarters(tree, starters, { ready, name, fallbackCommits: [`${STARTER_SOURCE_REF_PREFIX}/${name}`] });
}

/**
 * A repair's starters: a link in a tree that was ready refuses it (cast ws starter replaces it on purpose); in one a
 * start never finished, it is replaced. False when which starters there are cannot be read: the repair then copies no
 * setup file either, says so and goes on.
 */
export function healStarters(repoRoot: string, state: PersistedWorkspaceState, notice: (line: string) => void): boolean {
  if (!fs.existsSync(state.path)) return true;
  try {
    treeStarters(state.manifest, repoRoot, state.path, state.name, state.state === "creating" ? false : "refuse", state.env.CODECAST_WORKSPACE_INPUT_ROOT);
    return true;
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    notice(`which files start from a tracked one here cannot be read, so this repair wrote none and copied no setup files: ${err.message}`);
    return false;
  }
}

/** A plain worktree made just now from `root`'s repository: its starters, from every manifest at hand. */
export function writeNewTreeStarters(tree: string, root: string): StarterReport {
  return writeStarters(tree, startersAtHand([root, tree]), { ready: false });
}

/** The one line acquire prints about a tree's starters, naming paths and never their contents; null when there is nothing to say. */
export function describeStarters(report: StarterReport, opts: { fresh: boolean }): string | null {
  const parts: string[] = [];
  const made = [...report.written, ...report.replaced];
  if (made.length) parts.push(`starter files written: ${made.join(", ")}`);
  if (report.replaced.length) parts.push(`a link replaced at ${report.replaced.join(", ")}`);
  if (opts.fresh && report.kept.length) parts.push(`kept the file already at ${report.kept.join(", ")}`);
  if (report.linked.length) parts.push(`left the link at ${report.linked.join(", ")} (cast ws starter replaces it)`);
  if (report.named.length) parts.push(`not written: ${report.named.join("; ")}`);
  return parts.length ? parts.join("; ") : null;
}

/** Whether the repository at `root` (or its main checkout) names starter files; throws ManifestError when that cannot be told. */
export function hasStarters(root: string): boolean {
  return Object.keys(startersAtHand([root])).length > 0;
}

export { isUnderPath };
