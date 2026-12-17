// `--only` names the files of a session's change. A literal route path such as app/task/[id].tsx, read only as a
// glob, is a character class that matches nothing, and the file fell out of the change with no word (ct-102457).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { recordSessionWrites, writeLedgerFile } from "../land/writeLedger";
import { freezeSessionChange, previewSessionChange, refreezeSessionChange, writeFrozenChange } from "./flowChange";
import { freezeAndAttribute } from "../land/shipCheckout";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
isolateCodecastDirEachTest("cast-flow-only-");

const SESSION = "6f1c2d3e-aaaa-bbbb-cccc-000000000002";
const FILES = ["app/task/[id].tsx", "app/pr/[owner]/[repo]/[number]/page.tsx", "lib/other.ts"];

let root: string;
const git = (...args: string[]) => {
  // Commits are an hour old, so every write the test makes comes after them.
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const r = spawnSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-only-")));
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "README.md"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  for (const f of FILES) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), "export {};\n");
  }
  recordSessionWrites(root, FILES.map((f) => path.join(root, f)), { env: { CLAUDE_CODE_SESSION_ID: SESSION }, now: Date.now() });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("--only", () => {
  test("a path with brackets names that file, not a character class", async () => {
    const change = await previewSessionChange(root, SESSION, ["app/task/[id].tsx", "app/pr/[owner]/[repo]/[number]/page.tsx"], { fetch: false });
    expect(change.paths).toEqual(["app/pr/[owner]/[repo]/[number]/page.tsx", "app/task/[id].tsx"]);
    expect(change.unmatched).toEqual([]);
  });

  test("a glob still matches, and an entry that names none of the session's files is said", async () => {
    const change = await previewSessionChange(root, SESSION, ["lib/*.ts", "app/nowhere.tsx"], { fetch: false });
    expect(change.paths).toEqual(["lib/other.ts"]);
    expect(change.unmatched).toEqual(["app/nowhere.tsx"]);
  });

  test("a file the session wrote after a fix brief joins the change though the list does not name it", async () => {
    const brief = Date.now();
    fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks/useNew.ts"), "export {};\n");
    recordSessionWrites(root, [path.join(root, "hooks/useNew.ts")], { env: { CLAUDE_CODE_SESSION_ID: SESSION }, now: brief + 1000 });
    const before = await previewSessionChange(root, SESSION, ["app/task/[id].tsx"], { fetch: false });
    expect(before.paths).toEqual(["app/task/[id].tsx"]);
    const after = await previewSessionChange(root, SESSION, ["app/task/[id].tsx"], { fetch: false, wroteSince: brief });
    expect(after.paths).toEqual(["app/task/[id].tsx", "hooks/useNew.ts"]);
  });

  // The stale-copy walk reads each file's recent history with its patches: over a busy shared checkout's every dirty
  // file it ran past 5 minutes, and `cast flow run --session <id> --only <file>` sat there with no run made.
  test("a session's change checks only its own files for stale copies", async () => {
    fs.writeFileSync(path.join(root, "theirs.ts"), "export const v = 1;\n");
    git("add", "theirs.ts");
    git("commit", "-q", "-m", "theirs v1");
    fs.writeFileSync(path.join(root, "theirs.ts"), "export const v = 2;\n");
    git("commit", "-q", "-am", "theirs v2");
    // Nobody's write put the older version back: a stale copy, in no session's change.
    fs.writeFileSync(path.join(root, "theirs.ts"), "export const v = 1;\n");
    const whole = await freezeAndAttribute(root, "HEAD");
    expect([...whole.stale.keys()]).toEqual(["theirs.ts"]);
    const scoped = await freezeAndAttribute(root, "HEAD", undefined, { staleScope: () => new Set(["lib/other.ts"]) });
    expect([...scoped.stale.keys()]).toEqual([]);
    const change = await previewSessionChange(root, SESSION, ["lib/other.ts"], { fetch: false });
    expect(change.paths).toEqual(["lib/other.ts"]);
  });
});

// A session's change frozen again after a fix brief (ct-112387).
describe("a refreeze", () => {
  const runDir = (name: string) => path.join(root, ".git", "cast-line", name);

  // A run of 14 files refroze to the 2 its session had edited last: the others' writes no longer counted.
  test("keeps every file the change held that still differs, though no write of it is read back any more", async () => {
    // A real session carries its conversation id; this one has only its agent session id.
    writeFrozenChange(runDir("change-keep"), { ...(await freezeSessionChange(root, SESSION, { branch: "codecast/keep", worktree: "change-keep", only: ["app/task/[id].tsx", "lib/other.ts"] })), session: SESSION });
    const ledger = writeLedgerFile();
    fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf-8").split("\n").filter((l) => !l.includes("lib/other.ts")).join("\n"));
    expect((await previewSessionChange(root, SESSION, ["app/task/[id].tsx", "lib/other.ts"], { fetch: false })).paths).toEqual(["app/task/[id].tsx"]);
    const { change } = await refreezeSessionChange(root, runDir("change-keep"), null);
    expect(change.paths).toEqual(["app/task/[id].tsx", "lib/other.ts"]);
  });

  // ct-112281 was frozen with no --only; at its fix brief the session edited three files it froze into its own run
  // ct-112322, and the refreeze took all four.
  test("leaves out a file another live run of the same session froze, until that run's worktree is gone", async () => {
    const ours = { ...(await freezeSessionChange(root, SESSION, { branch: "codecast/ours", worktree: "change-ours" })), session: SESSION };
    writeFrozenChange(runDir("change-ours"), ours);
    const brief = Date.now();
    fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks/useNew.ts"), "export {};\n");
    recordSessionWrites(root, [path.join(root, "hooks/useNew.ts")], { env: { CLAUDE_CODE_SESSION_ID: SESSION }, now: brief + 1000 });
    writeFrozenChange(runDir("change-theirs"), { ...ours, branch: "codecast/theirs", worktree: "change-theirs", paths: ["hooks/useNew.ts"] });
    const tree = path.join(root, ".codecast", "worktrees", "change-theirs");
    fs.mkdirSync(tree, { recursive: true });
    const { change } = await refreezeSessionChange(root, runDir("change-ours"), null, { since: brief });
    expect(change.paths).toEqual([...FILES].sort());
    // Left out, but said, naming the run that holds it.
    expect(change.held.map((h) => [h.path, h.why.includes("change-theirs")])).toEqual([["hooks/useNew.ts", true]]);
    // That run is over once its worktree is released: the file is this session's again, written after the brief.
    fs.rmSync(tree, { recursive: true, force: true });
    writeFrozenChange(runDir("change-ours"), ours);
    expect((await refreezeSessionChange(root, runDir("change-ours"), null, { since: brief })).change.paths).toEqual([...FILES, "hooks/useNew.ts"].sort());
  });
});
