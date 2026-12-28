/**
 * Old worktrees with leftover work: record what a tree holds, check the record against it, remove the tree, and bring
 * it back on one command.
 *
 * The content rule (worktreeGc.ts) keeps every tree that holds anything main lacks, for good. On a cloud host those are
 * nearly all of them: each a checkout and its installs, several gigabytes, for a few kilobytes of leftovers. When a host
 * turns this on (workspace/treePolicy.ts `archive`), its disk sweep hands over the trees nobody uses, and one unused for
 * `idle_days` goes this way.
 *
 * What is recorded, and where:
 *
 *   refs/codecast/kept/<name>/<stamp>   a commit whose tree is the working files as their raw bytes, and whose parents
 *                                       are HEAD, a commit of the index (what was staged), and every commit only the
 *                                       tree's own reflog still names
 *   ~/.codecast/kept-trees/<id>/        manifest.json, and files/ with whatever must not be in git; 700 and 600
 *
 * No secret goes into the ref. A file git ignores is never put in git, whatever it is: that is what the ignore says.
 * Neither is a changed or untracked file that is named or reads like a credential (secretPatterns.ts, and the shapes
 * transcript redaction knows). Both kinds go to the store, as plain copies. A secret already staged or committed here
 * cannot be taken out without changing the work, so that tree stays. What no pattern knows (a password in prose, in a
 * file git does not ignore) can reach the ref; it is a local ref no plain push, `--all` or `--tags` sends, and a
 * repository whose remote is set to push every ref has no tree archived.
 *
 * Installs and caches are left out: a folder with a known name (REBUILDABLE) only when git ignores it whole.
 *
 * Anything this cannot record or check keeps the tree, with the reason: a half done rebase, a nested repository, a
 * socket, an unreadable file, a lock, too much to copy. Every file is read and hashed here, never taken from git's stat
 * cache; the finished record is read back and compared with the tree; and the comparison runs once more after the tree
 * was renamed into the trash, where a difference puts it back. Then only does its delete start.
 *
 * Known limit: the tree and its git directory move in two renames, one right after the other, and go back the same way. A
 * `git worktree prune` that lands exactly between the two still deletes the git directory. The files then stand without
 * git, tied to no other worktree, and the record stays: `cast ws unarchive <name> --to <folder>` brings all of it back.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { treeGitDir } from "./land/hold.js";
import { MERGED_REF_PREFIX } from "./mergeBack.js";
import { readState, writeState, type PersistedWorkspaceState } from "./workspace/contract.js";
import { readTreeProcesses } from "./workspace/destroyGuard.js";
import { branchTaken, folderIdentity, placeGitDir } from "./workspace/gitDirPlace.js";
import { heldReason } from "./workspace/treePolicy.js";
import { WORKTREES_DIR } from "./workspace/trash.js";
import { withWorktreeAdd } from "./workspace/worktreeAdd.js";
import { releaseTree, type GcVerdict } from "./worktreeGc.js";
import { blobOid, DAY_MS, eachBlob, freeBytes, git, gitStateOf, gitTry, hashFile, lastSignOfUse, lsTree, names, nestedTree, readDisk, stay, type StoredFile, type Survey, surveyTree, Unrecordable } from "./worktreeSurvey.js";

export const KEPT_REF_PREFIX = "refs/codecast/kept/";
export const keptStore = (id = "") => codecastPath("kept-trees", id);

export type Manifest = {
  v: 1; id: string; name: string; repoRoot: string; path: string; branch: string | null; head: string; format: string;
  reason: string; at: string; host: string;
  /** Files kept beside this manifest, over whatever the commit holds at their paths. */
  store: StoredFile[];
  /** Permissions of the changed files the commit holds: git keeps only the executable bit. */
  perms: Record<string, number>;
  emptyDirs: string[];
  /** Installs and caches left out. */
  skipped: string[];
  workspace: PersistedWorkspaceState | null;
};

// ---------------------------------------------------------------------------
// the record
// ---------------------------------------------------------------------------

type Kept = { ref: string; manifest: Manifest };

const IDENT = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((w) => [[`GIT_${w}_NAME`, "codecast"], [`GIT_${w}_EMAIL`, "codecast@localhost"]]));
const storedFile = (id: string, rel: string) => path.join(keptStore(id), "files", rel);
const manifestFile = (id: string) => path.join(keptStore(id), "manifest.json");
const sha256 = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");

async function writeSynced(file: string, body: Buffer | string): Promise<void> {
  const h = await fsp.open(file, "wx", 0o600);
  try { await h.writeFile(body); await h.sync(); } finally { await h.close(); }
}

/** Copy a file into the store under 700 folders, as 600, on disk before this returns. */
async function storeCopy(from: string, to: string): Promise<void> {
  await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  const out = await fsp.open(to, "wx", 0o600);
  try {
    for await (const chunk of fs.createReadStream(from)) await out.writeFile(chunk as Buffer);
    await out.sync();
  } finally { await out.close(); }
}

/** Write the record of a surveyed tree. On any failure nothing of it stays. */
async function writeRecord(repoRoot: string, name: string, tree: string, s: Survey, reason: string, now: Date): Promise<Kept> {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const safe = name.replace(/[^A-Za-z0-9_-]+/g, "-");
  const id = `${stamp}-${safe}-${sha256(tree).slice(0, 8)}`;
  const ref = `${KEPT_REF_PREFIX}${safe}/${stamp}`;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "cast-keep-"));
  let stored = false;
  try {
    await fsp.mkdir(keptStore(), { recursive: true, mode: 0o700 });
    await fsp.mkdir(keptStore(id), { mode: 0o700 });
    stored = true;
    const store: StoredFile[] = [];
    for (const rel of s.toStore) {
      const f = s.files.get(rel)!;
      if (f.mode === "120000") store.push({ ...f, path: rel, link: await fsp.readlink(path.join(tree, rel)) });
      else { await storeCopy(path.join(tree, rel), storedFile(id, rel)); store.push({ ...f, path: rel }); }
    }
    const manifest: Manifest = {
      v: 1, id, name, repoRoot, path: tree, branch: s.branch, head: s.head, format: s.format, reason, at: now.toISOString(), host: os.hostname(),
      store, perms: Object.fromEntries(s.toGit.filter((p) => s.files.get(p)!.mode !== "120000").map((p) => [p, s.files.get(p)!.perm])),
      emptyDirs: s.emptyDirs, skipped: s.skipped, workspace: readState(repoRoot, name),
    };
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeSynced(manifestFile(id), text);

    // Raw bytes, no filters: git must give back exactly what is on disk.
    const plain = s.toGit.filter((p) => s.files.get(p)!.mode !== "120000");
    const made = plain.length ? (await git(tree, ["hash-object", "-w", "--no-filters", "--stdin-paths"], { input: `${plain.join("\n")}\n` })).split("\n") : [];
    plain.forEach((p, i) => { if (made[i] !== s.files.get(p)!.oid) stay(`${p} changed while it was recorded`); });
    for (const p of s.toGit) if (!plain.includes(p)) await git(tree, ["hash-object", "-w", "--stdin"], { input: await fsp.readlink(path.join(tree, p), { encoding: "buffer" }) });
    const env = { GIT_INDEX_FILE: path.join(tmp, "work") };
    await git(tree, ["read-tree", "HEAD"], { env });
    const zero = "0".repeat(s.head.length);
    const lines = [...s.deleted.map((p) => `0 ${zero}\t${p}\0`), ...s.toGit.map((p) => `${s.files.get(p)!.mode} ${s.files.get(p)!.oid}\t${p}\0`)];
    // Deletions first: a file may stand where a folder was.
    await git(tree, ["update-index", "-z", "--index-info"], { env, input: lines.join("") });
    const workTree = await git(tree, ["write-tree"], { env });

    const own = await git(tree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    await fsp.copyFile(own, path.join(tmp, "staged"));
    const stagedTree = await git(tree, ["write-tree"], { env: { GIT_INDEX_FILE: path.join(tmp, "staged") } });
    const stagedCommit = await git(repoRoot, ["commit-tree", stagedTree, "-p", s.head, "-m", `index of kept worktree ${name}`], { env: IDENT });
    const message = [`kept worktree ${name}`, "", `codecast-kept: ${id}`, `codecast-branch: ${s.branch ?? "(detached)"}`, `codecast-manifest: ${sha256(text)}`].join("\n");
    const commit = await git(repoRoot, ["commit-tree", workTree, ...[s.head, stagedCommit, ...s.lost].flatMap((p) => ["-p", p]), "-m", message], { env: IDENT });
    // The empty old value: never over an earlier record.
    await git(repoRoot, ["update-ref", ref, commit, ""]);
    return { ref, manifest };
  } catch (err) {
    // The ref is made last, so one that stands here is an earlier record's, as is a store this call could not make.
    if (stored) await fsp.rm(keptStore(id), { recursive: true, force: true });
    throw err;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

async function dropRecordOf(repoRoot: string, ref: string, id: string): Promise<void> {
  await gitTry(repoRoot, ["update-ref", "-d", ref]);
  await fsp.rm(keptStore(id), { recursive: true, force: true });
}

/** What a record says the tree held, read back from the ref and the store, every kept file's bytes hashed again. */
async function readRecord(repoRoot: string, { ref, manifest }: Kept): Promise<{ files: Map<string, { mode: string; oid: string }>; staged: string }> {
  const files = new Map([...(await lsTree(repoRoot, ref))].filter(([, e]) => e.mode !== "160000").map(([p, e]) => [p, { mode: e.mode, oid: e.oid }]));
  const fromGit = [...files.values()].map((f) => f.oid);
  if (fromGit.length) {
    const answers = (await git(repoRoot, ["cat-file", "--batch-check=%(objecttype)"], { input: `${fromGit.join("\n")}\n` })).split("\n");
    if (answers.length !== fromGit.length || answers.some((t) => t !== "blob")) throw new Error("the record names file content git does not have");
  }
  const parents = (await git(repoRoot, ["rev-parse", `${ref}^@`])).split("\n");
  if (parents[0] !== manifest.head) throw new Error("the record does not stand on the tree's commit");
  // Walks every commit, folder and file no remote has; a missing one fails it.
  await git(repoRoot, ["rev-list", "--objects", "--quiet", ref, "--not", "--remotes"]);
  const added = (await names(repoRoot, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", manifest.head, ref])).filter((p) => files.has(p)).map((p) => files.get(p)!.oid);
  await eachBlob(repoRoot, added, (oid, body) => { if (blobOid(manifest.format, body) !== oid) throw new Error("a recorded file reads back differently from git"); });
  for (const f of manifest.store) {
    if (f.link === undefined) {
      const at = storedFile(manifest.id, f.path);
      const st = await fsp.lstat(at);
      if (!st.isFile() || (st.mode & 0o777) !== 0o600) throw new Error(`the kept copy of ${f.path} is not a private file`);
      if (await hashFile(at, st.size, manifest.format) !== f.oid) throw new Error(`the kept copy of ${f.path} reads back differently`);
    } else if (blobOid(manifest.format, Buffer.from(f.link)) !== f.oid) throw new Error(`the link ${f.path} was not kept exactly`);
    files.set(f.path, { mode: f.mode, oid: f.oid });
  }
  return { files, staged: parents[1] };
}

type Recorded = Map<string, { mode: string; oid: string }>;

/**
 * The first way the tree at `at` differs from its record, or null. `gone`: files the release itself takes out (shared
 * links, what a teardown command removes) may be missing. `added`: which files the record lacks are no difference.
 * `aside`: a folder that is not the tree's, never looked into.
 */
async function difference(at: string, kept: Pick<Kept, "manifest">, recorded: Recorded, { gone = false, added = () => false, aside }: { gone?: boolean; added?: (rel: string) => boolean; aside?: string } = {}): Promise<string | null> {
  const skipped = new Set(kept.manifest.skipped);
  const { files } = await readDisk(at, kept.manifest.format, (rel) => rel === aside || skipped.has(rel));
  for (const [p, f] of files) {
    const r = recorded.get(p);
    if (!r && added(p)) continue;
    if (!r) return `${p} is not in the record`;
    if (r.oid !== f.oid || r.mode !== f.mode) return `${p} differs from the record`;
  }
  const missing = gone ? undefined : [...recorded.keys()].find((p) => !files.has(p));
  return missing ? `${missing} is recorded but gone` : null;
}

/** Write the recorded files `paths` into the tree at `target`, over whatever stands there, with their permissions. */
async function writeFiles(repoRoot: string, target: string, m: Manifest, recorded: Recorded, paths: ReadonlySet<string>): Promise<void> {
  const place = async (rel: string) => {
    const at = path.join(target, rel);
    if (!at.startsWith(`${target}/`)) throw new Error(`the record names a path outside the tree: ${rel}`);
    await fsp.rm(at, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(at), { recursive: true });
    return at;
  };
  const stored = new Set(m.store.map((f) => f.path));
  const byOid = new Map<string, Array<[string, string]>>();
  for (const [p, r] of recorded) if (paths.has(p) && !stored.has(p)) byOid.set(r.oid, [...(byOid.get(r.oid) ?? []), [p, r.mode]]);
  await eachBlob(repoRoot, [...byOid.keys()], async (oid, body) => {
    for (const [p, mode] of byOid.get(oid)!) {
      const at = await place(p);
      if (mode === "120000") { await fsp.symlink(Buffer.from(body), at); continue; }
      await fsp.writeFile(at, body, { flag: "wx" });
      await fsp.chmod(at, m.perms[p] ?? (mode === "100755" ? 0o755 : 0o644));
    }
  });
  for (const f of m.store) {
    if (!paths.has(f.path)) continue;
    const at = await place(f.path);
    if (f.link !== undefined) { await fsp.symlink(f.link, at); continue; }
    await storeCopy(storedFile(m.id, f.path), at);
    await fsp.chmod(at, f.perm);
  }
}

/** Whether nothing stands at `rel` in the tree, and every folder above it is a folder or missing: never a link, which may lead out. */
function isFree(tree: string, rel: string): boolean {
  const parts = rel.split("/");
  for (let n = 1; n <= parts.length; n++) {
    let st: fs.Stats;
    try { st = fs.lstatSync(path.join(tree, ...parts.slice(0, n))); } catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT"; }
    if (n === parts.length || !st.isDirectory()) return false;
  }
  return false;
}

/**
 * After a release that failed: put back what it took out of the tree (its teardown commands ran there), and answer the
 * first recorded file that still is not what was recorded, or null when all of them stand. What stands there now is never written over.
 */
async function putBack(repoRoot: string, tree: string, kept: Kept, recorded: Recorded): Promise<string | null> {
  const m = kept.manifest;
  const skipped = new Set(m.skipped);
  const { files } = await readDisk(tree, m.format, (rel) => skipped.has(rel));
  await writeFiles(repoRoot, tree, m, recorded, new Set([...recorded.keys()].filter((p) => !files.has(p) && isFree(tree, p))));
  for (const d of m.emptyDirs) if (isFree(tree, d)) await fsp.mkdir(path.join(tree, d), { recursive: true });
  return difference(tree, kept, recorded, { added: () => true });
}

// ---------------------------------------------------------------------------
// archive
// ---------------------------------------------------------------------------

/** The log runSetup writes into the tree, of the teardown commands too (workspace/setup.ts). */
const SETUP_LOG_RE = /^\.codecast\/logs\/setup-[^/]+\.log$/;

/**
 * A tree refused for what a whole read of it found is read again only when it was used, the days asked for changed, the
 * room it `needs` is there, or a day passed: a short disk is swept every 30 minutes. Reasons that cost no read are asked anew each time.
 */
const refused = new Map<string, { used: number; idleMs: number; at: number; reason: string; needs?: number }>();

/**
 * How a release that failed is undone. The tree's git directory leaves the repository with it, or `git worktree prune`
 * would delete it: moved whole, and written to on the way back only where another worktree took its name or branch
 * meanwhile. The release also drops a seeded tree's snapshot ref, and its branch when nothing was committed there.
 */
async function undoable(repoRoot: string, tree: string, gitDir: string, s: Survey, state: PersistedWorkspaceState | null) {
  const aside = (trash: string) => path.join(trash, `.codecast-git-${path.basename(gitDir)}`);
  const refs = (await Promise.all([s.branch && `refs/heads/${s.branch}`, state?.startPoint?.startsWith("refs/") && state.startPoint]
    .map(async (ref) => ref ? [ref, await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", ref])] as const : null))).filter((r) => !!r?.[1]);
  const isTree = folderIdentity(tree);
  const isGitDir = folderIdentity(gitDir);
  let taken = false;
  return {
    /** Whether what stands at the tree's place is the tree, and not one made there since. */
    stands: () => folderIdentity(tree) === isTree,
    /** First thing once the tree is renamed: between the two a prune still takes it, and another worktree its name. */
    take: (trash: string): string => {
      if (folderIdentity(gitDir) !== isGitDir) throw new Error("git forgot it as it was moved");
      fs.renameSync(gitDir, aside(trash));
      taken = true;
      return aside(trash);
    },
    giveBack: (trash: string) => {
      if (!taken) return;
      if (fs.existsSync(tree)) throw new Error("another folder stands in its place");
      const common = path.dirname(path.dirname(gitDir));
      // Two worktrees on one branch move it under each other: whoever took it meanwhile keeps it, and this one stands at its commit.
      if (s.branch && branchTaken(common, s.branch)) fs.writeFileSync(path.join(aside(trash), "HEAD"), `${s.head}\n`);
      placeGitDir({ from: aside(trash), common, id: path.basename(gitDir), tree: trash, standsAt: tree });
    },
    /** Put the refs back, then ask git whether the tree is what was surveyed: only then may its record go. */
    whole: async (): Promise<boolean> => {
      const at = treeGitDir(tree);
      if (!at || folderIdentity(at) !== isGitDir) {
        // Its own is gone, and its name may be another worktree's, now or later: never leave the tree working on that one.
        fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${gitDir}.gone\n`);
        return false;
      }
      for (const r of refs) await gitTry(repoRoot, ["update-ref", r![0], r![1]!, ""]); // only where it is gone
      return gitStateOf(at) === s.gitState && await gitTry(tree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) === s.head;
    },
  };
}

/**
 * Record `tree`, check the record, and remove it. `usedNow` is asked last. The branch stays. On any doubt or failure the
 * tree is as it was and no record of it remains; when the tree cannot be shown to be back whole, in git and file by file,
 * the record stays too.
 */
export async function archiveWorktree(o: { repoRoot: string; name: string; tree: string; reason: string; idleMs: number; usedNow: () => Promise<string | null>; log: (m: string) => void }): Promise<GcVerdict> {
  const { repoRoot, name, tree, log } = o;
  const keep = (why: string): GcVerdict => {
    log(`[WORKTREE-ARCHIVE] kept ${name}: ${why}`);
    return { action: "kept", name, path: tree, reason: `${o.reason}; not archived: ${why}` };
  };
  // Never remembered: the next sweep may find it gone.
  const inner = nestedTree(tree);
  if (inner) return keep(`${inner} is a worktree inside it, which has to go first`);
  const state = readState(repoRoot, name);
  const used = lastSignOfUse(tree, state);
  const refuse = (reason: string, needs?: number) => { refused.set(tree, { used, idleMs: o.idleMs, at: Date.now(), reason, needs }); return keep(reason); };

  let read = false;
  const s = await surveyTree(repoRoot, name, tree, {
    idleMs: o.idleMs,
    beforeRead: async () => {
      const b = refused.get(tree);
      if (b && b.used === used && b.idleMs === o.idleMs && Date.now() - b.at < DAY_MS && (b.needs === undefined || await freeBytes() < b.needs)) stay(b.reason);
      read = true;
    },
  });
  if ("stays" in s) return read ? refuse(s.stays, s.needs) : keep(s.stays);
  let kept: Kept | null = null;
  const gitDir = treeGitDir(tree)!;
  const back = await undoable(repoRoot, tree, gitDir, s, state);
  let recorded: Recorded | null = null;
  let begun = false;
  let removed = false;
  const links = sharedLinks(state);
  const tearsDown = !!state?.manifest.teardown?.run?.length;
  try {
    kept = await writeRecord(repoRoot, name, tree, s, o.reason, new Date());
    const held = recorded = (await readRecord(repoRoot, kept)).files;
    const off = await difference(tree, kept, held);
    if (off || gitStateOf(gitDir) !== s.gitState) stay(`it changed while it was recorded (${off ?? "git moved in it"})`);
    // Open files too: a writer that sits elsewhere never shows as a working directory.
    const working = async (at: string) => {
      const procs = await readTreeProcesses([at]);
      if (!procs) stay("which processes work in it could not be read");
      if (procs!.length) stay(`a process works in it: ${procs!.slice(0, 3).map((p) => `pid ${p.pid} (${p.command})`).join(", ")}`);
    };
    await working(tree);
    const using = await o.usedNow();
    if (using) stay(using);
    const ref = kept;
    begun = true;
    await releaseTree(repoRoot, tree, {
      prepare: async (trash) => {
        const taken = back.take(trash);
        const late = await difference(trash, ref, held, { gone: true, aside: path.basename(taken), added: (rel) => tearsDown && SETUP_LOG_RE.test(rel) });
        if (late || gitStateOf(taken) !== s.gitState) stay(`it changed while it was being removed (${late ?? "git moved in it"})`);
        await working(trash);
      },
      undo: back.giveBack,
    });
    removed = true;
    await gitTry(repoRoot, ["update-ref", "-d", `${MERGED_REF_PREFIX}${name}`]);
    refused.delete(tree);
    log(`[WORKTREE-ARCHIVE] archived ${name} (${tree}): ${s.toGit.length + s.deleted.length} change(s) and ${s.lost.length} loose commit(s) at ${kept.ref}, ${s.toStore.length} file(s) in ${keptStore(kept.manifest.id)}; cast ws unarchive ${name} brings it back`);
    return { action: "released", name, path: tree };
  } catch (err) {
    const why = (err as Error).message.split("\n")[0].slice(0, 300);
    // The record goes only once the tree stands and git has it whole. Until then the record may be all there is.
    if (!removed && kept) {
      const stands = back.stands();
      if (stands) for (const l of links) try { if (!fs.existsSync(l.at)) fs.symlinkSync(l.target, l.at); } catch { /* the next acquire links it */ }
      try { if (stands && state) writeState(repoRoot, { ...state, updatedAt: new Date().toISOString() }); } catch (e) { log(`[WORKTREE-ARCHIVE] ${name}: its workspace record could not be written back: ${(e as Error).message}`); }
      // Before the release began nothing of the tree was touched.
      // Its files are put back whatever git answers: the tree that stays is the one someone finds.
      const git = !begun || (stands && await back.whole().catch(() => false)) ? null : "git does not have it as it was";
      const file = !begun || !stands ? null : await putBack(repoRoot, tree, kept, recorded!).catch((e) => (e as Error).message.split("\n")[0].slice(0, 200));
      const lacks = [git, file].filter(Boolean).join("; ");
      if (lacks) return keep(`${why}; it could not be put back whole (${lacks}), so its record stays: cast ws unarchive ${name} --to <folder> (${kept.ref})`);
      try { await dropRecordOf(repoRoot, kept.ref, kept.manifest.id); } catch (e) { log(`[WORKTREE-ARCHIVE] ${name}: its unused record could not be removed: ${(e as Error).message}`); }
    }
    return err instanceof Unrecordable ? keep(why) : refuse(why);
  }
}

/** The shared directory links (workspace.toml `share`) a release takes out before the rename, to put back if it fails. */
function sharedLinks(state: PersistedWorkspaceState | null): Array<{ at: string; target: string }> {
  return (state?.manifest.setup.share ?? []).flatMap((rel) => {
    const at = path.join(state!.path, rel);
    try { return [{ at, target: fs.readlinkSync(at) }]; } catch { return []; }
  });
}

// ---------------------------------------------------------------------------
// list and restore
// ---------------------------------------------------------------------------

export type KeptTree = Kept & { commit: string; missing?: string };

/** The records of a repository, newest first. One whose store is gone or altered says so. */
export async function listKept(repoRoot: string): Promise<KeptTree[]> {
  const out: KeptTree[] = [];
  for (const line of (await git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", KEPT_REF_PREFIX])).split("\n").filter(Boolean)) {
    const [ref, commit] = line.split(" ");
    // One level is the last commit of a copy a run made and removed itself (workspace/ownCopy.ts), no archived tree.
    if (!ref.slice(KEPT_REF_PREFIX.length).includes("/")) continue;
    const body = await git(repoRoot, ["log", "-1", "--format=%B", commit]);
    const field = (k: string) => new RegExp(`^codecast-${k}: (.+)$`, "m").exec(body)?.[1] ?? "";
    const id = field("kept");
    try {
      const text = await fsp.readFile(manifestFile(id), "utf-8");
      if (sha256(text) !== field("manifest")) throw new Error("its manifest was altered");
      out.push({ ref, commit, manifest: JSON.parse(text) as Manifest });
    } catch (err) {
      out.push({ ref, commit, manifest: { id, name: ref.slice(KEPT_REF_PREFIX.length).split("/")[0], at: "" } as Manifest, missing: (err as Error).message });
    }
  }
  return out.sort((a, b) => b.manifest.id.localeCompare(a.manifest.id));
}

/**
 * Bring an archived tree back where it stood, or at `to`: its commit and branch, what was staged, every working file
 * with its permissions, then a full check against the record. The record stays. `which` is a name (its newest record) or an id.
 */
export async function restoreArchived(repoRoot: string, which: string, to?: string): Promise<{ path: string; notes: string[] }> {
  const found = (await listKept(repoRoot)).find((k) => k.manifest.id === which || k.manifest.name === which || k.ref === which);
  if (!found) throw new Error(`no archived worktree "${which}" in ${repoRoot}; cast ws archived lists them`);
  if (found.missing) throw new Error(`${which}: the files kept outside git cannot be read (${found.missing}); the rest is at ${found.ref}`);
  const { manifest: m, ref } = found;
  const recorded = await readRecord(repoRoot, found);
  const notes: string[] = [];
  // A tree that stood inside another goes under the main checkout once that one is gone.
  const parent = m.path.lastIndexOf(`/${WORKTREES_DIR}/`);
  const orphan = !to && parent > 0 && !fs.existsSync(path.join(m.path.slice(0, parent), ".git"));
  if (orphan) notes.push(`the worktree it stood in is gone (${m.path.slice(0, parent)}), so it is under this checkout`);
  const target = path.resolve(to ?? (orphan ? path.join(repoRoot, WORKTREES_DIR, m.name) : m.path));
  if (fs.existsSync(target)) throw new Error(`${target} exists already; pass --to for another place`);
  const held = heldReason(target);
  if (held) throw new Error(`${target}: ${held}`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const noHooks = ["-c", "core.hooksPath=/dev/null"];
  // Forced: git may still list a tree here whose folder is gone, when the removal was cut short. Nothing stands at the target.
  await withWorktreeAdd(repoRoot, () => git(repoRoot, [...noHooks, "worktree", "add", "--force", "--quiet", "--detach", target, m.head]));

  // The checkout is most of it; what git's filters or the leftovers made different is written over it, byte for byte.
  const { files } = await readDisk(target, m.format, () => false);
  for (const p of files.keys()) if (!recorded.files.has(p)) await fsp.rm(path.join(target, p), { recursive: true, force: true });
  const stored = new Set(m.store.map((f) => f.path));
  await writeFiles(repoRoot, target, m, recorded.files, new Set([...recorded.files].filter(([p, r]) => stored.has(p) || files.get(p)?.oid !== r.oid || files.get(p)?.mode !== r.mode).map(([p]) => p)));
  for (const d of m.emptyDirs) await fsp.mkdir(path.join(target, d), { recursive: true });
  await git(target, ["read-tree", recorded.staged]);
  await git(target, ["update-index", "-q", "--refresh"]).catch(() => "");

  if (m.branch) {
    const tip = await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${m.branch}`]);
    const taken = branchTaken(await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), m.branch);
    if (taken || (tip && tip !== m.head)) notes.push(`it is on no branch: ${m.branch} ${taken ? "is checked out elsewhere" : "has moved since"}`);
    else {
      if (!tip) await git(repoRoot, ["branch", "--no-track", m.branch, m.head]);
      await git(target, ["symbolic-ref", "HEAD", `refs/heads/${m.branch}`]);
    }
  }
  const off = await difference(target, found, recorded.files);
  if (off) throw new Error(`${target} is back but does not match its record: ${off}. The record stays at ${ref}`);
  if (m.skipped.length) notes.push(`installs and caches were not kept (${m.skipped.slice(0, 4).join(", ")}${m.skipped.length > 4 ? ` and ${m.skipped.length - 4} more` : ""}): cast ws acquire ${m.name} installs them again`);
  return { path: target, notes };
}
