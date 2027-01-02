import { expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { sessionSettledWhy } from "./sessionSettle";

const NOW = Date.now();
const why = (conv: Record<string, unknown>, rows: Record<string, unknown>[] = []) => {
  const row = { _id: "conv", user_id: "owner", message_count: 7, last_message_role: "assistant", updated_at: NOW - 9, ...conv };
  return sessionSettledWhy({ db: makeFakeDb({ conversations: [row], managed_sessions: rows.map((r, i) => ({ _id: `m${i}`, conversation_id: "conv", ...r })) }) }, row as any, NOW);
};

// A finished session's row goes an hour after its park. A wait on it would never be woken.
test("a session that finished and lost its row reads as settled", async () => {
  expect(await why({ thread_state_status: "done" })).toBe("done");
  expect(await why({ hand_wake_notified_key: "7:" })).toBe("ended");
  expect(await why({ settle_verdict: "done", settle_verdict_at: NOW })).toBe("ended");
});

test("a session with no row that is not finished still has a settle to come", async () => {
  expect(await why({})).toBeNull();
  expect(await why({ thread_state_status: "done", has_pending_messages: true })).toBeNull();
  expect(await why({ thread_state_status: "dormant" })).toBeNull();
});

test("a session with a row reads by its status", async () => {
  expect(await why({ thread_state_status: "done" }, [{ agent_status: "working" }])).toBeNull();
  expect(await why({}, [{ agent_status: "idle", agent_status_updated_at: NOW }])).toBe("ended");
});
