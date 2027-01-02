// The flag on what a client reads (docs/architecture/no-memory.md): the owner's inbox row carries `no_memory` only when it is set,
// the open page's conversation carries it for the owner and the team that may read it, and a share link or a summary reader gets none.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { computeInboxSessions, conversationForAccess } from "./conversations";
import { SHARE_LINK_CONVERSATION_FIELDS } from "./lib/shareLinkFields";
import { INBOX_ROW_FIELDS, inboxEpoch } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";

const ME = "users_me";
const NOW = 1_800_000_000_000 + 25_000;
const EPOCH = inboxEpoch(NOW);
const conv = (id: string, extra: Record<string, any> = {}) => ({
  _id: `conversations_${id}`, user_id: ME, status: "active", updated_at: EPOCH - 60_000, started_at: EPOCH - 3_600_000, message_count: 4, last_message_role: "assistant", title: `Session ${id}`, ...extra,
});
const db = (conversations: any[]) => makeFakeDb({ users: [{ _id: ME, name: "Me", email: "me@example.com" }], session_owners: [], managed_sessions: [], messages: [], session_decisions: [], conversations });

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { nowSpy.mockRestore(); });

describe("the inbox row", () => {
  test("a session without memory carries no_memory, and one with memory has no such key", async () => {
    const { sessions } = await computeInboxSessions({ db: db([conv("quiet", { no_memory: true }), conv("plain"), conv("off", { no_memory: false })]) }, ME as any, {});
    const row = (id: string) => sessions.find((s: any) => s._id === `conversations_${id}`);
    expect(row("quiet").no_memory).toBe(true);
    expect("no_memory" in row("plain")).toBe(false);
    expect("no_memory" in row("off")).toBe(false);
  });

  test("it is a named row field, so a sync-log change of it lands on the client's row", () => {
    expect(INBOX_ROW_FIELDS).toContain("no_memory");
  });
});

describe("who is told on the open page", () => {
  const quiet = { _id: "c1", user_id: ME, title: "T", no_memory: true, session_id: "s1" };
  test("the owner and a team reader of the session get it, as they get the rest of the row", () => {
    expect(conversationForAccess(quiet, "owner", ME).no_memory).toBe(true);
    expect(conversationForAccess(quiet, "team", "users_mate").no_memory).toBe(true);
  });
  test("a share link and a summary reader get no such field", () => {
    expect(SHARE_LINK_CONVERSATION_FIELDS as readonly string[]).not.toContain("no_memory");
    expect("no_memory" in conversationForAccess(quiet, "shared", null)).toBe(false);
    expect("no_memory" in conversationForAccess(quiet, "summary", null)).toBe(false);
  });
});
