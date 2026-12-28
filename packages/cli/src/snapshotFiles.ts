/**
 * Which files a snapshot of a checkout carries: one rule for every route that
 * takes one (wipSnapshot.ts here and its shell twin on a host, treeSnapshot.ts,
 * the push of a chain, and the merges a move makes from snapshots).
 *
 * Environment files, keys and credential stores go by name. Whether git
 * ignores one, tracks it or has never heard of it, a snapshot holds what its
 * commit holds: nothing for a file the commit lacks, and the committed version
 * of one it tracks, never the copy on disk. A route that hands work to another
 * place names what it held back (heldBack).
 *
 * The rule reads names alone. A secret under an ordinary name, a held file
 * renamed to one included, is knownValuesInPush's to find.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CREDENTIAL_NAME_PATTERNS } from "./secretPatterns.js";
import { git, gitTry } from "./wipSnapshot.js";
import { execFileSync } from "./proc.js";

const STAGES = ["local", "production", "prod", "development", "dev", "staging", "test", "preview", "bak"];
// Endings by name rather than `*.env.*`, which would hold a source file such as vite.env.d.ts.
const HELD_NAMES: readonly string[] = [
  ...CREDENTIAL_NAME_PATTERNS, "*.der", "google_accounts.json",
  "*.env", ...STAGES.flatMap((s) => [`*.env.${s}`, `env.${s}`]), ".dev.vars*", ".flaskenv", "local.settings.json",
  "service-account*.json", "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml", ".secrets",
];
const HELD_RE = new RegExp(`(?:^|/)(?:${HELD_NAMES.map((n) => n.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})(?:/|$)`, "i");

/** Is `rel`, or a folder on its way, named like a file a snapshot never takes from the disk? */
export const isHeldPath = (rel: string): boolean => HELD_RE.test(rel);

/** The same rule as git pathspecs, for the whole checkout whatever folder git runs in. */
export function heldSpecs(opts: { exclude?: boolean } = {}): string[] {
  const magic = `:(top,${opts.exclude ? "exclude," : ""}icase,glob)`;
  return HELD_NAMES.flatMap((n) => [`${magic}**/${n}`, `${magic}**/${n}/**`]);
}

/** One path where the index differs from a tree. Absent on a side: mode 000000. Unmerged: `mode` is 000000 too. */
export interface IndexChange { path: string; treeMode: string; treeSha: string; mode: string }

/** Where the index in `env` differs from `tree`, a rename as its two halves. */
export async function indexChanges(top: string, tree: string, env: NodeJS.ProcessEnv, specs: readonly string[] = []): Promise<IndexChange[]> {
  const raw = (await git(top, ["diff-index", "--cached", "--no-renames", "--no-abbrev", "--ignore-submodules=none", "--raw", "-z", tree, "--", ...specs], env)).split("\0");
  const out: IndexChange[] = [];
  // Records alternate between a header and the literal path.
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [treeMode, mode, treeSha] = raw[i]!.slice(1).split(" ");
    out.push({ path: raw[i + 1]!, treeMode: treeMode!, treeSha: treeSha!, mode: mode! });
  }
  return out;
}

const ABSENT = "000000";

/** Put the held paths among `changes` (indexChanges) back in the index as the tree has them. */
export async function putBackHeld(top: string, changes: readonly IndexChange[], env: NodeJS.ProcessEnv): Promise<void> {
  const held = changes.filter((c) => isHeldPath(c.path));
  const drop = held.filter((c) => c.treeMode === ABSENT);
  if (drop.length) await git(top, ["update-index", "--force-remove", "-z", "--stdin"], env, drop.map((c) => c.path).join("\0"));
  // Its folder is an ordinary file now: there is no place left to put it back.
  const files = new Set(changes.filter((c) => c.treeMode === ABSENT && !isHeldPath(c.path)).map((c) => c.path));
  const gone = (p: string) => p.split("/").some((_, i, parts) => i > 0 && files.has(parts.slice(0, i).join("/")));
  const back = held.filter((c) => c.treeMode !== ABSENT && !gone(c.path));
  if (back.length) await git(top, ["update-index", "-z", "--index-info"], env, back.map((c) => `${c.treeMode} ${c.treeSha}\t${c.path}\0`).join(""));
}

/** `commit`'s tree with its held paths as `from` has them. */
export async function treeWithHeldOf(cwd: string, commit: string, from: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-held-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    await git(cwd, ["read-tree", commit], env);
    const changes = await indexChanges(cwd, from, env);
    if (!changes.some((c) => isHeldPath(c.path))) return await git(cwd, ["rev-parse", `${commit}^{tree}`]);
    await putBackHeld(cwd, changes, env);
    return await git(cwd, ["write-tree"], env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The files of this checkout a snapshot holds back: a tracked one that differs
 * from its commit, and an untracked one git does not ignore. What git ignores
 * was never the snapshot's to carry and is not named.
 */
export async function heldBack(cwd: string, exclude: readonly string[] = []): Promise<string[]> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const specs = [...heldSpecs(), ...exclude.map((p) => `:(top,exclude)${p}`)];
  const lists = await Promise.all([
    git(top, ["--no-optional-locks", "diff", "--name-only", "--no-renames", "--no-relative", "-z", "HEAD", "--", ...specs]),
    git(top, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...specs]),
  ]);
  return [...new Set(lists.flatMap((l) => l.split("\0")).filter((p) => p && !p.endsWith("/")))].sort();
}

/** heldBack in shell, run at a checkout's root: each file as `<mark><blob id or -> <path>`. */
export function heldBackShell(mark: string, exclude: readonly string[] = []): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const specs = [...heldSpecs(), ...exclude.map((p) => `:(top,exclude)${p}`)].map(q).join(" ");
  return `{ git --no-optional-locks diff --name-only --no-renames --no-relative -z HEAD -- ${specs} && git ls-files -z --others --exclude-standard -- ${specs}; } | tr '\\0' '\\n' | ` +
    `while IFS= read -r f; do case "$f" in */) continue;; esac; printf '%s%s %s\\n' ${q(mark)} "$(git hash-object --no-filters -- "$f" 2>/dev/null || echo -)" "$f"; done`;
}

/** Adds to `left`, as absolute paths, the files a snapshot of `root` held back and no setup copy (`copied`) brought either. */
export async function addHeld(root: string, exclude: readonly string[], copied: readonly string[], left: string[]): Promise<void> {
  for (const rel of await heldBack(root, exclude)) {
    const file = path.join(root, rel);
    if (!copied.includes(rel) && !left.includes(file)) left.push(file);
  }
}

/** The blob id of a file here as it is on disk, or null when it is gone. */
export function blobHere(root: string, rel: string): string | null {
  const file = path.join(root, rel);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  return execFileSync("git", ["-C", root, "hash-object", "--stdin"], { input: st.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file), encoding: "utf-8" }).trim();
}

/** Of the files heldBackShell printed on another machine, those that are not the same here. */
export function heldElsewhere(root: string, out: string, mark: string): string[] {
  return out.split("\n").filter((l) => l.startsWith(mark)).map((l) => l.slice(mark.length)).filter((l) => {
    const [id, ...name] = l.split(" ");
    return blobHere(root, name.join(" ")) !== (id === "-" ? null : id);
  }).map((l) => l.slice(l.indexOf(" ") + 1));
}

/**
 * The held files that commits `tip` reaches, and `not` does not, add or
 * change: a push of `tip` sends them whatever its newest tree holds. A merge
 * counts only for what neither of its sides had. Null when git cannot tell.
 */
export async function heldInCommits(cwd: string, tip: string, not: readonly string[]): Promise<string[] | null> {
  const out = await gitTry(cwd, [
    "-c", "log.showSignature=false", "-c", "log.follow=false", "-c", "log.showRoot=true",
    "log", "-z", "--format=", "--name-only", "--no-renames", "--no-relative", "--full-history", "--diff-filter=ACMRT", "--diff-merges=combined",
    tip, "--not", ...not, "--", ...heldSpecs(),
  ]);
  return out === null ? null : [...new Set(out.split("\0").map((p) => p.trim()).filter(Boolean))].sort();
}
