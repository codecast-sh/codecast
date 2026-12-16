import { describe, expect, test } from "bun:test";
import {
  cancelSendsFor,
  claimPendingMessageForDaemon,
  patchPendingMessageStatus,
  performSessionSend,
  retryPendingMessageForUser,
  sendStatusFor,
} from "./pendingMessages";
import { world } from "./sendWorld.testkit";

const SENDER = { to: "jxbob01", from: "jxalice" };

async function sent(body = "please rebase the branch") {
  const w = world({ now: Date.now() });
  const res = await performSessionSend(w.ctx as any, "uAlice" as any, { ...SENDER, body });
  return { ...w, id: res.message_id as any };
}

const cancel = (ctx: any, args: { to?: string; from?: string; ref?: string } = {}) =>
  cancelSendsFor(ctx, "uAlice" as any, { ...SENDER, ...args });

const addSession = (w: any, _id: string, short_id: string, extra: Record<string, unknown> = {}) =>
  w.tables.conversations.push({ _id, user_id: "uBob", team_id: "tA", short_id, session_id: `sess-${short_id}`, is_private: false, status: "active", ...extra });

describe("cast send --cancel", () => {
  test("cancels a queued send and keeps the row", async () => {
    const { ctx, tables, id } = await sent();
    const res = await cancel(ctx);
    expect(res.sends).toEqual([{ ref: String(id).slice(-6), preview: "please rebase the branch", outcome: "cancelled" }]);
    expect(tables.pending_messages.map((r) => r.status)).toEqual(["cancelled"]);
  });

  test("a claim that came first wins: being delivered, never cancelled", async () => {
    const { ctx, tables, id } = await sent();
    expect(await claimPendingMessageForDaemon(ctx, id, "uBob" as any, "devBob")).not.toBeNull();
    expect((await cancel(ctx)).sends[0].outcome).toBe("being_delivered");
    expect(tables.pending_messages[0].status).toBe("pending");
  });

  test("a cancel that came first wins: the daemon gets no claim and cannot revive the row", async () => {
    const { ctx, tables, id } = await sent();
    await cancel(ctx);
    expect(await claimPendingMessageForDaemon(ctx, id, "uBob" as any, "devBob")).toBeNull();
    await patchPendingMessageStatus(ctx, tables.pending_messages[0] as any, { status: "injected" });
    expect(tables.pending_messages[0].status).toBe("cancelled");
  });

  test("an injected or a delivered send is not cancelled", async () => {
    const { ctx, tables, id } = await sent();
    tables.pending_messages[0].status = "injected";
    expect((await cancel(ctx)).sends[0].outcome).toBe("being_delivered");
    tables.pending_messages[0].status = "delivered";
    expect((await cancel(ctx)).sends).toEqual([]);
    expect((await cancel(ctx, { ref: String(id).slice(-6) })).sends[0].outcome).toBe("delivered");
    expect(tables.pending_messages[0].status).toBe("delivered");
  });

  test("touches only this session's own sends", async () => {
    const w = await sent("mine");
    await performSessionSend(w.ctx as any, "uBob" as any, { to: "jxbob01", from: "jxbobpv", body: "another session's" });
    const res = await cancel(w.ctx);
    expect(res.sends.map((s) => s.preview)).toEqual(["mine"]);
    expect(w.tables.pending_messages.map((r) => r.status)).toEqual(["cancelled", "pending"]);
    await expect(cancel(w.ctx, { from: "jxbobpv" })).rejects.toThrow(/not found/);
  });

  test("a ref cancels that one send; an unknown ref is refused", async () => {
    const { ctx, tables } = await sent("first");
    const second = await performSessionSend(ctx as any, "uAlice" as any, { ...SENDER, body: "second" });
    await cancel(ctx, { ref: String(second.message_id).slice(-6) });
    expect(tables.pending_messages.map((r) => r.status)).toEqual(["pending", "cancelled"]);
    await expect(cancel(ctx, { ref: "nope00" })).rejects.toThrow(/No send .*nope00/);
  });

  for (const [name, link] of [
    ["a handoff", (w: any) => { addSession(w, "convNext", "jxnext0", { handed_off_from_conversation_id: "convBob" }); w.tables.conversations.find((c: any) => c._id === "convBob").handed_off_to_conversation_id = "convNext"; }],
    ["a plan handoff", (w: any) => addSession(w, "convNext", "jxnext0", { parent_conversation_id: "convBob", parent_message_uuid: "plan-handoff" })],
    ["a restarted role seat", (w: any) => { addSession(w, "convNext", "jxnext0"); Object.assign(w.tables.pending_messages[0], { conversation_id: "convNext", moved_from_conversation_id: "convBob" }); }],
  ] as const) {
    for (const to of ["jxbob01", "jxnext0"]) {
      test(`after ${name}, the send is found under ${to}`, async () => {
        const w = await sent();
        link(w);
        expect((await sendStatusFor(w.ctx as any, "uAlice" as any, { to, from: "jxalice" })).sends.length).toBe(1);
        expect((await cancel(w.ctx, { to })).sends[0]?.outcome).toBe("cancelled");
      });
    }
  }

  test("a subagent is not a continuation of its parent", async () => {
    const w = await sent();
    addSession(w, "convSub", "jxsub00", { parent_conversation_id: "convBob", is_subagent: true });
    expect((await cancel(w.ctx, { to: "jxsub00" })).sends).toEqual([]);
  });
});

describe("a claim does not hold a send forever", () => {
  test("a held or failed attempt that hands the row back frees it", async () => {
    const { ctx, id } = await sent();
    await claimPendingMessageForDaemon(ctx, id, "uBob" as any, "devBob");
    await retryPendingMessageForUser(ctx, "uBob" as any, "convBob" as any, { messageId: id });
    expect((await cancel(ctx)).sends[0].outcome).toBe("cancelled");
  });

  test("a claim nothing followed up expires", async () => {
    const { ctx, tables } = await sent();
    tables.pending_messages[0].claimed_at = Date.now() - 6 * 60_000;
    expect((await cancel(ctx)).sends[0].outcome).toBe("cancelled");
  });
});
