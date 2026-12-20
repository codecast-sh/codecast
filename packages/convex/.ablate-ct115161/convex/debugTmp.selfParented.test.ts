import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { findSelfParented, unnestSelfParented } from "./debugTmp";

// Kept beside debugTmp.ts's TEMPORARY finder, and deleted with it.
describe("findSelfParented", () => {
  test("findSelfParented pages the whole table and names only rows parented to themselves", async () => {
    const db = await makeFakeDb({ conversations: [
      { _id: "mine", user_id: "u", session_id: "s1" },
      { _id: "mine_child", user_id: "u", session_id: "s2" },
      { _id: "fork_mine", user_id: "u", session_id: "s3" },
      { _id: "other", user_id: "u", session_id: "s4" },
    ] });
    await db.patch("mine_child", { parent_conversation_id: "mine_child", is_subagent: true, cli_flags: "--model x" });
    await db.patch("fork_mine", { parent_conversation_id: "mine" });
    const found: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const r: any = await (findSelfParented as any)._handler({ db }, { cursor, numItems: 2 });
      found.push(...r.found);
      pages++;
      if (r.isDone) break;
      cursor = r.cursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(found).toEqual([expect.objectContaining({ id: "mine_child", has_cli_flags: true, has_subagent_description: false })]);
  });

  test("unnestSelfParented with parentOnly clears the self-link and keeps the person's dismissal and flags", async () => {
    const db = await makeFakeDb({ conversations: [
      { _id: "late", user_id: "u", session_id: "s1", parent_conversation_id: "late", is_subagent: true, inbox_dismissed_at: 5, cli_flags: "--model x" },
      { _id: "born", user_id: "u", session_id: "s2", parent_conversation_id: "born", is_subagent: true, inbox_dismissed_at: 5, cli_flags: "--model x" },
    ] });
    const run = (args: any) => (unnestSelfParented as any)._handler({ db }, args);
    expect((await run({ ids: ["late"], dryRun: false, parentOnly: true })).fixed).toEqual(["late"]);
    expect(await db.get("late")).toMatchObject({ inbox_dismissed_at: 5, cli_flags: "--model x" });
    expect((await db.get("late")).parent_conversation_id).toBeUndefined();
    expect((await db.get("late")).is_subagent).toBeUndefined();
    await run({ ids: ["born"], dryRun: false });
    expect((await db.get("born")).inbox_dismissed_at).toBeUndefined();
    expect((await db.get("born")).cli_flags).toBeUndefined();
  });
});
