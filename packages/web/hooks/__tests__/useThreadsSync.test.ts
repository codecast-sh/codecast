import { describe, expect, it } from "bun:test";
import { threadInboxSig } from "../useThreadsSync";
import { threadRowId } from "../../store/threadTypes";

describe("threadInboxSig", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    _id: threadRowId("chat", "r1"),
    kind: "chat" as const,
    root_key: "r1",
    team_id: "t1",
    channel_id: "c1",
    last_activity_at: 10,
    last_read_at: 5,
    updated_at: 10,
    unread: 1,
    last_reply: { _id: "m1", created_at: 10, preview: "hi" },
    ...over,
  });

  it("wakes on the fields the page renders and stays quiet on the rest", () => {
    const a = threadInboxSig({ r: row() });
    expect(threadInboxSig({ r: row({ updated_at: 99 }) })).toBe(a);
    expect(threadInboxSig({ r: row({ unread: 0 }) })).not.toBe(a);
    expect(threadInboxSig({ r: row({ last_read_at: 10 }) })).not.toBe(a);
    expect(threadInboxSig({ r: row({ team_id: undefined }) })).not.toBe(a);
    expect(threadInboxSig({ r: row({ last_reply: { _id: "m2", created_at: 11, preview: "yo" } }) })).not.toBe(a);
  });
});
