import { describe, expect, test } from "bun:test";
import type { SessionLinkIO } from "../sessionTrailer.js";
import { teamVisibleConversation, trailerFor } from "./shipCheckout.js";

const CONV = "jx75kqj5jtsfg3wvwbj4bvm81h8kyt40";

function io(over: Partial<SessionLinkIO> = {}): SessionLinkIO & { asked: string[] } {
  const asked: string[] = [];
  return {
    local: () => ({ "sess-a": CONV }),
    cached: () => ({}),
    save: () => {},
    fetch: async (sid) => { asked.push(sid); return { conversation_id: CONV, team_visible: true }; },
    now: () => 1_000_000,
    ...over,
    asked,
  };
}

describe("the change's Codecast-Session trailer", () => {
  test("a session that never ran git commit is asked of the server through the daemon's map", async () => {
    const x = io();
    expect(await teamVisibleConversation(CONV, x)).toBe(true);
    expect(x.asked).toEqual(["sess-a"]);
  });

  test("a cached link answers without a request; a private session gets no trailer", async () => {
    const x = io({ cached: () => ({ "sess-a": { conversation_id: CONV, team_visible: false, checked_at: 1 } }) });
    expect(await teamVisibleConversation(CONV, x)).toBe(false);
    expect(x.asked).toEqual([]);
  });

  test("no session on this machine, or no answer from the server, is no trailer", async () => {
    expect(await teamVisibleConversation(CONV, io({ local: () => ({}) }))).toBe(false);
    expect(await teamVisibleConversation(CONV, io({ fetch: async () => null }))).toBe(false);
  });

  test("the trailer names the session only when its team can read it", async () => {
    expect(await trailerFor({ session: { conversation_id: CONV } }, async () => true)).toBe(`\n\nCodecast-Session: https://codecast.sh/conversation/${CONV}`);
    expect(await trailerFor({ session: { conversation_id: CONV } }, async () => false)).toBe("");
    expect(await trailerFor({ session: null }, async () => true)).toBe("");
  });
});
