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
 * A sync between a laptop and a cloud host reads the same names
 * (cloud/syncSide.ts) but keeps the files out of its trees altogether, since
 * its two sides can sit on different commits.
 *
 * The rule reads names alone. A secret under an ordinary name, a held file
 * renamed to one included, is knownValuesInPush's to find. Templates such as
 * .env.example are held too: people do paste a real value into one, and in
 * doubt a file stays. The cost is that a snapshot push waits while an unpushed
 * commit changes one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beyond } from "./remoteNow.js";
import { CREDENTIAL_NAME_PATTERNS } from "./secretPatterns.js";
import { git, gitTry } from "./wipSnapshot.js";
import { execFileSync } from "./proc.js";

const STAGES = ["local", "production", "prod", "development", "dev", "staging", "test", "preview", "bak"];
// Endings by name rather than `*.env.*`, which would hold a source file such as vite.env.d.ts.
/** Also what a cloud start leaves behind when git does not track it, unless the project names it. */
export const HELD_NAMES: readonly string[] = [
  ...CREDENTIAL_NAME_PATTERNS, "*.der", "google_accounts.json",
  "*.env", ...STAGES.flatMap((s) => [`*.env.${s}`, `env.${s}`]), ".dev.vars*", ".flaskenv", "local.settings.json",
  "service-account*.json", "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml", ".secrets",
];
/** Exported for a program that runs on another machine and can import nothing. */
export const HELD_RE = new RegExp(`(?:^|/)(?:${HELD_NAMES.map((n) => n.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})(?:/|$)`, "i");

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

/** `commit`'s tree with its held paths as `from` has them, from any folder of the checkout. */
export async function treeWithHeldOf(folder: string, commit: string, from: string): Promise<string> {
  const cwd = await git(folder, ["rev-parse", "--show-toplevel"]);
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

const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** Shell that sets h and m to the blob id and mode of "$f" on disk: "-" for a file that is gone, "?" for what is no readable file. A link's is stored, as git reads it to compare one. */
export const fileShell = (hash: string, storeLink = true) => `m=0; if [ -L "$f" ]; then m=120000; h=$(readlink -n "$f" | git hash-object ${storeLink ? "-w " : ""}--stdin); elif [ -f "$f" ]; then m=100644; [ ! -x "$f" ] || m=100755; h=$(${hash} -- "$f" 2>/dev/null); ` +
  `elif [ -e "$f" ]; then h=; else h=-; fi; h=\${h:-?}`;

/** heldBack in shell, run at a checkout's root: each file as `<mark><blob id> <mode> <path>` (fileShell). */
export function heldBackShell(mark: string, exclude: readonly string[] = []): string {
  const specs = [...heldSpecs(), ...exclude.map((p) => `:(top,exclude)${p}`)].map(shellQuote).join(" ");
  // Through a file, since a pipe would report the loop's success for a git that failed. A line break in a name
  // travels as \001 and the file as "?": it is named, and never taken for the same.
  return `(l=$(mktemp) && { git --no-optional-locks diff --name-only --no-renames --no-relative -z HEAD -- ${specs} && git ls-files -z --others --exclude-standard -- ${specs}; } > "$l" && tr '\\n\\0' '\\001\\n' < "$l" | ` +
    `while IFS= read -r f; do case "$f" in */) continue;; esac; ${fileShell("git hash-object --no-filters")}; case "$f" in *'${"\x01"}'*) h=?;; esac; printf '%s%s %s %s\\n' ${shellQuote(mark)} "$h" "$m" "$f"; done; s=$?; rm -f "$l"; [ $s = 0 ])`;
}

/** A held file as one side has it. Gone: id "-". */
export interface HeldFile { path: string; now: string; mode: string }
/** One that differs between two commits. */
interface HeldChange extends HeldFile { was: string; wasMode: string }

/** The held files that differ between two commits. */
export async function heldBetween(cwd: string, a: string, b: string): Promise<HeldChange[]> {
  if (a === b) return [];
  const raw = (await git(cwd, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", a, b, "--"])).split("\0");
  const id = (sha: string) => (/^0+$/.test(sha) ? "-" : sha);
  const out: HeldChange[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [wasMode, mode, was, now] = raw[i]!.slice(1).split(" ");
    if (isHeldPath(raw[i + 1]!) && wasMode !== "160000" && mode !== "160000") out.push({ path: raw[i + 1]!, was: id(was!), now: id(now!), mode: mode!, wasMode: wasMode! });
  }
  return out;
}

/**
 * What another checkout's disk holds of the held files that commits change on
 * its way from `at` over `start` (a switch of branch) to `head`. Its snapshot
 * shows them as committed, so only the disk tells. `ask` runs shell at its
 * root, of any length: a commit can bring a thousand such files. `switching`:
 * its own version would stop the switch. `clash`: neither the version the
 * commits start from nor the one they end at. `done`: the text is already as
 * `head` has it, or only the executable bit is, each with the bit the disk has
 * when the commits change it.
 */
export async function heldOnTheWay(cwd: string, way: { at: string; start: string; head: string }, ask: (shell: string) => string): Promise<{ switching: string[]; clash: string[]; done: HeldFile[] }> {
  const first = await heldBetween(cwd, way.at, way.start);
  const then = await heldBetween(cwd, way.start, way.head);
  const paths = [...new Set([...first, ...then].map((c) => c.path))];
  if (!paths.length) return { switching: [], clash: [], done: [] };
  const mark = "@cast-held:";
  // By number, so any name is safe.
  const said = ask([`id() { ${fileShell("git hash-object")}; printf '${mark}%s %s %s\\n' "$1" "$h" "$m"; }`, ...paths.map((p, n) => `f=${shellQuote(p)}; id ${n}`)].join("\n"));
  const disk = new Map(said.split("\n").filter((l) => l.startsWith(mark)).map((l) => l.slice(mark.length).split(" ")).map(([n, now, mode]) => [paths[Number(n)]!, { now: now!, mode: mode! }]));
  if (disk.size !== paths.length) throw new Error("the other checkout did not say which files named like credentials it holds");
  const asWas = (c: HeldChange) => disk.get(c.path)!.now === c.was && (c.was === "-" || disk.get(c.path)!.mode === c.wasMode);
  const switching = first.filter((c) => !asWas(c)).map((c) => c.path);
  for (const c of first) disk.set(c.path, c);
  const clash: string[] = [];
  const done: HeldFile[] = [];
  for (const c of then) {
    const { now, mode } = disk.get(c.path)!;
    // A bit only the disk changed stays as it is.
    if (now === c.now) done.push({ path: c.path, now, mode: c.mode === c.wasMode ? c.mode : mode });
    else if (now === c.was && mode === c.mode && mode !== c.wasMode) done.push({ path: c.path, now, mode });
    else if (!asWas(c)) clash.push(c.path);
  }
  return { switching, clash, done };
}

/** Shell that gives the index in use `files` as they are on disk; `id` is any object id of the repository. */
function heldIndexShell(files: readonly HeldFile[], id: string): string {
  if (!files.length) return ":";
  const lines = files.map((c) => shellQuote(`${c.now === "-" ? "0" : c.mode} ${c.now === "-" ? "0".repeat(id.length) : c.now}\t${c.path}`));
  return `printf '%s\\0' ${lines.join(" ")} | git update-index -z --index-info`;
}

/**
 * Shell that takes a checkout's work tree from tree `from` to tree `to`
 * through a throwaway index refreshed against the disk, so read-tree refuses
 * any file that is no longer what `from` says instead of overwriting it, and
 * leaves every file the two trees agree on alone. `held`: files the disk has
 * otherwise than `from`, and how. The real index stays as it is.
 */
export function retreeShell(from: string, to: string, held: readonly HeldFile[] = []): string {
  return `t=$(mktemp -d) && (export GIT_INDEX_FILE="$t/index"; git read-tree ${shellQuote(from)} && ${heldIndexShell(held, from)} && f=$(git write-tree --missing-ok) && { git update-index -q --refresh >/dev/null; git read-tree -m -u "$f" ${shellQuote(to)}; }); s=$?; rm -rf "$t"; [ $s = 0 ]`;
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
  if (!st || st.isDirectory()) return null;
  return execFileSync("git", ["-C", root, "hash-object", "--stdin"], { input: st.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file), encoding: "utf-8" }).trim();
}

/** The files heldBackShell printed on another machine: the names of those that are not the same here, and those that are. */
export function heldElsewhere(root: string, out: string, mark: string): { differ: string[]; same: HeldFile[] } {
  const all = out.split("\n").filter((l) => l.startsWith(mark)).map((l) => {
    const [now, mode, ...name] = l.slice(mark.length).split(" ");
    return { path: name.join(" "), now: now!, mode: mode! };
  });
  const same = all.filter((f) => blobHere(root, f.path) === (f.now === "-" ? null : f.now));
  return { differ: all.filter((f) => !same.includes(f)).map((f) => f.path), same };
}

/**
 * The held files that commits `tip` reaches, and none of `not` does, add or
 * change: a push of `tip` sends them whatever its newest tree holds. A merge
 * counts only for what neither of its sides had. Null when git cannot tell.
 * The names are matched here: as pathspecs they keep git from skipping
 * unchanged folders, 13 s for 200 commits of this repository instead of 0.3 s.
 */
export async function heldInCommits(cwd: string, tip: string, not: readonly string[]): Promise<string[] | null> {
  const out = await gitTry(cwd, [
    "-c", "log.showSignature=false", "-c", "log.follow=false", "-c", "log.showRoot=true",
    "log", "-z", "--format=", "--name-only", "--no-renames", "--no-relative", "--full-history", "--diff-filter=ACMRT", "--diff-merges=combined",
    "--stdin", "--",
  ], undefined, beyond([tip], not));
  return out === null ? null : [...new Set(out.split("\0").map((p) => p.trim()).filter((p) => p && isHeldPath(p)))].sort();
}
