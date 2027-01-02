// A session's change named every file it took, and none it left out: a run listed 5 files where the session changed 6
// and committed the rest unsaid (jx7d9jd, Dec 16). The sixth was written by a python heredoc, and two other changes
// committed that file after the edit, so the edit (which no replay follows) could not be told apart from those
// commits. A file like that, which no other session wrote, is the session's whole; any file the session touched that
// the change still leaves out is named with why (ct-112973).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { recordSessionWrites } from "../land/writeLedger";
import { previewSessionChange } from "./flowChange";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
isolateCodecastDirEachTest("cast-flow-left-out-");

const SESSION = "6f1c2d3e-aaaa-bbbb-cccc-000000000003";
const OTHER = "6f1c2d3e-aaaa-bbbb-cccc-000000000004";
const HOUR = 3_600_000;

let root: string;
const git = (ago: number, ...args: string[]) => {
  const at = new Date(Date.now() - ago).toISOString();
  const r = spawnSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
/** A write a session made in a way no replay follows (the write ledger, as a script's would be), `ago` ms back. */
const wroteBy = (session: string, rels: string[], ago: number) =>
  recordSessionWrites(root, rels.map((r) => path.join(root, r)), { env: { CLAUDE_CODE_SESSION_ID: session }, now: Date.now() - ago });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-left-out-")));
  git(3 * HOUR, "init", "-q", "-b", "main");
  put("lib/script.ts", "1\n2\n3\n");
  put("lib/edited.ts", "a\n");
  git(3 * HOUR, "add", "-A");
  git(3 * HOUR, "commit", "-q", "-m", "base");
  // The session's script rewrites line 2 two hours ago; another change commits a line 4 an hour ago, around it.
  put("lib/script.ts", "1\n2\n3\n4\n");
  git(HOUR, "commit", "-q", "-am", "someone else's change");
  put("lib/script.ts", "1\n2X\n3\n4\n");
  const scriptAt = (Date.now() - 2 * HOUR) / 1000;
  fs.utimesSync(path.join(root, "lib/script.ts"), scriptAt, scriptAt);
  put("lib/edited.ts", "b\n");
  wroteBy(SESSION, ["lib/script.ts"], 2 * HOUR);
  wroteBy(SESSION, ["lib/edited.ts"], 60_000);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("a file the session wrote by script, committed around since", () => {
  test("is the session's whole when no other session wrote it", async () => {
    const change = await previewSessionChange(root, SESSION, null, { fetch: false });
    expect(change.paths).toEqual(["lib/edited.ts", "lib/script.ts"]);
    expect(change.leftOut).toEqual([]);
  });

  test("is named as left out, with why, when another session wrote it too", async () => {
    wroteBy(OTHER, ["lib/script.ts"], 1.5 * HOUR);
    const change = await previewSessionChange(root, SESSION, null, { fetch: false });
    expect(change.paths).toEqual(["lib/edited.ts"]);
    expect(change.leftOut.map((l) => l.path)).toEqual(["lib/script.ts"]);
    expect(change.leftOut[0].why).toContain("its last commit came after this session's last edit of it");
  });
});

describe("a changed file nothing of the session's names", () => {
  const WHY = "no edit or command of this session's is known to have written it";
  /** `root` becomes a linked worktree holding the same uncommitted edits. */
  const inWorktree = () => {
    const main = root;
    root = `${main}-tree`;
    spawnSync("git", ["-C", main, "worktree", "add", "-q", "--detach", root]);
    put("lib/edited.ts", "b\n");
    put("lib/script.ts", "1\n2X\n3\n4\n");
    put("lib/source.ts", "new\n");
    wroteBy(SESSION, ["lib/edited.ts"], 0);
    wroteBy(OTHER, ["lib/script.ts"], 0);
    return main;
  };

  test("is named in the session's own worktree, with the other session that edited it", async () => {
    const main = inWorktree();
    try {
      const change = await previewSessionChange(root, SESSION, null, { fetch: false });
      expect(change.paths).toEqual(["lib/edited.ts"]);
      expect(change.leftOut.map((l) => l.path)).toEqual(["lib/script.ts", "lib/source.ts"]);
      expect(change.leftOut[0].why).toContain(`session ${OTHER.slice(0, 8)} edited it`);
      expect(change.leftOut[1].why).toContain(WHY);
      // A session with nothing credited hears the same.
      await expect(previewSessionChange(root, "6f1c2d3e-aaaa-bbbb-cccc-000000000009", null, { fetch: false })).rejects.toThrow(WHY);
    } finally { fs.rmSync(main, { recursive: true, force: true }); }
  });

  test("is taken when --only names its exact path, as the words offer", async () => {
    const main = inWorktree();
    try {
      const only = ["lib/edited.ts", "lib/source.ts"];
      expect((await previewSessionChange(root, SESSION, only, { fetch: false })).paths).toEqual(only);
    } finally { fs.rmSync(main, { recursive: true, force: true }); }
  });

  test("is not named in a shared checkout, which holds everyone's work", async () => {
    put("lib/source.ts", "new\n");
    expect((await previewSessionChange(root, SESSION, null, { fetch: false })).leftOut).toEqual([]);
  });
});

describe("a file --only leaves out", () => {
  test("is named, with why", async () => {
    const change = await previewSessionChange(root, SESSION, ["lib/edited.ts"], { fetch: false });
    expect(change.paths).toEqual(["lib/edited.ts"]);
    expect(change.leftOut).toEqual([{ path: "lib/script.ts", why: "--only does not name it" }]);
  });
});
