import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "./proc.js";

/** A bare origin whose main has one commit, and a clone of it (`work`) where the branch `b` is built and pushed. */
export function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), "line-merge-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  for (const [k, v] of [["user.name", "Line Host"], ["user.email", "host@example.com"]]) git(work, "config", k, v);
  const write = (dir: string, file: string, text: string) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
  const commit = (file: string, text: string, message: string, author = "Builder <builder@example.com>") => {
    write(work, file, text);
    git(work, "add", file);
    git(work, "commit", "-q", "--author", author, "-m", message);
    return git(work, "rev-parse", "HEAD");
  };
  commit("a.txt", "one\n", "start");
  git(work, "push", "-q", "origin", "main");
  /** main moved on by someone else: a commit pushed from a second clone. */
  const advanceMain = (file: string, text: string) => {
    const other = join(root, `other-${file.replace(/\W/g, "-")}`);
    git(root, "clone", "-q", origin, other);
    write(other, file, text);
    git(other, "add", file);
    git(other, "-c", "user.name=Teammate", "-c", "user.email=t@example.com", "commit", "-q", "-m", `main: ${file}`);
    git(other, "push", "-q", "origin", "main");
  };
  const log = (ref: string) => git(work, "log", "--format=%s|%an", ref).split("\n");
  return { origin, work, git, commit, advanceMain, log, done: () => rmSync(root, { recursive: true, force: true }) };
}
