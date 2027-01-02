/**
 * Filling a new worktree on macOS without writing what the main checkout already holds.
 *
 * git writes every tracked file of a new worktree afresh: 1.2 GB for Union, nearly all of it bytes that stand
 * unchanged at the same path in the main checkout. 620 such worktrees filled a 3.6 TB disk on Jan 2, 2027. APFS can
 * clone a file instead, and the copy takes no room until one side changes.
 *
 * So the worktree is added empty, the files the main checkout is known to hold unchanged are cloned into it, and an
 * index listing them goes to the same `git reset --hard` that `git worktree add` runs itself. git keeps what the index
 * vouches for and writes everything else, so whatever happens here only decides how much git has left to write.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitRead as git } from "../gitRead.js";

/** Smaller files are two thirds of Union's tree and 3% of its bytes, and git writes one as fast as a clone is made. */
const MIN_BYTES = 8192n;
/** Attributes that make git write something other than the stored bytes. Line endings are judged by `eol` and by size. */
const REWRITES = ["filter", "ident", "working-tree-encoding"];
/** What a clone answers where no file can be cloned: another volume, a file system without clones, a full disk. */
const NO_CLONES = new Set(["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "ENOSPC", "EDQUOT"]);
/** One file in `git ls-files -s --debug -z`: what git recorded of it when it last knew the file unchanged. */
const INDEXED = /(\d+) ([0-9a-f]+) 0\t([^\0]+)\0 {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n {2}dev: \d+\tino: (\d+)\n {2}uid: \d+\tgid: \d+\n {2}size: (\d+)\t/g;

const u32 = (n: bigint) => Number(n & 0xffffffffn);
const ns = (seconds: string, nanos: string) => BigInt(seconds) * 1_000_000_000n + BigInt(nanos);

/** A file as the main checkout's index recorded it. */
type Held = { file: string; mode: string; oid: string; ctime: bigint; mtime: bigint; ino: number; size: bigint };

/** Under this many bytes to clone, git's plain checkout is the quicker one. Tests lower it. */
export const worthCloning = { bytes: 32 * 1024 * 1024 };

/** Whether the repository's settings let a worktree be filled this way. `config` is `git config --list -z`. */
export function canFill(config: string): boolean {
  const settings = config.split("\0").map((entry) => { const at = entry.indexOf("\n"); return at < 0 ? [entry, "true"] as const : [entry.slice(0, at), entry.slice(at + 1).toLowerCase()] as const; });
  const last = (key: string) => settings.filter(([k]) => k === key).pop()?.[1] ?? "";
  // Line endings rewritten on checkout, or hooks kept in the settings, which only git itself knows how to run.
  return !["true", "yes", "on", "1"].includes(last("core.autocrlf")) && last("core.eol") !== "crlf" && !settings.some(([k]) => k.startsWith("hook."));
}

/** The files the checkout `main` may lend a new worktree, from its index at `mainIndex`; none where that is not worth doing or not possible. */
export async function heldFiles(main: string, mainIndex: string): Promise<Held[]> {
  if (process.platform !== "darwin") return [];
  // Read before the index is: an entry as new as its index may have been edited in the same instant.
  const indexedAt = fs.statSync(mainIndex, { bigint: true }).mtimeNs;
  const held = [...(await git(main, ["ls-files", "-s", "--debug", "-z"])).matchAll(INDEXED)].flatMap((m): Held[] => {
    const [, mode, oid, file, cs, cn, ms, mn, ino, size] = m as unknown as string[];
    const it = { file: file!, mode: mode!, oid: oid!, ctime: ns(cs!, cn!), mtime: ns(ms!, mn!), ino: Number(ino), size: BigInt(size!) };
    return it.mode.startsWith("100") && it.size >= MIN_BYTES && it.mtime < indexedAt ? [it] : [];
  });
  if (held.reduce((sum, f) => sum + Number(f.size), 0) < worthCloning.bytes) return [];
  return canFill(await git(main, ["config", "--list", "-z"])) ? held : [];
}

/**
 * Clone into `tree`, a worktree added with --no-checkout, each file of its commit that `main` holds unchanged, and write
 * the index that says so to `index`. `held` is what heldFiles listed.
 *
 * Unchanged is git's own test made stricter: the file's inode, size, and change and modification times are all what the
 * main checkout's index recorded, looked at after the clone, so an edit made meanwhile is caught too.
 */
export async function cloneUnchanged(main: string, tree: string, held: Held[], index: string): Promise<void> {
  const { lsTree } = await import("../worktreeSurvey.js");
  const { mapLimit } = await import("../land/scan.js");
  const files = await lsTree(tree, "HEAD");
  const listed = held.filter((f) => { const want = files.get(f.file); return want?.oid === f.oid && want.mode === f.mode; });
  if (!listed.length) return;
  const [attributes, blobs] = await Promise.all([
    git(tree, ["check-attr", "--source=HEAD", "--stdin", "-z", ...REWRITES, "eol"], { input: listed.map((f) => `${f.file}\0`).join("") }),
    git(main, ["cat-file", "--batch-check"], { input: listed.map((f) => `${f.oid}\n`).join(""), env: { GIT_NO_LAZY_FETCH: "1" } }),
  ]);
  const rewritten = new Set<string>();
  const attrs = attributes.split("\0");
  for (let i = 0; i + 2 < attrs.length; i += 3) {
    const value = attrs[i + 2]!;
    if (attrs[i + 1] === "eol" ? value === "crlf" : value !== "unspecified" && value !== "unset") rewritten.add(attrs[i]!);
  }
  // A file checked out with other line endings than are stored differs from its blob in size.
  const sizes = new Map(blobs.split("\n").map((line) => { const [oid, , size] = line.split(" "); return [oid, size] as const; }));
  const same = listed.filter((f) => !rewritten.has(f.file) && sizes.get(f.oid) === String(f.size));

  const umask = process.umask();
  const made = new Set<string>();
  const cloned = new Map<string, fs.BigIntStats>();
  let refused = false;
  await mapLimit(same, 4, async (f) => {
    if (refused) return;
    const from = path.join(main, f.file), to = path.join(tree, f.file);
    const unchanged = async () => {
      const s = await fs.promises.lstat(from, { bigint: true });
      return s.isFile() && s.size === f.size && s.mtimeNs === f.mtime && s.ctimeNs === f.ctime && u32(s.ino) === f.ino;
    };
    try {
      if (!(await unchanged())) return;
      const dir = path.dirname(to);
      if (!made.has(dir)) { await fs.promises.mkdir(dir, { recursive: true }); made.add(dir); }
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE_FORCE);
      if (!(await unchanged())) return;
      const perm = (f.mode === "100755" ? 0o777 : 0o666) & ~umask;
      let s = await fs.promises.lstat(to, { bigint: true });
      if ((Number(s.mode) & 0o7777) !== perm) { await fs.promises.chmod(to, perm); s = await fs.promises.lstat(to, { bigint: true }); }
      cloned.set(f.file, s);
    } catch (err) {
      // One file's trouble leaves that file to git; a disk that takes no clones leaves the rest too.
      if (NO_CLONES.has((err as NodeJS.ErrnoException).code ?? "")) refused = true;
    }
  });
  fs.writeFileSync(index, indexOf([...files.values()], cloned));
}

/**
 * A git index (version 2, gitformat-index(5)) of a commit's files, in the order `git ls-tree -r` lists them. A file in
 * `known` is recorded as it stands on disk, which is how git sees it unchanged; any other has no such record, so git writes it.
 */
function indexOf(files: Array<{ path: string; mode: string; oid: string }>, known: ReadonlyMap<string, fs.BigIntStats>): Buffer {
  const head = Buffer.alloc(12);
  head.write("DIRC");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(files.length, 8);
  const parts = [head];
  for (const f of files) {
    const name = Buffer.from(f.path), oid = Buffer.from(f.oid, "hex");
    const fixed = 40 + oid.length + 2;
    // NUL padded to a multiple of eight, with at least one NUL after the name.
    const entry = Buffer.alloc((fixed + name.length + 8) & ~7);
    const s = known.get(f.path);
    const stat = s ? [s.ctimeNs / 1_000_000_000n, s.ctimeNs % 1_000_000_000n, s.mtimeNs / 1_000_000_000n, s.mtimeNs % 1_000_000_000n, s.dev, s.ino] : [0n, 0n, 0n, 0n, 0n, 0n];
    [...stat.map(u32), parseInt(f.mode, 8), s ? u32(s.uid) : 0, s ? u32(s.gid) : 0, s ? u32(s.size) : 0].forEach((n, i) => entry.writeUInt32BE(n, i * 4));
    oid.copy(entry, 40);
    entry.writeUInt16BE(Math.min(name.length, 0xfff), 40 + oid.length);
    name.copy(entry, fixed);
    parts.push(entry);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash(files[0]?.oid.length === 64 ? "sha256" : "sha1").update(body).digest()]);
}
