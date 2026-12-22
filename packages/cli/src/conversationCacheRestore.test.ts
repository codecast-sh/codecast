import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { restoreMissingConversations } from "./conversationCacheRestore.js";
import { guessedLinkState } from "./localConversationMap.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const isolated = isolateCodecastDir("restore-conversations-");
afterAll(() => isolated.restore());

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

  test("a restored entry is a link this machine never saw made: it is recorded as a guess, and a mark that cannot be written leaves the row out", () => {
    const cache: Record<string, string> = {};
    expect(restoreMissingConversations([{ session_id: "s-live", conversation_id: "jx7live" }], cache, isLive)).toBe(1);
    expect(guessedLinkState("s-live", "jx7live")).toBe("guessed");
    fs.writeFileSync(path.join(isolated.dir, "guessed-links.json"), "{ not json");
    const other: Record<string, string> = {};
    expect(restoreMissingConversations([{ session_id: "s-mapped", conversation_id: "jx7other" }], other, isLive)).toBe(0);
    expect(other).toEqual({});
    fs.rmSync(path.join(isolated.dir, "guessed-links.json"));
  });
});
