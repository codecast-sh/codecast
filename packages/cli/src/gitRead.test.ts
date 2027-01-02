// Which commits a repository holds, asked of a partial clone, as every codecast host's checkout is. Real git.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { commitsHere } from "./gitRead";

let base: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const traces = { GIT_TRACE: "git.trace", GIT_TRACE_PACK_ACCESS: "packs.trace" };
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-read-"))); });
afterEach(() => { for (const k of Object.keys(traces)) delete process.env[k]; fs.rmSync(base, { recursive: true, force: true }); });

test("a commit this partial clone does not hold is answered without a fetch, and without reading the packs through", async () => {
  const there = path.join(base, "there"), here = path.join(base, "here");
  execFileSync("git", ["init", "-q", "-b", "main", there]);
  git(there, "config", "uploadpack.allowFilter", "true");
  for (let i = 0; i < 30; i++) git(there, "commit", "-q", "--allow-empty", "-m", `c${i}`);
  git(there, "tag", "-am", "v1", "v1");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${there}`, here], { stdio: "ignore" });
  const [head, tag, tree] = ["HEAD", "v1", "HEAD^{tree}"].map((r) => git(here, "rev-parse", r));
  git(there, "commit", "-q", "--allow-empty", "-m", "made after the clone");
  const unseen = git(there, "rev-parse", "HEAD");

  for (const [k, f] of Object.entries(traces)) process.env[k] = path.join(base, f);
  expect(await commitsHere(here, [unseen, head, tag, tree, head, "dead".repeat(10)])).toEqual([head]);
  const trace = (f: string) => { try { return fs.readFileSync(path.join(base, f), "utf-8"); } catch { return ""; } };
  expect(trace("git.trace")).toContain("trace: built-in: git");
  expect(trace("git.trace")).not.toContain("fetch");
  // Reading the packs through touches each of the 30 commits.
  expect(trace("packs.trace").split("\n").filter(Boolean).length).toBeLessThan(10);
});
