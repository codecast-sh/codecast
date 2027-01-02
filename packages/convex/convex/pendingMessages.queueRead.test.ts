// A session's queue as its viewers see it, read from a few index ranges however many messages it was ever sent.
import { expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";

const row = (i: number, status: string, over: Record<string, unknown> = {}) => ({
  _id: `pm_${i}`, _creationTime: i, conversation_id: "conv_1", from_user_id: "u_owner", status, created_at: i, delivered_at: status === "delivered" ? i : undefined, retry_count: 0, content: `m${i}`, ...over,
});
const history = (over: (i: number) => Record<string, unknown> = () => ({})) => Array.from({ length: 400 }, (_, i) => row(i + 1, "delivered", over(i + 1)));

async function queueSeenBy(viewer: string, rows: any[], conversation: Record<string, unknown> = {}) {
  const { getConversationPendingMessage } = await import("./pendingMessages");
  const db = makeFakeDb({
    conversations: [{ _id: "conv_1", user_id: "u_owner", team_id: "team_1", is_private: false, team_visibility: "full", ...conversation }],
    users: [{ _id: "u_owner", name: "Owner" }, { _id: "u_sender", name: "Sender" }],
    team_memberships: ["u_owner", "u_sender"].map((user_id) => ({ _id: `tm_${user_id}`, user_id, team_id: "team_1", role: "member" })),
    pending_messages: rows,
  }, { indexes: schemaIndexes(schema as any) });
  let read = 0;
  const counted = (target: any): any => new Proxy(target, {
    get: (t, k) => typeof t[k] !== "function" ? t[k] : (...args: any[]) => {
      const out = t[k](...args);
      if (k === "take" || k === "collect") return out.then((got: any[]) => { read += got.length; return got; });
      return out && typeof out === "object" && typeof out.then !== "function" ? counted(out) : out;
    },
  });
  const ctx = { auth: { async getUserIdentity() { return { subject: `${viewer}|session` }; } }, db: counted(db) } as any;
  const seen = await (getConversationPendingMessage as any)._handler(ctx, { conversation_id: "conv_1" });
  return { seen, read, delivered: seen?.delivered.map((r: any) => r.message_id) };
}

test("reads what waits and the last settled rows, never a long-lived session's whole history", async () => {
  const { seen, read, delivered } = await queueSeenBy("u_owner", [row(0, "pending"), ...history()]);
  expect(seen.inflight.map((r: any) => r.message_id)).toEqual(["pm_0"]);
  expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => `pm_${400 - i}`));
  expect(read).toBeLessThan(50);
});

test("a message that waited behind hundreds of later ones is the newest delivery when it goes in", async () => {
  const twoHours = 2 * 60 * 60_000;
  const { delivered } = await queueSeenBy("u_owner", history((i) => (i === 1 ? { delivered_at: twoHours } : {})));
  expect(delivered).toEqual(["pm_1"]);
});

test("a delivered row with no delivery time counts from when it was sent", async () => {
  const { delivered } = await queueSeenBy("u_owner", history((i) => (i === 400 ? { delivered_at: undefined } : {})));
  expect(delivered.slice(0, 2)).toEqual(["pm_400", "pm_399"]);
});

for (const status of ["delivered", "cancelled"]) {
  test(`a sender still gets their ${status} message behind hundreds of other people's`, async () => {
    const theirs = history((i) => (i === 1 ? { from_user_id: "u_sender", status } : status === "cancelled" && i % 2 ? { status } : {}));
    const { seen, delivered } = await queueSeenBy("u_sender", theirs);
    expect(seen).toMatchObject({ message_id: "pm_1", status });
    expect(delivered).toHaveLength(10);
    const outside = await queueSeenBy("u_sender", theirs, { team_id: undefined, is_private: true });
    expect(outside.seen).toMatchObject({ message_id: "pm_1", status });
    expect(outside.delivered).toEqual(status === "delivered" ? ["pm_1"] : []);
  });
}
