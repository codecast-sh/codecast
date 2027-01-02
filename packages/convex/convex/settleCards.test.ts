import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";
import { buildSettlePrompt, parseSettleReply } from "./idleSummary";
import { settleAskers } from "./lib/settleCards";
import { allModules } from "./testModules.testkit";

const S0 = 1_000_000;

/** Where the inbox files an idle session with this pin once the check has answered. */
function filed(reply: string, pin: { status?: string; text?: string }, wake?: "once") {
  const { verdict, need, stalled, summary } = parseSettleReply(reply);
  return placeProjectableRow({
    _id: "s", status: "active", title: "t", message_count: 4, is_idle: true, agent_status: "idle", updated_at: S0, last_turn_at: S0 - 10, last_turn_origin: "machine",
    thread_state: pin.text, thread_state_status: pin.status, thread_state_at: S0, armed_trigger_kind: wake ?? "none",
    settle_verdict: verdict, settle_verdict_at: S0 + 1, settle_ask: verdict === "needs_input" ? { ...(need ? { need } : {}), ...(stalled ? { stalled } : {}), text: summary } : undefined,
  } as any, false, S0 + 60_000).bucket;
}
const reply = (verdict: string, need = "none") => `VERDICT: ${verdict}\nNEED: ${need}\nSUMMARY: Say what happens next.`;

/** Which of the sessions Theo's session names the check is told are asking, with jx7bank as `bank` has it. */
async function askers(bank: Record<string, unknown>, opts: { owner?: "mara"; under?: "role" | "lead"; twin?: boolean; text?: string } = {}) {
  const t = convexTest(schema, allModules);
  return await t.run(async (ctx) => {
    const add = (table: string, row: Record<string, unknown>) => ctx.db.insert(table as any, row as any);
    const theo = await add("users", { name: "Theo" });
    const mara = await add("users", { name: "Mara" });
    const team_id = await add("teams", { name: "Fixture", created_at: S0, invite_code: "x", features: { org: true, session_owners: true } });
    await add("team_memberships", { user_id: theo, team_id, role: "member", joined_at: S0, visibility: "full" });
    const conv = (short_id: string, extra: Record<string, unknown> = {}) => add("conversations", { user_id: theo, team_id, agent_type: "claude_code", session_id: short_id, short_id, started_at: S0, updated_at: S0, message_count: 1, is_private: true, status: "active", ...extra });
    const id = await conv("jx7till", ASKS);
    const under = opts.under === "lead" ? { parent_conversation_id: await conv("jx7lead") }
      : opts.under === "role" ? { org_role_id: await add("org_roles", ROLE(team_id, theo)) } : {};
    await conv("jx7bank", { ...(opts.owner ? { user_id: mara } : {}), ...under, ...bank });
    if (opts.twin) await conv("jx7bank");
    return await settleAskers(ctx, (await ctx.db.get(id as any)) as any, [String(theo)], [opts.text ?? "The sign-in is asked in jx7bank, and jx7till is this one."]);
  });
}
const ASKS = { thread_state: "Two disks are full\nYou: sign in at the card company", thread_state_status: "blocked", thread_state_at: S0, last_turn_at: S0 - 10 };
const ROLE = (team_id: unknown, person: unknown) => ({ short_id: "or-1", scope_type: "team", team_id, host_user_id: person, name: "Cards lead", handle: "cards", status: "active", reports_to: { kind: "user", user_id: person }, created_at: S0, updated_at: S0 });

test("the check is told which sessions it names are asking the same person", async () => {
  expect(await askers(ASKS)).toEqual(["jx7bank"]);
  expect(await askers(ASKS, { text: "Nothing is asked anywhere else." })).toEqual([]);
  // The pin says blocked and not on what; the last check found the ask.
  const bare = { ...ASKS, thread_state: "Two disks are full" };
  expect(await askers(bare)).toEqual([]);
  expect(await askers({ ...bare, settle_verdict: "needs_input", settle_verdict_at: S0, settle_ask: { need: "access", text: "Sign in." } })).toEqual(["jx7bank"]);
  // Put down as a wait, perhaps on this very session: if this one then left too, nobody would ask.
  expect(await askers({ ...bare, settle_verdict: "machine_wait", settle_verdict_at: S0 })).toEqual([]);
});

test("a named session that is not in the person's Needs You is never told as asking", async () => {
  for (const status of ["dormant", "done", "working"]) expect(await askers({ ...ASKS, thread_state_status: status })).toEqual([]);
  // It has taken a turn since it asked.
  expect(await askers({ ...ASKS, last_turn_at: S0 + 1 })).toEqual([]);
  for (const gone of ["inbox_killed_at", "inbox_dismissed_at", "inbox_stashed_at", "inbox_snoozed_until"]) expect(await askers({ ...ASKS, [gone]: S0 })).toEqual([]);
  expect(await askers({ ...ASKS, is_subagent: true })).toEqual([]);
  expect(await askers(ASKS, { owner: "mara" })).toEqual([]);
  expect(await askers(ASKS, { twin: true })).toEqual([]);
});

test("a session whose role or lead answers for it is told as asking only once its wait has reached its people", async () => {
  for (const under of ["role", "lead"] as const) {
    expect(await askers(ASKS, { under })).toEqual([]);
    expect(await askers({ ...ASKS, wait_up_at: S0, wait_up_count: 1 }, { under })).toEqual(["jx7bank"]);
    // Passed up before its latest turn: that wait is over, and its owner has this one.
    expect(await askers({ ...ASKS, wait_up_at: S0, wait_up_count: 1, message_count: 2 }, { under })).toEqual([]);
  }
});

/** Theo's session in a team, which asked sd-1 and names sd-2 and the answered sd-3 of another session, and what the check is told of them. */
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
  const { context } = (await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id }))!;
  const prompt = buildSettlePrompt([], context);
  return prompt.split("Decision cards, as codecast has them now\n")[1]?.split("\n\n")[0].split("\n").map((l) => l.slice(2)) ?? [];
}

const OWN = "sd-1: open, waiting for Mara";
const OTHER = "sd-2: open, asked in another session, waiting for Mara";
const ANSWERED = "sd-3: answered";

test("the check is told whose answer each open card waits for, which another session asked, and which are closed", async () => {
  expect(await told()).toEqual([OWN, OTHER, ANSWERED]);
  // A private session's only reader is its person, who may read all.
  expect(await told({ asker: { is_private: true, team_visibility: "private" } })).toEqual([OWN, OTHER, ANSWERED]);
  expect(await told({ holder: "theo" })).toEqual([OWN, "sd-2: open, asked in another session, waiting for Theo", ANSWERED]);
  for (const status of ["withdrawn", "dismissed"]) expect(await told({ card: { status } })).toEqual([OWN, "sd-2: withdrawn", ANSWERED]);
  // Not asked of anyone yet.
  expect(await told({ card: { status: "checking" } })).toEqual([OWN, ANSWERED]);
});

test("a card some reader of the session's summary may not read is never told", async () => {
  // Asked in a private session, by the same person.
  expect(await told({ other: { is_private: true, team_visibility: "private" } })).toEqual([OWN]);
  // Asked in another workspace, by the same person.
  expect(await told({ otherTeam: true })).toEqual([OWN]);
  // A co-owner from outside the team reads this session, not the other one.
  expect(await told({ coOwner: true })).toEqual([OWN]);
  // A priority card is its person's alone.
  expect(await told({ card: { priority_card: { kind: "x" } } })).toEqual([OWN, ANSWERED]);
  // The team reads this session's summary and none of its cards.
  expect(await told({ asker: { team_visibility: "summary" } })).toEqual([OTHER, ANSWERED]);
});

test("a session with a link is told that another session asked the card, never whom it waits for", async () => {
  const asker = { share_token: "tok" };
  const linked = [OWN, "sd-2: open, asked in another session", ANSWERED];
  expect(await told({ asker })).toEqual(linked);
  // The same words when it waits for the session's own person, so they say nothing of who it is.
  expect(await told({ asker, holder: "theo" })).toEqual(linked);
  expect(await told({ asker, starter: "mara" })).toEqual(linked);
  // A starter from outside the team reads this session, not the other one.
  expect(await told({ asker, starter: "lena" })).toEqual([OWN]);
  expect(await told({ asker, other: { is_private: true, team_visibility: "private" } })).toEqual([OWN]);
  expect(await told({ asker, coOwner: true })).toEqual([OWN]);
  expect(await told({ asker, card: { priority_card: { kind: "x" } } })).toEqual([OWN, ANSWERED]);
});

test("a session that only points at another session's card leaves Needs You; one with work or a question left does not", () => {
  const points = { status: "dormant", text: "Photo cards are live; the first one is yours to answer (sd-2)\nNext: layout check on Wednesday" };
  const unpinned = {};
  // The card is asked elsewhere and nothing of this session's own is left.
  expect(filed(reply("done"), unpinned)).toBe("done");
  expect(filed(reply("done"), points, "once")).toBe("dormant");
  // Its own work waits for that card: parked while something will wake it, in sight when nothing will.
  expect(filed(reply("machine_wait"), points, "once")).toBe("dormant");
  expect(filed(reply("machine_wait"), unpinned, "once")).toBe("dormant");
  expect(filed(reply("machine_wait"), unpinned)).toBe("needs_input");
  // The card was answered and the agent never went on, so a blocked pin left from before keeps it in sight.
  const blocked = { status: "blocked", text: "Both versions drawn\nYou: open the second warehouse? sd-3" };
  expect(filed(reply("stalled"), blocked)).toBe("needs_input");
  expect(filed(reply("stalled"), unpinned)).toBe("needs_input");
  // A question of its own, wake or not.
  expect(filed(reply("needs_input", "decision"), { status: "blocked", text: "List merged\nYou: archive the 127 silent suppliers?" }, "once")).toBe("needs_input");
  expect(filed(reply("needs_input", "decision"), unpinned, "once")).toBe("needs_input");
});
