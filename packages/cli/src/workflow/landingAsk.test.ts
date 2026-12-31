// The last questions before a merge (docs/architecture/changes.md CH10, rules 8, 9 and 12), as `cast line merge` asks
// them. Land's own are in directReview.test.ts and mergeStation.batch.test.ts.
import { expect, test } from "bun:test";
import { runMergeStep, type Exec, type MergeCheck } from "../lineMerge";

const allowed: MergeCheck = { allowed: true, reason: null, on: true, used: 1, limit: 3, role: null, task: null };
/** Every command succeeds, and every commit reads as abc123. */
const plain: Exec = (cmd, args) => ({ status: 0, stdout: args[0] === "rev-parse" ? "abc123\n" : "", stderr: "" });

test("the head that lands is asked about again: a no, a Ship on a commit it is no rebase of, or a branch that moved leaves the merge", async () => {
  const marks: boolean[] = [], given: Array<number | undefined> = [];
  const left = async (answers: (path: string, body: any) => any, exec = plain) => {
    marks.length = given.length = 0;
    const post = async (path: string, body: any) => (path.endsWith("/ask-landing") && (marks.push(body.going), given.push(body.mark)), answers(path, body)) ?? (path.endsWith("/check") ? allowed : { ok: true });
    return (await runMergeStep({ cwd: "/repo", run_id: "run_1", branch: "b", into: "main", post, exec })).outcome;
  };
  expect(await left((path) => (path.endsWith("/ask-landing") ? { refused: "chg-7 was dropped" } : null))).toEqual({ kind: "left", reason: "chg-7 was dropped" });
  const shown = { head_sha: "1".repeat(40), rebases: [] };
  const other = await left((path, body) => (path.endsWith("/check") && body.head_sha ? { ...allowed, authorized: { user_id: "u", why: "ship on card sd-1", shown } } : null));
  expect(other).toMatchObject({ kind: "left", reason: expect.stringContaining(`the Ship covers ${"1".repeat(10)}, and git does not confirm that abc123 is a rebase of it`) });
  expect(marks).toEqual([]);
  // The last question's own yes may rest on a rebase too, whoever started the run: a role's names no card before it.
  const role = await left((path, body) => (path.endsWith("/ask-landing") ? { refused: null, shown: body.going ? shown : null, mark: 41 } : null));
  expect(role).toMatchObject({ kind: "left", reason: expect.stringContaining(`the Ship covers ${"1".repeat(10)}, and git does not confirm`) });
  // Taken back by the mark its own yes gave.
  expect([marks, given]).toEqual([[true, false], [undefined, 41]]);
  let reads = 0;
  const moving: Exec = (cmd, args, cwd, env) => (args.join(" ") === "rev-parse origin/b" && ++reads > 1 ? { status: 0, stdout: "def456\n", stderr: "" } : plain(cmd, args, cwd, env));
  expect(await left((path) => (path.endsWith("/ask-landing") ? { refused: null, mark: 42 } : null), moving)).toEqual({ kind: "left", reason: "b moved to def456 after abc123 was cleared to land" });
  // Nothing went out, so a Drop waits for nothing.
  expect([marks, given]).toEqual([[true, false], [undefined, 42]]);
});
