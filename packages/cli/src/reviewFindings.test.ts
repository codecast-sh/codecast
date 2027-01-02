// The findings a reviewer files with its verdict, on the change, for the readers of the run they were found in.
import { expect, test } from "bun:test";
import * as os from "node:os";
import { fileFindings } from "./reviewFindings.js";

const ON = { task_id: "t9", change_id: "c7", run_id: "r1", conversation_id: "jx7a", cwd: os.tmpdir() };
const NOTE = "high src/a.ts:12 null deref on empty list";
/** A server that knows none of `without`, naming the first it meets. */
const server = (without: string[]) => {
  const asked: any[] = [];
  return { asked, post: async (_route: string, body: any) => {
    asked.push(body);
    const extra = without.find((f) => f in body);
    if (extra) throw new Error(`ArgumentValidationError: Object contains extra field \`${extra}\` that is not in the validator.`);
    return { ok: true };
  } };
};

test("a finding names its change and the run it was found in", async () => {
  const s = server([]);
  expect(await fileFindings(s.post, NOTE, ON)).toEqual({ filed: 1, failed: [] });
  expect(s.asked).toHaveLength(1);
  expect(s.asked[0]).toMatchObject({ task_id: "t9", change_id: "c7", run_id: "r1", conversation_id: "jx7a", line_number: 12 });
});

test.each([[["run_id"], ["change_id", "conversation_id"]], [["run_id", "change_id"], ["conversation_id"]], [["conversation_id", "change_id"], []]])("a server that knows no %p still gets it, with the rest", async (without, kept) => {
  const s = server(without);
  expect(await fileFindings(s.post, NOTE, ON)).toEqual({ filed: 1, failed: [] });
  expect(["change_id", "conversation_id"].filter((f) => f in s.asked.at(-1))).toEqual(kept);
});

test("any other refusal is said, and asked once", async () => {
  let asks = 0;
  const r = await fileFindings(async () => { asks++; throw new Error("That run is not one of chg-7"); }, NOTE, ON);
  expect([r.filed, r.failed.length, asks]).toEqual([0, 1, 1]);
  expect(r.failed[0]).toContain("not one of chg-7");
});
