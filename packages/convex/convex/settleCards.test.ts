import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const S0 = 1_000_000;

/** Theo's session in a team, naming sd-2 to sd-5 of another session, and what the check is told of them. */
async function told(opts: { asker?: Record<string, unknown>; other?: Record<string, unknown>; card?: Record<string, unknown>; coOwner?: boolean; starter?: "mara" | "lena"; holder?: "theo"; otherTeam?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const conversation_id = await t.run(async (ctx) => {
    const add = (table: string, row: Record<string, unknown>) => ctx.db.insert(table as any, row as any);
    const theo = await add("users", { name: "Theo" });
    const mara = await add("users", { name: "Mara" });
    const lena = await add("users", { name: "Lena" });
    const team_id = await add("teams", { name: "Fixture", created_at: S0, invite_code: "x" });
    const elsewhere = await add("teams", { name: "Elsewhere", created_at: S0, invite_code: "y" });
    for (const user_id of [theo, mara]) for (const team of [team_id, elsewhere]) await add("team_memberships", { user_id, team_id: team, role: "member", joined_at: S0, visibility: "full" });
    const conv = (name: string, extra: Record<string, unknown> = {}) => add("conversations", { user_id: theo, team_id, agent_type: "claude_code", session_id: name, started_at: S0, updated_at: S0, message_count: 1, is_private: false, team_visibility: "full", status: "active", ...extra });
    const id = await conv("asker", { thread_state: "Waits on sd-2 and sd-3", thread_state_status: "dormant", thread_state_at: S0, ...(opts.starter ? { author_user_id: { mara, lena }[opts.starter] } : {}), ...opts.asker });
    const other = await conv("other", { ...(opts.otherTeam ? { team_id: elsewhere } : {}), ...opts.other });
    if (opts.coOwner) for (const user_id of [theo, lena]) await add("session_owners", { conversation_id: id, user_id, added_at: S0, added_by: theo });
    const card = (short_id: string, extra: Record<string, unknown>) => add("session_decisions", { conversation_id: other, session_id: "other", user_id: theo, asked_user_ids: [mara], team_id, short_id, question: "q", options: [], blocking: true, status: "pending", created_at: S0, holder: { kind: "user", id: mara }, ...extra });
    await card("sd-1", { conversation_id: id });
    await card("sd-2", { ...(opts.holder ? { holder: { kind: "user", id: theo } } : {}), ...opts.card });
    await card("sd-3", { status: "answered" });
    await add("messages", { conversation_id: id, role: "assistant", content: "Waiting on the cards.", timestamp: S0 });
    return id as any;
  });
  return (await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id }))!.context.cards!.map((c) => `${c.id} ${c.holder}`);
}

test("the check is told whose answer each open card waits for, the session's own and those it names", async () => {
  expect(await told()).toEqual(["sd-1 Mara", "sd-2 Mara"]);
  // A private session's only reader is its person, who may read both.
  expect(await told({ asker: { is_private: true, team_visibility: "private" } })).toEqual(["sd-1 Mara", "sd-2 Mara"]);
});

test("a card some reader of the session's summary may not read is never told", async () => {
  const own = ["sd-1 Mara"];
  // Asked in a private session, by the same person.
  expect(await told({ other: { is_private: true, team_visibility: "private" } })).toEqual(own);
  // Asked in another workspace, by the same person.
  expect(await told({ otherTeam: true })).toEqual(own);
  // A co-owner from outside the team reads this session, not the other one.
  expect(await told({ coOwner: true })).toEqual(own);
  // A priority card is its person's alone.
  expect(await told({ card: { priority_card: { kind: "x" } } })).toEqual(own);
  // The team reads this session's summary and none of its cards.
  expect(await told({ asker: { team_visibility: "summary" } })).toEqual(["sd-2 Mara"]);
});

test("a session with a link is told that another session's card waits for a colleague, never whom", async () => {
  const asker = { share_token: "tok" };
  expect(await told({ asker })).toEqual(["sd-1 Mara", "sd-2 a colleague"]);
  // Nothing at all when the holder is one of its people, or when its team or an owner may not read the card.
  expect(await told({ asker, holder: "theo" })).toEqual(["sd-1 Mara"]);
  // Mara started the session Theo's account runs, so she is the one it belongs to: her card is no colleague's.
  expect(await told({ asker, starter: "mara" })).toEqual(["sd-1 Mara"]);
  expect(await told({ asker, starter: "mara", holder: "theo" })).toEqual(["sd-1 Mara", "sd-2 a colleague"]);
  // A starter from outside the team reads this session, not the other one.
  expect(await told({ asker, starter: "lena" })).toEqual(["sd-1 Mara"]);
  expect(await told({ asker, other: { is_private: true, team_visibility: "private" } })).toEqual(["sd-1 Mara"]);
  expect(await told({ asker, coOwner: true })).toEqual(["sd-1 Mara"]);
  expect(await told({ asker, card: { priority_card: { kind: "x" } } })).toEqual(["sd-1 Mara"]);
});
