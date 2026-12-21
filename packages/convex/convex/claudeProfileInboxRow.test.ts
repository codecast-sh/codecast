// An inbox row carries the Claude provider profile a session runs under to its
// owner alone (the card draws its look from the owner's machine roster). The
// profile id and model are the owner's machine-local setup: a teammate who
// sees the same session in a team or assigned inbox gets neither field, so the
// card there is the plain Claude look.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { collectInboxSessionsByIds, _resetChildAuqProbeCacheForTests } from "./conversations";
import { NOW, EPOCH, H, conv, db } from "./conversations.projection.testkit";

const OWNER = "users_owner";
const TEAMMATE = "users_mate";

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); _resetChildAuqProbeCacheForTests(); });
afterEach(() => nowSpy.mockRestore());

function world() {
  const tables = {
    users: [{ _id: OWNER, name: "Owner", email: "o@example.com" }, { _id: TEAMMATE, name: "Mate", email: "m@example.com" }],
    conversations: [
      conv("p", { user_id: OWNER, agent_type: "claude_code", claude_profile: "go", claude_profile_model: "kimi-k3" }),
      conv("n", { user_id: OWNER, agent_type: "claude_code" }),
    ],
    // The teammate is an owner of both sessions (an assignment), so their inbox lists them.
    session_owners: ["p", "n"].map((id) => ({ _id: `so_${id}`, conversation_id: `conversations_${id}`, user_id: TEAMMATE, added_by: OWNER, added_at: EPOCH - H })),
  };
  return db(tables as any);
}

const ids = ["conversations_p", "conversations_n"];
const byId = (sessions: any[]) => new Map(sessions.map((s) => [String(s._id), s]));

describe("inbox row claude profile", () => {
  test("the owner's row carries the profile and model; a plain session's row has neither key, as ever", async () => {
    const { sessions } = await collectInboxSessionsByIds({ db: world() }, OWNER as any, ids);
    const rows = byId(sessions);
    expect(rows.get("conversations_p")).toMatchObject({ claude_profile: "go", claude_profile_model: "kimi-k3" });
    // Absent, not null: a row without the field replaces the cached one, which clears a profile cleared on the server.
    expect("claude_profile" in rows.get("conversations_n")).toBe(false);
    expect("claude_profile_model" in rows.get("conversations_n")).toBe(false);
  });

  test("a teammate's row for the same session carries neither field", async () => {
    const { sessions } = await collectInboxSessionsByIds({ db: world() }, TEAMMATE as any, ids);
    expect(sessions.length).toBe(2);
    for (const row of sessions) {
      expect("claude_profile" in row).toBe(false);
      expect("claude_profile_model" in row).toBe(false);
    }
  });
});
