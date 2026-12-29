// A partial clone leaves file contents on the server until something reads them, and git then fetches them through
// whatever the folder's config names: an upload program, an ssh command, a credential helper. codeGit.ts lets no read
// do that. This is how such a read still gets its answer: the folder's repository through a git directory of ours,
// with its refs, index and objects and none of its config but the settings below. What git fetches there lands in the
// folder's own objects, as with any partial clone.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** One setting of a folder's config, key as `git config --list` prints it. */
export type GitSetting = [key: string, value: string];

/** Where the contents come from, how files are written on disk, and blame's own settings. None names a program: the attributes file and blame's list are only read. */
const CARRIED = new RegExp("^(" + [
  "core\\.(repositoryformatversion|filemode|ignorecase|precomposeunicode|symlinks|autocrlf|eol|attributesfile|safecrlf|checkstat|trustctime)",
  "extensions\\.(objectformat|refstorage|partialclone)",
  "remote\\..+\\.(url|promisor|partialclonefilter)",
  "blame\\.[a-z]+",
].join("|") + ")$", "is");

export function isPartialClone(folder: GitSetting[]): boolean {
  return folder.some(([key]) => /^(remote\..+\.(promisor|partialclonefilter)|extensions\.partialclone)$/is.test(key));
}

/** The remote that has the contents. */
export function promisor(folder: GitSetting[]): string {
  const key = folder.find(([k]) => /^remote\..+\.(promisor|partialclonefilter)$/is.test(k))?.[0];
  return key ? key.slice("remote.".length, key.lastIndexOf(".")) : "origin";
}

const escaped = (text: string) => text.replace(/[\\"]/g, "\\$&");

function configFile(folder: GitSetting[]): string {
  // No name git reads holds a line break, and none could be written.
  return folder.filter(([key]) => CARRIED.test(key) && !key.includes("\n")).map(([key, value]) => {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    const sub = first === last ? "" : ` "${escaped(key.slice(first + 1, last))}"`;
    return `[${key.slice(0, first)}${sub}]\n\t${key.slice(last + 1)} = "${escaped(value).replace(/\n/g, "\\n")}"\n`;
  }).join("");
}

/**
 * Run `read` with the environment that shows it the repository through a git directory of ours. The remote's address
 * is still the folder's, so git may only use what it lets an address it was not given by a person use
 * (GIT_PROTOCOL_FROM_USER=0): https and ssh, and a local path only where the person's own config allows it.
 */
export async function throughOwnGitDir<T>(
  at: { gitDir: string; commonDir: string; top: string },
  folder: GitSetting[],
  read: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), "codecast-git-"));
  try {
    await fs.writeFile(path.join(own, "config"), configFile(folder));
    // A pipe in the place of one would never end. MERGE_HEAD tells blame the other side of a merge being made.
    for (const name of ["HEAD", "MERGE_HEAD"]) {
      const file = path.join(at.gitDir, name);
      if (await fs.stat(file).then((s) => s.isFile(), () => false)) await fs.copyFile(file, path.join(own, name));
      else if (name === "HEAD") throw new Error("HEAD is not a file");
    }
    for (const name of ["objects", "refs", "packed-refs", "reftable", "info", "shallow"]) {
      const target = path.join(at.commonDir, name);
      if (await fs.stat(target).then(() => true, () => false)) await fs.symlink(target, path.join(own, name));
    }
    return await read({
      GIT_DIR: own,
      GIT_COMMON_DIR: undefined,
      GIT_WORK_TREE: at.top,
      GIT_INDEX_FILE: path.join(at.gitDir, "index"),
      GIT_NO_LAZY_FETCH: undefined,
      GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
      GIT_PROTOCOL_FROM_USER: "0",
    });
  } finally {
    // Links are removed as links: the folder's objects and refs stay.
    await fs.rm(own, { recursive: true, force: true });
  }
}
