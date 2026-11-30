import { describe, expect, test } from "bun:test";
import { filterMentionItems } from "../useMentionQuery";
import { mergeMentionSuggestions } from "../../lib/mentionRanking";
import { identityPrefsNow } from "../useIdentityPrefs";
import type { MentionItem } from "../../lib/mentionItem";

// ct-103906: a person talking to a role in team chat ("Message Desk lead")
// needed their running deal agent's knowledge there. `@<session short id>`
// already wakes a session from chat (lib/chatMentionWakes), but a bare @ in the
// chat composer offered no sessions at all, so nothing showed the person they
// could connect the two, and they relayed the request by hand three times.
describe("chat composer bare @", () => {
  test("offers the person's running sessions, not only the room's people and roles", () => {
    const now = Date.now();
    const candidates: MentionItem[] = [
      { id: "role1", type: "role", label: "Desk lead", sublabel: "@desk", handle: "desk", updatedAt: now },
      { id: "u1", type: "person", label: "Teammate", sublabel: "@mate", handle: "mate" },
      {
        id: "deal-session", type: "session", label: "Track deal clients", shortId: "jx7deal",
        status: "working", awake: true, updatedAt: now - 60_000, agentType: "claude_code",
      },
    ];
    // The same two steps MessageInput's acItems runs for a chat composer.
    const offered = mergeMentionSuggestions(filterMentionItems(candidates, "", true), [], new Map(), 6, "", identityPrefsNow());
    expect(offered.map((m) => m.id)).toContain("deal-session");
  });
});
