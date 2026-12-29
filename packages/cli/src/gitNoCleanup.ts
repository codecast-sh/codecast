/**
 * The settings with which git starts none of its own clean-up, and drops no unreferenced object if somebody runs `git gc`:
 * for one command as `-c` (gitFetch.ts), or written into the repositories codecast made itself (switchOffCleanup).
 *
 * Both functions ship as their own source to the host runner (run/hostRunner.ts), so they reference nothing outside their bodies.
 */
export function noCleanup(): string[] {
  return ["gc.auto=0", "maintenance.auto=false", "gc.pruneExpire=never"];
}

/**
 * Writes each of `settings` that a repository's own config lacks into every bare repository lying in `dir`, whoever made it
 * and whatever it is called. One that is there stays as it is, whatever it says. It keeps no note of having been here: the
 * runner of an older cast takes gc.auto out again, so every pass looks afresh. Only config is written.
 */
export async function switchOffCleanup(c: {
  fs: typeof import("node:fs");
  path: typeof import("node:path");
  settings: string[];
  git: (args: string[]) => { ok: boolean; out: string } | Promise<{ ok: boolean; out: string }>;
}, dir: string): Promise<void> {
  const { fs, path, settings, git } = c;
  let entries: import("node:fs").Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const repo = path.join(dir, e.name);
    // Named to git with --git-dir, so a folder that is no repository is never taken for one that lies above it.
    if (!e.isDirectory() || !["HEAD", "objects", "refs"].every((n) => fs.existsSync(path.join(repo, n)))) continue;
    const config = [`--git-dir=${repo}`, "config", "--local"];
    const there = await git([...config, "--list", "--name-only"]);
    if (!there.ok) continue;
    const names = there.out.split("\n").map((n) => n.trim().toLowerCase());
    for (const s of settings) {
      const [key, value] = s.split("=") as [string, string];
      if (!names.includes(key.toLowerCase())) await git([...config, key, value]);
    }
  }
}
