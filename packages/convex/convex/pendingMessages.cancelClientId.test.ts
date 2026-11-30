import { describe, expect, test } from "bun:test";
import { dispatch } from "./dispatch";
import { makeFakeDb } from "./testDb";

// ct-103942: the web's "Up next" placeholder row carries the send's client id
// as its message_id, and SharedQueue's X sends it as `messageId`. Real Convex
// throws on db.get of a string that is not a document id; the fake db mirrors
// that so the cancel path is exercised the way prod runs it.
function convexLikeDb() {
  const db: any = makeFakeDb({
    conversations: [{ _id: "conv", user_id: "owner", owner_device_id: "device", has_pending_messages: true }],
    pending_messages: [{
      _id: "msg", conversation_id: "conv", from_user_id: "sender", owner_user_id: "owner",
      client_id: "client-abc", content: "queued text", status: "held", queued: true, retry_count: 0,
    }],
  });
  const get = db.get.bind(db);
  db.get = async (id: any) => {
    if (!["conv", "msg", "owner", "sender"].includes(String(id))) {
      throw new Error("Invalid argument `id` for `db.get`: Unable to decode ID: ID wasn't valid base32");
    }
    return get(id);
  };
  return db;
}

describe("cancelling a queued row the web drew from its client id", () => {
  test("Take it out of the queue with the placeholder's message_id cancels the message", async () => {
    const db = convexLikeDb();
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "sender|session" }) } };
    const result = await (dispatch as any)._handler(ctx, {
      action: "cancelPendingMessage", args: ["conv", { messageId: "client-abc" }],
    });
    expect(result).toBe("cancelled");
    expect((await db.get("msg")).status).toBe("cancelled");
  });
});
