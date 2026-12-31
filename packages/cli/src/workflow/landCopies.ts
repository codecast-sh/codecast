// The env files a land place (landPlace.ts) holds: the `[setup] copy` files of the landing's own commit, as the main
// checkout holds them now. The tool keeps a record of each file it put in, with what the file was when it did, and only
// such a file is ever replaced or removed. Anything else at one of those paths (a link, a folder, a file somebody made
// or changed) is somebody's: the place is then left as it is and the next one taken. No link is written through.
// A file the repository starts from a tracked one ([setup.starter], workspace/starter.ts) is never copied: it is written
// from the landing's commit, and is on record like the copies.

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultExec } from "../lineMerge.js";
import { copyFileMode } from "../workspace/copy.js";
import { copyNew, HeldBack, leftOutNames } from "../workspace/leftOut.js";
import { detectProject } from "../workspace/detect.js";
import { MANIFEST_REL_PATH, parseManifest } from "../workspace/manifest.js";
import { mergeManifests } from "../workspace/resolver.js";
import { starterEntries, starterFilter, startersAtHand, withStartersAtHand, writeStarters, type StarterReport } from "../workspace/starter.js";
import type { WorkspaceManifest } from "../workspace/types.js";

/** Each file put in, by its path in the place, and its stamp then; or, from before the write until every file is in,
 *  what was going to be written there. */
type Copies = Record<string, string>;
const WRITING = { file: "writing a file", link: "writing a link" } as const;
/** What is put at a path: a copy of the main checkout's file or link, or a starter's bytes. */
type Source = "file" | "link" | "starter";
const writing = (kind: Source) => WRITING[kind === "link" ? "link" : "file"];

function readCopies(record: string): Copies {
  let text: string;
  try { text = fs.readFileSync(record, "utf-8"); } catch (err: any) { if (err?.code === "ENOENT") return {}; throw err; }
  return JSON.parse(text);
}
function writeCopies(record: string, copies: Copies): void {
  fs.writeFileSync(`${record}.new`, `${JSON.stringify(copies)}\n`);
  fs.renameSync(`${record}.new`, record);
}

const lstat = (file: string): fs.Stats | null => fs.lstatSync(file, { throwIfNoEntry: false }) ?? null;
const kindOf = (s: fs.Stats) => (s.isFile() ? "file" : s.isSymbolicLink() ? "link" : null);
const stampOf = (s: fs.Stats) => `${kindOf(s)} ${s.ino} ${s.size} ${s.mtimeMs}`;
const isAsPut = (s: fs.Stats, stamp: string) => stamp === stampOf(s) || (kindOf(s) !== null && stamp === WRITING[kindOf(s)!]);

/** The first folder on the way to `rel` that is there and is no real folder, so nothing under it is the place's own. */
function badParent(tree: string, rel: string): string | null {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    const s = lstat(path.join(tree, parent));
    if (!s) return null;
    if (!s.isDirectory()) return parent;
  }
  return null;
}

/** The first of the tool's files in the place that is no longer what it put there, in words, or null. */
function changedCopy(tree: string, copies: Copies, except: ReadonlySet<string> = new Set()): string | null {
  for (const [rel, stamp] of Object.entries(copies)) {
    if (except.has(rel)) continue;
    const parent = badParent(tree, rel);
    if (parent) return `${parent} is no longer a folder of its own`;
    const s = lstat(path.join(tree, rel));
    if (s && !isAsPut(s, stamp)) return `${rel} is not as the landing put it there`;
  }
  return null;
}
export function whyCopiesChanged(tree: string, record: string): string | null {
  try { return changedCopy(tree, readCopies(record)); } catch (err) { return `which env files the landing put there cannot be read (${err instanceof Error ? err.message : String(err)})`; }
}

/** The manifest a landing sets its place up by: its commit's. Only the env files a repository without a list of its own
 *  has are looked up in the main checkout, where they are. */
export function landingManifest(repo: string, tree: string): WorkspaceManifest {
  const detected = detectProject(tree);
  if (!fs.existsSync(path.join(tree, ".wt-setup-files"))) detected.setup.copy = [".env", ".env.local"].filter((f) => fs.existsSync(path.join(repo, f)));
  const merged = mergeManifests(detected, parseManifest(path.join(tree, MANIFEST_REL_PATH)));
  return withStartersAtHand(merged, startersAtHand([tree, repo], [merged]));
}

/** A place made just now gets its starters, over a link a checkout hook left at one, and a record that holds them. What
 *  cannot be read is no fault of the place: the landing's setup says it, if it needs one. */
export function firstStarters(repo: string, tree: string, record: string): void {
  writeCopies(record, {});
  let made: StarterReport;
  try { made = writeStarters(tree, landingManifest(repo, tree).setup.starter ?? {}, { ready: false }); } catch { return; }
  const { written, replaced } = made;
  writeCopies(record, Object.fromEntries([...written, ...replaced].map((rel) => [rel, stampOf(fs.lstatSync(path.join(tree, rel)))])));
}

/** Every file the place gets, by its path in both checkouts: a listed folder is each file in it, but for the starters,
 *  which come from the commit wherever their folder is in the place. */
function sourcesOf(manifest: WorkspaceManifest, repo: string, tree: string): Map<string, Source> {
  const found = new Map<string, Source>();
  const starters = manifest.setup.starter ?? {};
  const stays = starterFilter(repo, starters);
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
      const at = `${rel}/${e.name}`;
      if (stays?.(path.join(repo, at))) continue;
      if (e.isDirectory()) walk(at);
      else if (e.isFile()) found.set(at, "file");
      else if (e.isSymbolicLink()) found.set(at, "link");
      else throw new Error(`${at} is neither a file nor a folder`);
    }
  };
  for (const entry of manifest.setup.copy) {
    const rel = path.posix.normalize(entry).replace(/\/+$/, "");
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) throw new Error(`${entry} is no path inside the repository`);
    if (stays?.(path.join(repo, rel))) continue;
    // A link listed itself is followed, as copyFiles does.
    const s = fs.statSync(path.join(repo, rel), { throwIfNoEntry: false });
    if (!s) continue;
    if (s.isDirectory()) walk(rel);
    else if (s.isFile()) found.set(rel, "file");
    else throw new Error(`${rel} is neither a file nor a folder`);
  }
  for (const rel of Object.keys(starters)) if (lstat(path.dirname(path.join(tree, rel)))) found.set(rel, "starter");
  return found;
}

/** Those of `files` the commit itself holds: the commit's stay, whatever the main checkout has. */
function trackedOf(tree: string, files: string[]): Set<string> {
  if (!files.length) return new Set();
  const r = defaultExec("git", ["--literal-pathspecs", "ls-files", "-z", "--", ...files], tree);
  if (r.status !== 0) throw new Error(`git could not say which env files are tracked: ${r.stderr.trim()}`);
  return new Set(r.stdout.split("\0").filter(Boolean));
}

type Plan = { copies: Copies; sources: Map<string, Source>; tracked: Set<string>; blocked: string | null };
function planOf(manifest: WorkspaceManifest, repo: string, tree: string, record: string): Plan {
  const copies = readCopies(record);
  const sources = sourcesOf(manifest, repo, tree);
  const tracked = trackedOf(tree, [...new Set([...Object.keys(copies), ...sources.keys()])]);
  for (const rel of tracked) sources.delete(rel);
  let blocked = changedCopy(tree, copies, tracked);
  for (const rel of blocked ? [] : sources.keys()) {
    const parent = badParent(tree, rel);
    if (parent) blocked = `${parent} is no folder of its own, and ${rel} goes there`;
    else if (!(rel in copies) && lstat(path.join(tree, rel))) blocked = `${rel} is there and is not the landing's copy`;
    if (blocked) break;
  }
  return { copies, sources, tracked, blocked };
}
/** Why the place cannot take this commit's env files without touching something the tool did not put there, or null. A
 *  manifest or a source that cannot be read is no fault of the place: the landing's setup says it, if it needs one. */
export function whyCopiesBlocked(repo: string, tree: string, record: string): string | null {
  try { return planOf(landingManifest(repo, tree), repo, tree, record).blocked; } catch { return null; }
}

/**
 * Make the place's env files those the commit's manifest lists, as the main checkout holds them now. A file of the
 * tool's whose source or entry is gone is removed. Throws when one cannot be written or something else is in its place:
 * a landing never goes on with an old key.
 */
export function syncCopies(manifest: WorkspaceManifest, repo: string, tree: string, record: string): void {
  try {
    const { copies, sources, tracked, blocked } = planOf(manifest, repo, tree, record);
    if (blocked) throw new Error(blocked);
    // Read before anything is dropped, so a source no commit holds changes nothing here.
    const starting = Object.fromEntries(Object.entries(manifest.setup.starter ?? {}).filter(([rel]) => sources.get(rel) === "starter"));
    const starters = new Map(starterEntries(tree, starting).map((e) => [e.rel, e.content]));
    const drop = (rel: string) => { if (lstat(path.join(tree, rel))) fs.unlinkSync(path.join(tree, rel)); };
    for (const rel of Object.keys(copies)) if (!sources.has(rel) && !tracked.has(rel)) drop(rel);
    // On record before the first write, so a landing killed part way still knows every file it made.
    writeCopies(record, Object.fromEntries([...sources].map(([rel, kind]) => [rel, writing(kind)])));
    const put: Copies = {};
    const names = leftOutNames(repo);
    for (const [rel, kind] of sources) {
      const from = path.join(repo, rel), to = path.join(tree, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // Removed and made new, never written through: a link there now would lead the write elsewhere.
      drop(rel);
      if (kind === "starter") fs.writeFileSync(to, starters.get(rel)!, { flag: "wx", mode: 0o600 });
      // Under a leave-out list a link is followed: kept as one it would lead back to the whole file.
      else if (kind === "link" && !names.length) fs.symlinkSync(path.resolve(path.dirname(from), fs.readlinkSync(from)), to);
      else if (kind === "link" && !fs.statSync(from, { throwIfNoEntry: false })?.isFile()) continue;
      else try { copyNew(from, to, rel, names, copyFileMode()); } catch (err) {
        if (!(err instanceof HeldBack)) throw err;
        console.error(err.message);
        continue;
      }
      put[rel] = stampOf(fs.lstatSync(to));
    }
    writeCopies(record, put);
  } catch (err) {
    throw new Error(`the env files of ${path.basename(tree)} could not be brought up to date: ${err instanceof Error ? err.message : String(err)}`);
  }
}
