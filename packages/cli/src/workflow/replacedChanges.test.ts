// A landed pass lands the writers' own changes it holds whole (docs/architecture/changes.md CH9).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultExec } from "../lineMerge";
import { spawnSync } from "../proc.js";
import { writeFrozenChange, type FrozenChange } from "./flowChangeFile";
import { coveredChanges, tellReplaced } from "./replacedChanges";
import { lineRunDir } from "./runNames";

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "replaced-")));
afterAll(() => fs.rmSync(top, { recursive: true, force: true }));
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-C", top, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const commit = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(top, f), text);
  git("add", "-A");
  git("commit", "-qm", "c");
  return git("rev-parse", "HEAD");
};
const frozen = (id: string, files: Record<string, string>, more: Partial<FrozenChange> = {}) => {
  const worktree = `change-${id}`;
  git("checkout", "-q", "-B", `codecast/${worktree}`, "base");
  commit(files);
  writeFrozenChange(lineRunDir(top, worktree), { source: "session", base: "b", tip: "t", branch: `codecast/${worktree}`, worktree, paths: Object.keys(files), shared: [], held: [], change: id, ...more });
};
const PASS: FrozenChange = { source: "checkout", base: "b", tip: "t", branch: "codecast/change-chg-9", worktree: "change-chg-9", paths: ["a.txt", "b.txt", "c.txt"], shared: [], held: [], change: "chg-9" };
let sha = "";
beforeAll(() => {
  git("init", "-q", "-b", "main");
  commit({ "a.txt": "0\n", "b.txt": "0\n", "c.txt": "0\n", "d.txt": "0\n" });
  git("branch", "base");
  frozen("chg-1", { "a.txt": "one\n" });
  frozen("chg-2", { "b.txt": "their older words\n" });
  frozen("chg-3", { "a.txt": "one\n", "d.txt": "not in the pass\n" });
  frozen("chg-4", { "c.txt": "three\n" }, { source: "branch" });
  frozen("chg-5", { "c.txt": "three\n" });
  git("checkout", "-q", "main");
  sha = commit({ "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" });
});

describe("coveredChanges", () => {
  const at = (landed: FrozenChange | null) => coveredChanges({ top, sha, landed, exec: defaultExec }).sort();
  test("the session changes whose every file the pass carried and landed as they left it", () => {
    expect(at(PASS)).toEqual(["chg-1", "chg-5"]);
  });
  test("only a checkout's pass covers others", () => {
    expect(at({ ...PASS, source: "session" })).toEqual([]);
    expect(at({ ...PASS, change: undefined })).toEqual([]);
    expect(at(null)).toEqual([]);
  });
});

test("tellReplaced says the open ones landed, and one the server does not take stops none of the rest", async () => {
  const posts: Array<[string, any]> = [];
  const logged: string[] = [];
  const say = (rows: Record<string, object>) => tellReplaced({
    top, sha, landed: PASS, exec: defaultExec, log: (l) => logged.push(l),
    post: async (route, body) => { if (route.endsWith("/get")) return rows[body.change]; if (body.change === "chg-5") throw new Error("no answer"); posts.push([route, body]); return {}; },
  });
  await say({ "chg-1": { landed_at: 5 }, "chg-5": { closed_at: 5 } });
  expect([posts, logged]).toEqual([[], []]);
  await say({ "chg-1": {}, "chg-5": {} });
  expect(posts).toEqual([["/cli/code-changes/replaced", { change: "chg-1", by: "chg-9" }]]);
  expect(logged.sort()).toEqual(["chg-1 landed too: chg-9 carried every file of it", "chg-5 could not be marked landed with chg-9: no answer"]);
});
