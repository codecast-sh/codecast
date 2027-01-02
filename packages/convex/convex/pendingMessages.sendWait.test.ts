import { describe, expect, test } from "bun:test";
import { healAndNotifyStuckMessages, performSessionSend, planStuckSendNotify, STUCK_SEND_NOTIFY_DEADLINE_MS } from "./pendingMessages";
import { sendWaitNoticeBody } from "./sendWaitNotice";
import { world } from "./sendWorld.testkit";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("planStuckSendNotify: a send waiting on a busy, sleeping, offline or stuck target", () => {
  const now = 5_000_000;
  const base = {
    status: "pending",
    created_at: now - (STUCK_SEND_NOTIFY_DEADLINE_MS + 1),
    from_conversation_id: "convAlice" as any,
    from_user_id: "uAlice" as any,
    owner_user_id: "uBob" as any,
  };

  test("under 10 minutes old still skips", () => {
    for (const reach of ["busy", "asleep", "offline", "stuck"] as const) {
      expect(planStuckSendNotify({ ...base, created_at: now - 10 * MINUTE + 1 }, reach, now).kind).toBe("skip");
    }
  });
  test("10 minutes old notifies", () => {
    for (const reach of ["busy", "asleep", "offline", "stuck"] as const) {
      expect(planStuckSendNotify({ ...base, created_at: now - 10 * MINUTE }, reach, now)).toEqual({ kind: "notify", reach });
    }
  });
  test("sender_notified_at gates a second notice", () => {
    for (const reach of ["busy", "asleep", "offline", "stuck"] as const) {
      expect(planStuckSendNotify({ ...base, created_at: now - 10 * MINUTE, sender_notified_at: now - 1 } as any, reach, now).kind).toBe("skip");
    }
  });
  test("the 3-minute rule for gone and terminal is unchanged", () => {
    expect(planStuckSendNotify(base, "gone", now)).toEqual({ kind: "notify", reach: "gone" });
    expect(planStuckSendNotify(base, "terminal", now)).toEqual({ kind: "notify", reach: "terminal" });
  });
});

describe("the notice's text", () => {
  test("says how long it waited, what the target reads as, and where to look", () => {
    const body = sendWaitNoticeBody("jxbob01", "busy", 61 * MINUTE, "hello");
    expect(body).toContain("has waited 61 minutes");
    expect(body).toContain("reads as busy");
    expect(body).toContain("The message is kept and goes in when it can.");
    expect(body).not.toMatch(/queue/i);
    expect(body).toContain("cast send jxbob01 --status");
    expect(body).toContain("> hello");
  });
  test("counts a long wait in hours", () => {
    expect(sendWaitNoticeBody("jxbob01", "offline", 5 * HOUR, "x")).toContain("has waited 5 hours");
  });
});

describe("a send still waiting after 10 minutes", () => {
  const targets = [
    ["offline", { bobLive: false }],
    ["busy", { bobLive: true, bobIdle: false }],
    ["stuck", { bobLive: true, bobIdle: true }],
  ] as const;

  for (const [reach, opts] of targets) {
    test(`${reach}: tells the sender once and keeps the message`, async () => {
      const now = 1_000_000_000_000;
      const { ctx, tables } = world({ ...opts, now });
      await performSessionSend(ctx as any, "uAlice" as any, { to: "jxbob01", from: "jxalice", body: `wait ${reach}` });
      const msg = tables.pending_messages[0];
      msg.created_at = now - 11 * MINUTE;

      const first = await healAndNotifyStuckMessages(ctx as any, now);
      const second = await healAndNotifyStuckMessages(ctx as any, now + MINUTE);
      expect(first.notified).toBe(1);
      expect(second.notified).toBe(0);
      expect(msg.status).not.toBe("cancelled");
      const receipts = tables.pending_messages.filter((m) => m.conversation_id === "convAlice");
      expect(receipts).toHaveLength(1);
      expect(receipts[0].content).toContain("11 minutes");
      expect(receipts[0].content).toContain(`reads as ${reach}`);
      expect(receipts[0].content).toContain("cast send jxbob01 --status");
    });
  }

  test("asleep: says its machine has not woken it, and why when the machine gave a reason", async () => {
    const now = 1_000_000_000_000;
    for (const held of [undefined, "its folder is not on this machine"]) {
      const { ctx, tables } = world({ bobLive: true, now });
      tables.managed_sessions.find((s: any) => s.conversation_id === "convBob")!.agent_status = "hibernated";
      await performSessionSend(ctx as any, "uAlice" as any, { to: "jxbob01", from: "jxalice", body: "wake up" });
      Object.assign(tables.pending_messages[0], { created_at: now - 11 * MINUTE, delivery_disposition_reason: held });
      expect((await healAndNotifyStuckMessages(ctx as any, now)).notified).toBe(1);
      const receipt = tables.pending_messages.find((m) => m.conversation_id === "convAlice")!;
      expect(receipt.content).toContain("that session is asleep and its machine has not woken it yet");
      expect(receipt.content.includes("its machine holds the message")).toBe(!!held);
      if (held) expect(receipt.content).toContain(held);
      expect(tables.pending_messages[0].status).toBe("pending");
    }
  });

  test("at 9 minutes tells nobody", async () => {
    const now = 1_000_000_000_000;
    const { ctx, tables } = world({ bobLive: false, now });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxbob01", from: "jxalice", body: "not yet" });
    tables.pending_messages[0].created_at = now - 9 * MINUTE;
    expect((await healAndNotifyStuckMessages(ctx as any, now)).notified).toBe(0);
    expect(tables.pending_messages.filter((m) => m.conversation_id === "convAlice")).toHaveLength(0);
  });
});
