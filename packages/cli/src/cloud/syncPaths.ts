/**
 * What may be written into a folder from a path another machine named.
 *
 * The laptop runs git in the copy it syncs into, and a `.git` there decides
 * what git runs. So nothing from a host is ever written at a `.git`, above the
 * folder, or through a link on the way. Git makes no tree with such a path,
 * but it takes one that a program made.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** A part of a path that is empty, `.`, `..` or git's own folder, once SYNC_IGNORED_RE's characters are out. */
export const SYNC_UNSAFE_RE = /(?:^|\/)(?:\.{0,2}|\.git|git~1)(?:\/|$)/i;
/** Characters a Mac's file system drops from a name, so `.g<U+200C>it` opens `.git`. */
export const SYNC_IGNORED_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

export const unsafeSyncPath = (rel: string): boolean => SYNC_UNSAFE_RE.test(rel.replace(SYNC_IGNORED_RE, ""));

/** `rel` under `dir` is a link, or is reached through one. */
export function throughLink(dir: string, rel: string): boolean {
  let at = dir;
  return rel.split("/").some((part) => {
    at = path.join(at, part);
    return !!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink();
  });
}

/**
 * Move everything unpacked at `from` into `to`, over what is there. A `.git`
 * at any depth is left out, as it is from every other sync; a folder of `to`
 * that is a link, or a folder where a file should go, stops it before that write.
 */
export async function moveUnpacked(from: string, to: string): Promise<void> {
  for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
    if (unsafeSyncPath(e.name)) continue;
    const src = path.join(from, e.name), dest = path.join(to, e.name);
    const there = await fs.promises.lstat(dest).catch(() => null);
    if (e.isDirectory()) {
      if (there && !there.isDirectory()) throw new Error(`${dest} is ${there.isSymbolicLink() ? "a link" : "a file"} here and a folder on the other machine`);
      if (!there) await fs.promises.mkdir(dest);
      await moveUnpacked(src, dest);
    } else if (e.isFile() || e.isSymbolicLink()) {
      if (there?.isDirectory()) throw new Error(`${dest} is a folder here and a file on the other machine`);
      await fs.promises.rename(src, dest);
    }
  }
}
