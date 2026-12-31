// A stored message rewritten in place changes its row in the search copy
// (searchMirror.ts) in the same transaction, through the real writers.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { allModules } from "./testModules.testkit";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { performMirrorAdvance } from "./searchMirror";

setDefaultTimeout(60_000);
afterEach(() => { setSystemTime(); });

const START = Date.UTC(2026, 0, 10, 12);
const MINUTE = 60_000;

async function session() {
  setSystemTime(new Date(START));
  const t = convexTest(schema, allModules);
  const user = await t.run((ctx) => ctx.db.insert("users", {}));
  const conversation = await t.run((ctx) => ctx.db.insert("conversations", {
    user_id: user, agent_type: "claude_code", session_id: "s1", started_at: START, updated_at: START,
    message_count: 0, status: "active", is_private: true, skip_title_generation: true,
  } as any)) as Id<"conversations">;
  const as = t.withIdentity({ subject: `${user}|session` });
  const row = { role: "assistant" as const, message_uuid: "m1", timestamp: START };
  return {
    single: (fields: Record<string, unknown>) =>
      as.mutation(api.messages.addMessage, { conversation_id: conversation, ...row, ...fields } as any),
    batch: (fields: Record<string, unknown>) =>
      as.mutation(api.messages.addMessages, { conversation_id: conversation, messages: [{ ...row, ...fields }] } as any),
    /** Move the clock to `ms` after the start and run the copy's walk. */
    walk: async (ms: number) => {
      setSystemTime(new Date(START + ms));
      await t.run((ctx) => performMirrorAdvance(ctx, { now: START + ms }));
    },
    copy: () => t.run((ctx) => ctx.db.query("message_search_recent").collect()),
  };
}

for (const writer of ["single", "batch"] as const) {
  describe(`${writer} write of a stored message`, () => {
    test("rewrites the copy of a settled message and keeps its owner", async () => {
      const s = await session();
      await s[writer]({ content: "the walrus sings" });
      await s.walk(20 * MINUTE);
      const [before] = await s.copy();
      expect(before.content).toBe("the walrus sings");
      await s[writer]({ content: "the otter sings" });
      expect(await s.copy()).toEqual([{ ...before, content: "the otter sings" }]);
    });

    test("replaces text at once even while the message is fresh", async () => {
      const s = await session();
      await s[writer]({ content: "the walrus sings" });
      await s.walk(MINUTE);
      expect(await s.copy()).toHaveLength(1);
      await s[writer]({ content: "the otter sings" });
      expect((await s.copy()).map((r) => r.content)).toEqual(["the otter sings"]);
    });

    test("drops the row once no text is left", async () => {
      const s = await session();
      await s[writer]({ content: "the walrus sings" });
      await s.walk(MINUTE);
      await s[writer]({ content: "  " });
      expect(await s.copy()).toEqual([]);
    });

    test("leaves a fresh message that only grows to the settle walk", async () => {
      const s = await session();
      await s[writer]({ content: "the walrus" });
      await s.walk(MINUTE);
      await s[writer]({ content: "the walrus sings" });
      expect((await s.copy()).map((r) => r.content)).toEqual(["the walrus"]);
      await s.walk(11 * MINUTE);
      expect((await s.copy()).map((r) => r.content)).toEqual(["the walrus sings"]);
    });
  });
}

test("a tool call added to a settled message updates the copy's count", async () => {
  const s = await session();
  await s.batch({ content: "running the walrus check" });
  await s.walk(20 * MINUTE);
  await s.batch({ content: "running the walrus check", tool_calls: [{ id: "c1", name: "Bash", input: "{}" }] });
  expect(await s.copy()).toMatchObject([{ content: "running the walrus check", tool_calls_count: 1 }]);
});
