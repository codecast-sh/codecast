import { describe, expect, test } from "bun:test";
import { restoreMissingConversations } from "./conversationCacheRestore.js";

describe("restoreMissingConversations", () => {
  const isLive = (id: string) => id === "s-live" || id === "s-mapped";

  test("a live session the file lacks takes the server's conversation, in the file and the live copy", () => {
    const cache: Record<string, string> = {};
    const mirror: Record<string, string> = {};
    expect(restoreMissingConversations([{ session_id: "s-live", conversation_id: "jx7live" }], cache, isLive, mirror)).toBe(1);
    expect(cache).toEqual({ "s-live": "jx7live" });
    expect(mirror).toEqual({ "s-live": "jx7live" });
  });

  test("an entry the file holds is never replaced", () => {
    const cache = { "s-mapped": "jx7file" };
    expect(restoreMissingConversations([{ session_id: "s-mapped", conversation_id: "jx7server" }], cache, isLive)).toBe(0);
    expect(cache).toEqual({ "s-mapped": "jx7file" });
  });

  test("a session with no live pane, or a row with no conversation, adds nothing", () => {
    const cache: Record<string, string> = {};
    const rows = [{ session_id: "s-gone", conversation_id: "jx7gone" }, { session_id: "s-live" }];
    expect(restoreMissingConversations(rows, cache, isLive)).toBe(0);
    expect(cache).toEqual({});
  });
});
