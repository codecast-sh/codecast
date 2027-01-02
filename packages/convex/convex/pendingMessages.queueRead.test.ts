import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";

describe("getConversationPendingMessage on a long-lived session", () => {
  test("reads what waits and the newest settled rows, never a long-lived session's whole history", async () => {
    const { getConversationPendingMessage } = await import("./pendingMessages");
    const row = (i: number, status: string) => ({ _id: `pm_${status}_${i}`, conversation_id: "conv_1", from_user_id: "u_owner", status, created_at: i, delivered_at: i, retry_count: 0, content: `m${i}` });
    const db = makeFakeDb({
      conversations: [{ _id: "conv_1", user_id: "u_owner" }],
      pending_messages: [row(0, "pending"), ...Array.from({ length: 400 }, (_, i) => row(i + 1, "delivered"))],
    });
    let read = 0;
    const counted = (target: any): any => new Proxy(target, {
      get: (t, k) => typeof t[k] !== "function" ? t[k] : (...args: any[]) => {
        const out = t[k](...args);
        if (k === "take" || k === "collect") return out.then((rows: any[]) => { read += rows.length; return rows; });
        return out && typeof out === "object" && typeof out.then !== "function" ? counted(out) : out;
      },
    });
    const ctx = { auth: { async getUserIdentity() { return { subject: "u_owner|session" }; } }, db: counted(db) } as any;
    const result = await (getConversationPendingMessage as any)._handler(ctx, { conversation_id: "conv_1" });
    expect(result?.inflight.map((r: any) => r.message_id)).toEqual(["pm_pending_0"]);
    expect(result?.delivered).toHaveLength(10);
    expect(result?.delivered[0].message_id).toBe("pm_delivered_400");
    expect(read).toBeLessThan(70);
  });
});
