/** The daemon's pass over the repositories of `cast run`, on made-up ones. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { settleRunRepos } from "./runRepos.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "run-repos-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return r.stdout.trim();
};
const at = (name: string) => path.join(root, "repos", name);
const bare = (name: string) => { fs.mkdirSync(path.join(root, "repos"), { recursive: true }); git(root, "init", "-q", "--bare", at(name)); return at(name); };
const settings = (repo: string) => ["gc.auto", "maintenance.auto", "gc.pruneExpire"].map((k) => git(repo, "config", "--local", "--get-all", k));
const OFF = ["0", "false", "never"];

test("every bare repository gets the three, one that lost one gets it back, and a value set by hand stays", async () => {
  const [seed, untouched, aside] = [bare("host-run-seed-1.git"), bare("app-12345678.git"), bare("app-12345678.git.kept-1")];
  git(untouched, "config", "gc.auto", "500");
  await settleRunRepos(root);
  expect([seed, untouched, aside].map(settings)).toEqual([OFF, ["500", "false", "never"], OFF]);
  git(seed, "config", "--unset", "gc.auto");
  const kept = fs.statSync(path.join(aside, "config")).mtimeMs;
  await settleRunRepos(root);
  expect(settings(seed)).toEqual(OFF);
  expect(fs.statSync(path.join(aside, "config")).mtimeMs).toBe(kept);
});

test("a folder that is no repository changes nothing, in it or in the repository it lies in; no folder is no error", async () => {
  await settleRunRepos(root);
  git(root, "init", "-q");
  fs.mkdirSync(at("half.git"), { recursive: true });
  fs.writeFileSync(at("note"), "");
  const before = fs.readFileSync(path.join(root, ".git", "config"), "utf-8");
  await settleRunRepos(root);
  expect(fs.readFileSync(path.join(root, ".git", "config"), "utf-8")).toBe(before);
  expect(fs.readdirSync(at("half.git"))).toEqual([]);
});
