import { describe, expect, test } from "bun:test";
import { askCore, withdraw } from "./sessionDecisions";
import { HOST, BOSS, seed, twoOptions } from "./testDecisions";
import { hashToken } from "./apiTokens";

// sd-5438: a card whose asking session finished sat in its person's queue, since only the asker could take it back.
describe("another session of the same person withdraws a card with a reason", () => {
  const TOKEN = "decide-other-token";
  const setup = async () => {
    const out = seed({ api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }] });
    const asked = await askCore(out.ctx, { userId: HOST }, { session_id: "sess-ask", question: "Ship the fix?", options: twoOptions, context_md: "ctx", category: "approach" });
    return { ...out, asked };
  };
  const cancel = (ctx: any, decision_id: string, extra: Record<string, unknown>) => (withdraw as any)._handler(ctx, { api_token: TOKEN, decision_id, ...extra });

  test("without a reason it refuses and says how to withdraw it", async () => {
    const { ctx, tables, asked } = await setup();
    const r = await cancel(ctx, asked.short_id, { session_id: "sess-ask2" });
    expect(r.error).toContain("another session");
    expect(r.error).toContain("--note");
    expect(tables.session_decisions[0].status).toBe("pending");
  });

  test("with a reason it withdraws the card, keeps the reason, and tells the asking session", async () => {
    const { ctx, tables, asked } = await setup();
    const r = await cancel(ctx, asked.short_id, { session_id: "sess-ask2", reason: "The fix merged on GitHub on Dec 1." });
    expect(r.status).toBe("withdrawn");
    expect(tables.session_decisions[0]).toMatchObject({ status: "withdrawn", withdrawn_reason: "The fix merged on GitHub on Dec 1." });
    const told = tables.pending_messages.filter((m: any) => m.conversation_id === "conversations_ask");
    expect(told).toHaveLength(1);
    expect(told[0].content).toContain(`${asked.short_id} ("Ship the fix?") was withdrawn by another session: The fix merged on GitHub on Dec 1.`);
  });

  test("an asking session that was killed is not woken: the line waits for its next turn", async () => {
    const { ctx, tables, asked } = await setup();
    const asker = tables.conversations.find((c: any) => c._id === "conversations_ask");
    asker.inbox_killed_at = Date.now() - 60_000;
    asker.inbox_dismissed_at = asker.inbox_killed_at;
    await cancel(ctx, asked.short_id, { session_id: "sess-ask2", reason: "Merged on GitHub." });
    const told = tables.pending_messages.filter((m: any) => m.conversation_id === "conversations_ask");
    expect(told).toHaveLength(1);
    expect(told[0].status).not.toBe("pending");
    expect(asker.inbox_dismissed_at).toBe(asker.inbox_killed_at);
  });

  test("another person's session cannot withdraw it, reason or not", async () => {
    const { ctx, tables, asked } = await setup();
    tables.api_tokens.push({ _id: "api_tokens_2", user_id: BOSS, token_hash: await hashToken("boss-token") });
    const r = await (withdraw as any)._handler(ctx, { api_token: "boss-token", decision_id: asked.short_id, reason: "stale" });
    expect(r.error).toContain("not your decision");
    expect(tables.session_decisions[0].status).toBe("pending");
  });
});
