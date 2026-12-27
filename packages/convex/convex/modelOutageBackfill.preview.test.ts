import { expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { T0, waits } from "./modelOutageBackfill.testkit";

test("previewing a current ask can neither write nor override other refusals", async () => {
  const w = await waits(0, false);
  const row = () => w.t.run(ctx => ctx.db.get(w.refuted));
  await w.t.run(ctx => ctx.db.insert("messages", {
    conversation_id: w.refuted, role: "assistant", content: "Review of the apricot export finished", timestamp: T0,
  } as any));
  const before = await row();
  const original = globalThis.fetch;
  const key = process.env.ANTHROPIC_API_KEY;
  let calls = 0;
  try {
    process.env.ANTHROPIC_API_KEY = "test-key";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (String(init?.body).includes("apricot export")) calls++;
      return Response.json({ content: [{ type: "text", text: "VERDICT: done\nSUMMARY: Fixed the test" }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as any;
    const preview = async (preview_current?: boolean) => (await w.t.action(internal.modelOutageBackfill.previewChecks, {
      ids: [w.refuted], preview_current,
    })).sessions[0];
    expect((await preview()).left).toBe("current");
    expect((await preview(true)).verdict).toBe("done");
    await expect(w.t.action(internal.idleSummary.settleSilently, {
      conversation_id: w.refuted, run: 1, preview_current: true,
    })).rejects.toThrow("preview");
    expect(await row()).toEqual(before);
    expect(await w.sent()).toHaveLength(0);
    expect(await w.t.run(ctx => ctx.db.system.query("_scheduled_functions").collect())).toHaveLength(0);
    await w.t.run(ctx => ctx.db.patch(w.refuted, { settle_verdict: "done", thread_state_status: "done", thread_state: "Delivered", thread_state_at: Date.now() }));
    expect((await preview(true)).left).toBe("would_chime");
    await w.t.run(ctx => ctx.db.patch(w.refuted, { inbox_killed_at: Date.now() }));
    expect((await preview(true)).left).toBe("killed");
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
  }
});
