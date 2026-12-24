// A plan review: `cast plan review <file>` puts a file's text up as a round, the plan's people approve it or send
// their notes back, and the answer is checked on the server against the round. The kind is a light decision: it uses
// the decisions' queue, wake and notification, and skips the page and the readers, which every other kind keeps.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { PLAN_FILE_MAX_BYTES, lineOf } from "./lib/planReview";
import { pagelessCardRefusal, readCheckApplies } from "./lib/cardReaders";

setDefaultTimeout(60_000);

const NOW = Date.now();
const TOKEN = "plan-review-token";
const FOLDER = "/code/app";
const PATH = "docs/plans/rollout.md";
const text = (n: string) => `# Rollout\n\n## Step one\nDo ${n}.\n\n## Step two\nCheck ${n}.\n`;

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "s1", short_id: "jx7plan", title: "planning",
      started_at: NOW, updated_at: NOW, message_count: 2, is_private: false, team_visibility: "full", status: "active", project_path: FOLDER, git_root: FOLDER,
    } as any);
    return { ada, bea, cy, acme, conv };
  });
  const asAda = t.withIdentity({ subject: `${ids.ada}|session` });
  const asBea = t.withIdentity({ subject: `${ids.bea}|session` });
  const asCy = t.withIdentity({ subject: `${ids.cy}|session` });
  const ask = (body: string, over: Record<string, unknown> = {}) => t.mutation(api.reviewNotes.planReviewAsk, { api_token: TOKEN, session_id: "s1", title: "Rollout", text: body, path: PATH, root: FOLDER, project_path: FOLDER, ...over } as any);
  const check = (body: string, over: Record<string, unknown> = {}) => t.query(api.reviewNotes.planReviewCheck, { api_token: TOKEN, session_id: "s1", path: PATH, text: body, root: FOLDER, ...over } as any);
  const rows = (table: string) => t.run(async (ctx) => (await ctx.db.query(table as any).collect()) as any[]);
  const note = (planId: any, round: number, client_id: string, body: string, quote = "Do one.") => ({ client_id, round, quote, body, block_index: 1, created_at: NOW, planId });
  const writeNotes = (as: typeof asAda, planId: any, drafts: any[]) => as.mutation(api.dispatch.dispatch, { action: "savePlanNotes", args: [String(planId), drafts] });
  // Approve names the text the screen drew, as the page does (plans.webGet's doc_round_hash): the card's own unless a test says otherwise; `null` sends none.
  const answer = async (as: typeof asAda, decision: any, action: "approve" | "changes", hash?: string | null, notes?: any[]) => {
    const card = await t.run(async (ctx) => ctx.db.get(decision));
    return as.mutation(api.reviewNotes.planReviewAnswer, { decision_id: String(decision), action, ...(hash === null ? {} : { hash: hash ?? card?.plan_review?.hash }), ...(notes ? { notes } : {}) });
  };
  const sent = async () => (await rows("pending_messages")).map((m) => m.content as string);
  return { t, ids, asAda, asBea, asCy, ask, check, rows, note, writeNotes, answer, sent };
}

describe("the session's folder", () => {
  const folders = (w: Awaited<ReturnType<typeof world>>) => w.t.query(api.reviewNotes.planReviewFolders, { api_token: TOKEN, session_id: "s1" });
  const setRow = (w: Awaited<ReturnType<typeof world>>, patch: Record<string, unknown>) => w.t.run((ctx) => ctx.db.patch(w.ids.conv, patch as any));

  test("the server names the folders its row recorded, and a root that is none of them is refused for the ask and the check", async () => {
    const w = await world();
    await setRow(w, { project_path: "/code/app/packages/web", worktree_path: "/work/app-t1" });
    expect(await folders(w)).toEqual({ folders: [FOLDER, "/work/app-t1", "/code/app/packages/web"] });
    expect(await w.ask(text("one"), { root: "/code/other" })).toMatchObject({ error: expect.stringContaining("is not this session's folder") });
    expect(await w.check(text("one"), { root: "/code/other" })).toMatchObject({ error: expect.stringContaining("is not this session's folder") });
    expect(await w.rows("plan_rounds")).toHaveLength(0);
    expect(await w.ask(text("one"), { root: "/work/app-t1" })).toMatchObject({ state: "waiting" });
    expect(await w.ask(text("one"), { root: "/code/app/packages/web" })).toMatchObject({ existing: true });
  });

  test("two names for one place are one place, as with /tmp and /private/tmp", async () => {
    const w = await world();
    await setRow(w, { project_path: "/tmp/app", git_root: "/tmp/app" });
    expect(await w.ask(text("one"), { root: "/private/tmp/app" })).toMatchObject({ state: "waiting" });
  });

  test("a session with no folder on its row asks nothing", async () => {
    const w = await world();
    await setRow(w, { project_path: undefined, git_root: undefined });
    expect(await folders(w)).toMatchObject({ error: expect.stringContaining("no folder on record") });
    expect(await w.ask(text("one"))).toMatchObject({ error: expect.stringContaining("no folder on record") });
    expect(await w.rows("plan_rounds")).toHaveLength(0);
  });
});

describe("asking for a round", () => {
  test("records round 1 with its hash, makes the plan and posts one open card: no page, no readers", async () => {
    const w = await world();
    const r = await w.ask(text("one"));
    expect(r).toMatchObject({ state: "waiting", round: 1, plan: expect.stringMatching(/^pl-/) });
    const [round] = await w.rows("plan_rounds");
    expect(round).toMatchObject({ round: 1, text: text("one"), path: PATH });
    expect(round.hash).toMatch(/^[0-9a-f]{64}$/);
    const [card] = await w.rows("session_decisions");
    expect(card).toMatchObject({ status: "pending", blocking: true, plan_review: { round: 1, hash: round.hash }, options: [{ label: "Approve" }, { label: "Request changes" }] });
    expect(card.report_slug).toBeUndefined();
    expect(card.check_version).toBeUndefined();
    expect(card.question).toContain("round 1");
    expect((await w.rows("plans"))).toHaveLength(1);
    expect((await w.rows("docs"))[0].content).toContain("Do one.");
  });

  test("the same text again is the card that waits, not a second round", async () => {
    const w = await world();
    await w.ask(text("one"));
    const again = await w.ask(text("one"));
    expect(again).toMatchObject({ state: "waiting", round: 1, existing: true });
    expect(await w.rows("plan_rounds")).toHaveLength(1);
    expect(await w.rows("session_decisions")).toHaveLength(1);
  });

  test("a changed file is round 2 of the same plan: the first card is withdrawn and its round is left as it was", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const two = await w.ask(text("two"));
    expect(two).toMatchObject({ round: 2, plan: one.plan });
    const rounds = await w.rows("plan_rounds");
    expect(rounds.map((r) => [r.round, r.text])).toEqual([[1, text("one")], [2, text("two")]]);
    const cards = await w.rows("session_decisions");
    expect(cards.map((c) => [c.plan_review.round, c.status])).toEqual([[1, "withdrawn"], [2, "pending"]]);
    expect(await w.rows("plans")).toHaveLength(1);
    expect((await w.rows("docs"))[0].content).toContain("Do two.");
  });

  test("a file with no changes since it was sent back needs an edit first", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "tighten")]);
    await w.answer(w.asAda, one.id, "changes");
    expect(await w.ask(text("one"))).toMatchObject({ error: expect.stringContaining("has not changed since round 1") });
    expect(await w.rows("plan_rounds")).toHaveLength(1);
  });

  test("a file that is empty or over the size limit is refused, and nothing is recorded", async () => {
    const w = await world();
    expect(await w.ask("   \n")).toMatchObject({ error: "The file is empty" });
    expect(await w.ask("x".repeat(PLAN_FILE_MAX_BYTES + 1))).toMatchObject({ error: expect.stringContaining(`at most ${PLAN_FILE_MAX_BYTES} bytes`) });
    expect(await w.rows("plan_rounds")).toHaveLength(0);
    expect(await w.rows("session_decisions")).toHaveLength(0);
  });

  test("another account's session cannot be asked through", async () => {
    const w = await world();
    const stolen = await w.t.run(async (ctx) => ctx.db.insert("api_tokens", { user_id: w.ids.bea, token_hash: await hashToken("bea-token"), name: "cli", created_at: NOW, last_used_at: NOW } as any));
    expect(stolen).toBeTruthy();
    expect(await w.t.mutation(api.reviewNotes.planReviewAsk, { api_token: "bea-token", session_id: "s1", title: "Rollout", text: text("one"), path: PATH, root: FOLDER } as any)).toMatchObject({ error: expect.stringContaining("not your session") });
    expect(await w.rows("plan_rounds")).toHaveLength(0);
  });
});

describe("approval is checked against the round", () => {
  test("Approve answers the card, tells the session to start, and --check says approved for exactly that text", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.check(text("one"))).toMatchObject({ state: "waiting", round: 1 });
    expect(await w.answer(w.asAda, one.id, "approve", one.hash)).toMatchObject({ ok: true, answer: "approve" });
    expect((await w.rows("session_decisions"))[0]).toMatchObject({ status: "answered", answer_index: 0 });
    const [message] = await w.sent();
    expect(message).toContain("Decision: Approve");
    expect(message).toContain("Approved \"Rollout\", round 1");
    expect(message).toContain(`cast plan review ${PATH} --check`);
    expect(await w.check(text("one"))).toMatchObject({ state: "approved", round: 1 });
  });

  test("the file changed after approval: --check no longer says approved, and asking again opens round 2", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    expect(await w.check(text("one!"))).toMatchObject({ state: "new" });
    expect(await w.ask(text("one!"))).toMatchObject({ state: "waiting", round: 2 });
  });

  test("a newer round exists: Approve on the old card is refused and names the new one", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const two = await w.ask(text("two"));
    const refused = await w.answer(w.asAda, one.id, "approve");
    expect(refused).toMatchObject({ refused: "superseded", round: 2, decision_id: two.id });
    expect(await w.sent()).toHaveLength(0);
    expect((await w.rows("session_decisions")).find((c) => c.plan_review.round === 2)).toMatchObject({ status: "pending" });
  });

  test("Approve without the hash of the text the screen drew is refused", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.answer(w.asAda, one.id, "approve", null)).toMatchObject({ refused: "stale" });
    expect(await w.sent()).toHaveLength(0);
  });

  test("a screen that showed another text is refused (stale)", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.answer(w.asAda, one.id, "approve", "0".repeat(64))).toMatchObject({ refused: "stale" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });

  test("no other path answers a plan review: not the web's resolve, not cast decide answer, not the generic dispatch patch", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await expect(w.asAda.mutation(api.sessionDecisions.resolve, { decision_id: one.id, status: "answered", answer_index: 0 })).rejects.toThrow(/answered from the plan's page/);
    expect(await w.t.mutation(api.sessionDecisions.answer, { api_token: TOKEN, decision_id: one.short_id, answer_index: 0, session_id: "s1", for_human: true } as any)).toMatchObject({ error: expect.stringMatching(/answered from the plan's page|cannot answer its own/) });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
    expect(await w.sent()).toHaveLength(0);
  });

  test("a person not asked cannot answer; a killed session is gone, so nobody is waiting", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.answer(w.asBea, one.id, "approve")).toMatchObject({ error: expect.stringContaining("Unauthorized") });
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { inbox_killed_at: NOW } as any));
    expect(await w.answer(w.asAda, one.id, "approve")).toMatchObject({ refused: "gone" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });

  test("a stopped session is woken: the answer is queued for it as a person's message", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { status: "completed" } as any));
    await w.answer(w.asAda, one.id, "approve");
    const [pending] = await w.rows("pending_messages");
    expect(pending).toMatchObject({ conversation_id: w.ids.conv, status: "pending" });
    expect(pending.client_id).toBe(`decision-answer:${one.id}`);
  });
});

describe("notes", () => {
  test("Request changes needs a note", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ refused: "no_notes" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });

  test("a note written on one device is one row on the server, and the other device's copy of it updates it, never doubles it", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "first words")]);
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "better words")]);
    const notes = await w.rows("plan_notes");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ body: "better words", round: 1, quote: "Do one." });
  });

  test("Request changes sends every note once, with its quote and file:line, even when pressed twice or on two devices", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this"), w.note(one.plan_id, 1, "n2", "name the owner", "Check one.")]);
    const [a, b] = await Promise.all([w.answer(w.asAda, one.id, "changes"), w.answer(w.asAda, one.id, "changes")]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect([a, b].filter((r) => r.already_resolved)).toHaveLength(1);
    const messages = await w.sent();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("2 notes");
    expect(messages[0]).toContain(`${PATH}:4\n> Do one.\nsplit this`);
    expect(messages[0]).toContain(`${PATH}:7\n> Check one.\nname the owner`);
    expect((await w.rows("plan_notes")).every((n) => typeof n.sent_at === "number")).toBe(true);
  });

  test("a note sent stays as it was sent; a late save of it changes nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    await w.answer(w.asAda, one.id, "changes");
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "edited after")]);
    await w.t.mutation(api.dispatch.dispatch, { action: "removePlanNotes", args: [["n1"]] } as any).catch(() => {});
    expect((await w.rows("plan_notes"))[0]).toMatchObject({ body: "split this" });
  });

  test("a note stays with its round: one never sent on round 1 goes with round 2's Request changes, marked with its round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "old thought")]);
    const two = await w.ask(text("two"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 2, "n2", "new thought")]);
    expect((await w.rows("plan_notes")).map((n) => [n.client_id, n.round])).toEqual([["n1", 1], ["n2", 2]]);
    await w.answer(w.asAda, two.id, "changes");
    const [message] = await w.sent();
    expect(message).toContain("(round 1)");
    expect(message).toContain("old thought");
    expect(message).toContain("new thought");
  });

  test("a note on a round that does not exist is not saved", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 5, "n1", "from the future")]);
    expect(await w.rows("plan_notes")).toHaveLength(0);
  });
});

describe("the overview comment and what the press carries", () => {
  const overview = (planId: any, round: number, body: string, over: Record<string, unknown> = {}) => ({ client_id: `overview:${planId}:${round}`, round, quote: "", body, block_index: -1, created_at: NOW, updated_at: NOW, ...over });

  test("a comment on the whole plan alone allows Request changes, and leads the message without a line", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [overview(one.plan_id, 1, "The order of the steps is wrong")]);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ ok: true, notes: 1 });
    const [message] = await w.sent();
    expect(message).toContain("round 1: a comment on the whole plan.");
    expect(message).toContain("Comment on the whole plan:\nThe order of the steps is wrong");
    expect(message).not.toContain(`${PATH}:`);
  });

  test("it is one per person and round: its id says whose round it is, and a quote never sits in it", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [overview(one.plan_id, 1, "first"), overview(one.plan_id, 1, "second", { client_id: "overview:other" }), overview(one.plan_id, 1, "quoted", { quote: "Do one.", client_id: `overview:${one.plan_id}:1x` })]);
    await w.writeNotes(w.asAda, one.plan_id, [overview(one.plan_id, 1, "first, edited", { updated_at: NOW + 5 })]);
    const rows = await w.rows("plan_notes");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ body: "first, edited", block_index: -1, quote: "" });
  });

  test("it survives a reload and shows on the person's other devices: planReviewState sends it", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [overview(one.plan_id, 1, "Overall: split it")]);
    const state = await w.asAda.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id });
    expect(state.notes.map((n: any) => [n.block_index, n.quote, n.body])).toEqual([[-1, "", "Overall: split it"]]);
  });

  test("Approve takes the unsent notes and the comment along in the same message, and stamps them once", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "mind the rollback"), overview(one.plan_id, 1, "Go, with care")]);
    expect(await w.answer(w.asAda, one.id, "approve")).toMatchObject({ ok: true, answer: "approve", notes: 2 });
    const [message] = await w.sent();
    expect(message).toContain("Approved");
    expect(message).toContain("Start.");
    expect(message).toContain("1 note and a comment on the whole plan to take along:");
    expect(message).toContain("Go, with care");
    expect(message).toContain(`${PATH}:4\n> Do one.\nmind the rollback`);
    expect((await w.rows("plan_notes")).every((n) => typeof n.sent_at === "number")).toBe(true);
    expect(await w.answer(w.asAda, one.id, "approve")).toMatchObject({ already_resolved: true });
    expect(await w.sent()).toHaveLength(1);
  });

  test("Approve with nothing to carry says only Start", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    expect((await w.sent())[0]).not.toContain("to take along");
  });

  test("the press carries the window's notes: a save that never arrived still goes out with it", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const carried = [w.note(one.plan_id, 1, "late", "typed a moment ago"), overview(one.plan_id, 1, "and the whole")];
    expect(await w.answer(w.asAda, one.id, "changes", undefined, carried)).toMatchObject({ ok: true, notes: 2 });
    const [message] = await w.sent();
    expect(message).toContain("typed a moment ago");
    expect(message).toContain("and the whole");
    expect((await w.rows("plan_notes")).map((n) => n.client_id).sort()).toEqual([`overview:${one.plan_id}:1`, "late"].sort());
  });

  test("a refused press saves nothing it carried", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const two = await w.ask(text("two"));
    expect(await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "n1", "from the old card")])).toMatchObject({ refused: "superseded" });
    expect(await w.rows("plan_notes")).toHaveLength(0);
    expect(two.id).toBeTruthy();
  });

  test("a newer text of a note wins on the server, from whichever device wrote it last", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "written on B", "Do one.")].map((n) => ({ ...n, updated_at: NOW + 50 })));
    // Device A still holds the older copy and presses: its older text changes nothing.
    await w.answer(w.asAda, one.id, "changes", undefined, [{ ...w.note(one.plan_id, 1, "n1", "old copy on A"), updated_at: NOW + 10 }]);
    expect((await w.rows("plan_notes"))[0]).toMatchObject({ body: "written on B", updated_at: NOW + 50 });
    expect((await w.sent())[0]).toContain("written on B");
    expect((await w.sent())[0]).not.toContain("old copy on A");
  });

  test("two devices pressing at once send each note once", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const carried = [w.note(one.plan_id, 1, "n1", "same note")];
    const [a, b] = await Promise.all([w.answer(w.asAda, one.id, "changes", undefined, carried), w.answer(w.asAda, one.id, "changes", undefined, carried)]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect(await w.sent()).toHaveLength(1);
    expect(await w.rows("plan_notes")).toHaveLength(1);
  });
});

describe("a card is its own: the mark is on the row before anything else reads it", () => {
  const plain = (w: Awaited<ReturnType<typeof world>>, question: string) => w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s1", question, options: [{ label: "Approve" }, { label: "Request changes" }], blocking: true } as any);

  test("a plain question with the card's words, asked first, is not joined: the plan card is a row of its own", async () => {
    const w = await world();
    const same = await plain(w, "Review plan: Rollout, round 1");
    const one = await w.ask(text("one"));
    expect(one.id).not.toBe(same.id);
    const rows = await w.rows("session_decisions");
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r._id === same.id)?.plan_review).toBeUndefined();
    expect(rows.find((r) => r._id === one.id)?.plan_review).toMatchObject({ round: 1 });
  });

  test("a plain question with the card's words, asked after, does not rewrite the plan card", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const same = await plain(w, "Review plan: Rollout, round 1");
    expect(same.updated).toBe(false);
    const card = (await w.rows("session_decisions")).find((r) => r._id === one.id);
    expect(card?.options.map((o: any) => o.label)).toEqual(["Approve", "Request changes"]);
    expect(card?.plan_review).toMatchObject({ round: 1 });
  });

  test("the card is the session's people's alone: no role or area owner hears it first, and nothing is held for readers", async () => {
    const w = await world();
    await w.ask(text("one"));
    const [card] = await w.rows("session_decisions");
    expect(card).toMatchObject({ addressed: true, status: "pending" });
    expect(card.check_version).toBeUndefined();
    expect(card.stack_id).toBeUndefined();
    expect(card.default_option).toBeUndefined();
    expect(card.holder).toMatchObject({ kind: "user" });
  });
});

describe("the line a quote points at", () => {
  const doc = [
    "# Rollout", "", "## Step one", "Do **the bold thing** first.", "", "- a list item with `code`", "- see [the guide](https://example.com/guide) now", "1. numbered **step**", "",
    "| Step | Owner |", "| --- | --- |", "| Migrate | Ana |", "", "```sh", "bun install", "```", "", "> a quoted remark", "", "Do it.", "", "- Do it.", "",
  ].join("\n");

  test("a heading, bold text, a bullet, a link, a numbered step, a table row, a code line and a quote each name their source line", () => {
    expect(lineOf(doc, "Step one")).toBe(3);
    expect(lineOf(doc, "Do the bold thing first.")).toBe(4);
    expect(lineOf(doc, "a list item with code")).toBe(6);
    expect(lineOf(doc, "see the guide now")).toBe(7);
    expect(lineOf(doc, "numbered step")).toBe(8);
    expect(lineOf(doc, "Migrate\tAna")).toBe(12);
    expect(lineOf(doc, "Migrate | Ana")).toBe(12);
    expect(lineOf(doc, "bun install")).toBe(15);
    expect(lineOf(doc, "a quoted remark")).toBe(18);
  });

  test("a quote that fits more than one block equally names no line, unless its later lines tell the blocks apart", () => {
    const twice = "# A\n\n- Do it.\n- Then rest\n\n- Do it.\n- Then ship\n";
    expect(lineOf(twice, "Do it.\nThen ship")).toBe(6);
    expect(lineOf(twice, "Do it.")).toBeNull();
    expect(lineOf(doc, "Do it.")).toBeNull();
  });

  test("a block equal to the quote wins over an earlier one that only contains it", () => {
    const text = "# A\n\nWe should ship it today, then rest.\n\nShip it\n";
    expect(lineOf(text, "Ship it")).toBe(5);
    expect(lineOf(text, "ship it today")).toBe(3);
  });

  test("a bullet wrapped over two lines is one block, its markers and the hard wrap off", () => {
    const text = "# A\n\n- [ ] Roll out to the first\n  ring, then watch the **error** rate\n- Next item\n";
    expect(lineOf(text, "Roll out to the first ring, then watch the error rate")).toBe(3);
    expect(lineOf(text, "Next item")).toBe(5);
    expect(lineOf("Intro line\nwrapped on\n\n> quoted line one\n> quoted line two\n", "quoted line one quoted line two")).toBe(4);
  });

  test("inline code, bold and links inside a block do not hide it", () => {
    const text = "# A\n\nRun `bun test` and read [the **guide**](https://example.com/g) before __anything__.\n";
    expect(lineOf(text, "Run bun test and read the guide before anything.")).toBe(3);
    expect(lineOf(text, "read the guide")).toBe(3);
  });

  test("a table row and a fenced block each name their own line, the fence's blank lines and all", () => {
    const text = "# A\n\n| Step | Owner |\n| --- | --- |\n| Migrate | Ana |\n| Cutover | Bo |\n\n```sh\nbun install\n\nbun test\n```\n";
    expect(lineOf(text, "Cutover Bo")).toBe(6);
    expect(lineOf(text, "bun install")).toBe(9);
    expect(lineOf(text, "bun install\nbun test")).toBe(9);
    expect(lineOf(text, "bun test")).toBe(11);
  });

  test("a quote only contained by several blocks names no line, and by exactly one names that block", () => {
    const text = "# A\n\nWe ship it today.\n\nThey ship it later.\n\nOnly here: unique words.\n";
    expect(lineOf(text, "ship it")).toBeNull();
    expect(lineOf(text, "unique words")).toBe(7);
  });

  test("a repeated bullet names no line, and a quote the text no longer holds names none", () => {
    expect(lineOf("# A\n\n- Same\n\n## B\n\n- Same\n", "Same")).toBeNull();
    expect(lineOf("# A\n\n- Same\n", "Same")).toBe(3);
  });

  test("a quote the text no longer holds names no line", () => {
    expect(lineOf(doc, "gone words")).toBeNull();
    expect(lineOf(doc, "   ")).toBeNull();
  });
});

describe("what the page draws is what Approve names", () => {
  test("a plan that lives in a file draws the latest round's own text and its hash, whatever the doc's copy says", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => {
      const doc = (await ctx.db.query("docs").collect())[0];
      await ctx.db.patch(doc._id, { content: "# Rollout\n\nEdited by hand." });
    });
    const detail = await w.asAda.query(api.plans.webGet, { id: one.plan_id });
    expect(detail.doc_content).toBe(text("one"));
    expect(detail.doc_round_hash).toBe((await w.rows("plan_rounds"))[0].hash);
    await w.ask(text("two"));
    expect((await w.asAda.query(api.plans.webGet, { id: one.plan_id })).doc_content).toBe(text("two"));
  });

  test("a plan from plan mode is no file's: its page draws the doc, which a person may edit", async () => {
    const w = await world();
    const saved = await w.t.mutation(api.docs.create, { api_token: TOKEN, title: "", content: "# Plan\n\nFrom plan mode.", source: "plan_mode", conversation_id: "s1", project_path: FOLDER, source_file: "exitplan/conv-1/" } as any);
    const doc = await w.t.run(async (ctx) => ctx.db.get(saved.id));
    const detail = await w.asAda.query(api.plans.webGet, { id: doc!.plan_id as any });
    expect(detail.doc_content).toBe("# Plan\n\nFrom plan mode.");
    expect(detail.doc_round_hash).toBeUndefined();
  });

  test("a person who cannot read the session reads the doc's copy, not the round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.ids.conv, { is_private: true, team_visibility: undefined } as any);
    });
    const seen = await w.asBea.query(api.plans.webGet, { id: one.plan_id });
    expect(seen?.doc_round_hash).toBeUndefined();
  });
});

describe("access", () => {
  test("whoever reads the session reads the rounds, text and notes; nobody else does", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    const state = await w.asAda.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id });
    expect(state.notes).toHaveLength(1);
    expect((await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).notes).toHaveLength(0);
    expect(state.decisions[0].plan_review.round).toBe(1);
    expect(await w.asBea.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toMatchObject({ text: text("one") });
    expect(await w.asCy.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).toBeNull();
    expect(await w.asCy.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
  });

  test("a session made private takes the rounds and notes from the teammate who read them", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await w.asBea.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).not.toBeNull();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { is_private: true, team_visibility: undefined } as any));
    expect(await w.asBea.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
    expect(await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).toBeNull();
    expect(await w.asAda.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).not.toBeNull();
  });

  test("a person who cannot read the session writes no notes on its plan", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await expect(w.writeNotes(w.asCy, one.plan_id, [w.note(one.plan_id, 1, "n9", "hello")])).resolves.toBeDefined();
    expect(await w.rows("plan_notes")).toHaveLength(0);
  });
});

describe("a plan from plan mode", () => {
  const save = (w: Awaited<ReturnType<typeof world>>, body: string) => w.t.mutation(api.docs.create, { api_token: TOKEN, title: "", content: body, source: "plan_mode", conversation_id: "s1", project_path: FOLDER, source_file: "exitplan/conv-1/" } as any);

  test("every saved version is a round of the same plan, and the same text twice is one round", async () => {
    const w = await world();
    await save(w, text("one"));
    await save(w, text("one"));
    await save(w, text("two"));
    const rounds = await w.rows("plan_rounds");
    expect(rounds.map((r) => [r.round, r.text])).toEqual([[1, text("one")], [2, text("two")]]);
    expect(await w.rows("plans")).toHaveLength(1);
    expect(await w.rows("session_decisions")).toHaveLength(0);
  });
});

describe("the other kinds keep their rules", () => {
  test("a session's own blocking card with no page is still refused once the rule is on, and a card with a page and readers still waits for them", () => {
    expect(pagelessCardRefusal({ blocking: true }, true)).toContain("carries a page");
    expect(pagelessCardRefusal({ blocking: true, report_slug: "a-page" }, true)).toBeNull();
    expect(readCheckApplies({ check: true, report_slug: "a-page" })).toBe(true);
    expect(readCheckApplies({ check: true })).toBe(false);
  });

  test("the plan review card is the server's: asked with no page and no readers, it is open at once, and a session's `ask` cannot mark a card as one", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect((await w.rows("session_decisions"))[0]).toMatchObject({ status: "pending", plan_review: { round: 1 } });
    const asked = await w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s1", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], blocking: true, plan_review: { plan_id: one.plan_id, round: 1, hash: "x" } } as any).catch((e: Error) => ({ error: e.message }));
    expect(asked.error).toBeTruthy();
  });

  test("a card that is not a plan review answers through the generic path as before", async () => {
    const w = await world();
    const id = await w.t.run(async (ctx) => {
      const d = await ctx.db.insert("session_decisions", { conversation_id: w.ids.conv, session_id: "s1", user_id: w.ids.ada, asked_user_ids: [w.ids.ada], short_id: "sd-90", question: "Go?", options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW } as any);
      await ctx.db.insert("decision_inbox", { decision_id: d, user_id: w.ids.ada, status: "pending", created_at: NOW } as any);
      return d;
    });
    await w.asAda.mutation(api.sessionDecisions.resolve, { decision_id: id, status: "answered", answer_index: 0 });
    expect((await w.rows("session_decisions"))[0]).toMatchObject({ status: "answered", answer_index: 0 });
  });
});

describe("deleting what a plan review made", () => {
  test("rounds and notes go with their session", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    const { CONVERSATION_ROW_TABLES } = await import("./lib/conversationRows");
    expect(CONVERSATION_ROW_TABLES.map((t) => t[0])).toEqual(expect.arrayContaining(["plan_rounds", "plan_notes"]));
  });
});

describe("one person's press sends that person's notes", () => {
  test("another person's unsent notes are not sent under the presser's name, and stay theirs to send", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    // Bea is asked too: she may write notes on the plan and answer its card.
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "a1", "ada's note")]);
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft", "Check one.")]);
    expect((await w.rows("plan_notes")).map((n) => n.client_id).sort()).toEqual(["a1", "b1"]);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ ok: true, notes: 1 });
    const [message] = await w.sent();
    expect(message).toContain("ada's note");
    expect(message).not.toContain("bea's draft");
    const after = await w.rows("plan_notes");
    expect(after.find((n) => n.client_id === "b1")?.sent_at).toBeUndefined();
    expect(typeof after.find((n) => n.client_id === "a1")?.sent_at).toBe("number");
  });

  test("Request changes counts only the presser's own notes", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft")]);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ refused: "no_notes" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });

  test("the state a person reads holds their own notes and the sent ones, never another person's draft", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "a1", "ada's note")]);
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft")]);
    const ids = async (as: typeof w.asAda) => (await as.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).notes.map((n: any) => n.client_id).sort();
    expect(await ids(w.asAda)).toEqual(["a1"]);
    expect(await ids(w.asBea)).toEqual(["b1"]);
    await w.answer(w.asAda, one.id, "changes");
    expect(await ids(w.asBea)).toEqual(["a1", "b1"]);
  });
});

describe("two windows of one person, told apart without their clocks", () => {
  const save = (w: Awaited<ReturnType<typeof world>>, planId: any, d: Record<string, unknown>) => w.writeNotes(w.asAda, planId, [{ client_id: "n1", round: 1, quote: "Do one.", block_index: 1, created_at: NOW, body: "", ...d }]);
  const notes = async (w: Awaited<ReturnType<typeof world>>) => (await w.rows("plan_notes")).sort((a, b) => a.client_id.localeCompare(b.client_id));

  test("the same window's newer text wins by its own clock, an older one changes nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "second", updated_at: NOW - 10, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "older", updated_at: NOW - 20, writer: "A", rev: 1 });
    await save(w, one.plan_id, { body: "newer", updated_at: NOW - 5, writer: "A", rev: 1 });
    expect(await notes(w)).toMatchObject([{ body: "newer", rev: 2, writer: "A" }]);
  });

  test("another window is accepted when it built on the revision held, whatever its clock says", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "from A", updated_at: NOW - 5, writer: "A", rev: 0 });
    // B's clock is far behind A's, and B read revision 1.
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 900_000, writer: "B", rev: 1 });
    expect(await notes(w)).toMatchObject([{ client_id: "n1", body: "from B", rev: 2, writer: "B" }]);
  });

  test("a window that built on an older revision keeps both texts: its own as a note beside the first, once however often it arrives", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "from A", updated_at: NOW - 5, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 1, writer: "B", rev: 0 });
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 1, writer: "B", rev: 0 });
    const held = await notes(w);
    expect(held.map((n) => [n.client_id, n.body])).toEqual([["n1", "from A"], ["n1~B", "from B"]]);
    expect(held[1]).toMatchObject({ quote: "Do one.", block_index: 1 });
    // B goes on editing: its own note follows, the first stays.
    await save(w, one.plan_id, { body: "B again", updated_at: NOW, writer: "B", rev: 0 });
    expect((await notes(w)).map((n) => [n.client_id, n.body])).toEqual([["n1", "from A"], ["n1~B", "B again"]]);
  });

  test("the same words are never copied, and a window that sends none of this behaves as before", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "same", updated_at: NOW - 5, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "same", updated_at: NOW - 1, writer: "B", rev: 0 });
    expect(await notes(w)).toHaveLength(1);
    await save(w, one.plan_id, { body: "old client", updated_at: NOW - 1 });
    expect(await notes(w)).toMatchObject([{ body: "old client" }]);
    await save(w, one.plan_id, { body: "too old", updated_at: NOW - 100 });
    expect(await notes(w)).toMatchObject([{ body: "old client" }]);
  });
});

describe("a save that reaches a note already sent", () => {
  const draft = (planId: any, body: string, over: Record<string, unknown> = {}) => ({ client_id: "n1", round: 1, quote: "Do one.", block_index: 1, created_at: NOW, updated_at: NOW, body, writer: "A", rev: 1, ...over });

  test("other words become a new unsent note that goes with the next press, the same words change nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this", { rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this")]);
    expect(await w.rows("plan_notes")).toHaveLength(1);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "typed during the press")]);
    const held = (await w.rows("plan_notes")).sort((a, b) => a.client_id.localeCompare(b.client_id));
    expect(held.map((n) => [n.client_id, n.body, n.sent_at === undefined])).toEqual([["n1", "split this", false], ["n1~A", "typed during the press", true]]);
    const two = await w.ask(text("two"));
    await w.answer(w.asAda, two.id, "changes");
    expect((await w.sent())[1]).toContain("typed during the press");
  });

  test("a repeated delivery of a text already sent, on a note of its own, makes no second copy", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from A", { rev: 0 })]);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from B", { writer: "B", rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    expect(await w.rows("plan_notes")).toHaveLength(2);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from B", { writer: "B", rev: 0 })]);
    expect(await w.rows("plan_notes")).toHaveLength(2);
  });

  test("a delete of a sent note does nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this", { rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    await w.asAda.mutation(api.dispatch.dispatch, { action: "removePlanNotes", args: [["n1"]] });
    expect(await w.rows("plan_notes")).toHaveLength(1);
  });
});

describe("one rule for what a plan's page draws", () => {
  const edit = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    const doc = (await ctx.db.query("docs").collect())[0];
    await ctx.db.patch(doc._id, { content: "# Rollout\n\nEdited by hand." });
    return doc._id;
  });
  const seen = async (w: Awaited<ReturnType<typeof world>>, planId: any) => (await w.asAda.query(api.plans.webGet, { id: planId }));

  test("while the agent waits, was sent changes or was dismissed, the page and the document draw the round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const docId = await edit(w);
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("one"));
    expect((await w.asAda.query(api.docs.webGet, { id: String(docId) })).content).toBe(text("one"));
    // The docs page reads its detail through taskMining.webGetDocDetail: the same document, the same rule.
    expect((await w.asAda.query(api.taskMining.webGetDocDetail, { id: String(docId) }))?.content).toBe(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    await w.answer(w.asAda, one.id, "changes");
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("one"));
    const two = await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(two.id, { status: "dismissed" } as any));
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("two"));
  });

  test("once nobody revises it (approved, taken back, session ended) it is an ordinary plan: the document is drawn and an edit shows", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await edit(w);
    await w.answer(w.asAda, one.id, "approve");
    const approved = await seen(w, one.plan_id);
    expect(approved.doc_content).toBe("# Rollout\n\nEdited by hand.");
    expect(approved.doc_round_hash).toBeUndefined();
    const docRow = (await w.t.run(async (ctx) => ctx.db.query("docs").collect()))[0];
    expect((await w.asAda.query(api.taskMining.webGetDocDetail, { id: String(docRow._id) }))?.content).toBe("# Rollout\n\nEdited by hand.");
    const two = await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(two.id, { status: "withdrawn" } as any));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeUndefined();
    const three = await w.ask(text("three"));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeDefined();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { ended_at: NOW } as any));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeUndefined();
    expect(three.round).toBe(3);
  });

  test("a new round replaces the document's text with the file's: an edit made after approval is gone from the document, the earlier text stays in its round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    const docId = await edit(w);
    await w.ask(text("two"));
    expect((await w.t.run(async (ctx) => ctx.db.get(docId)))?.content).toContain("Do two.");
    expect((await w.rows("plan_rounds")).map((r) => r.text)).toEqual([text("one"), text("two")]);
  });

  test("a person who reads the session but not the document still reads the round and its hash", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => {
      const doc = (await ctx.db.query("docs").collect())[0];
      await ctx.db.patch(doc._id, { workspace: "user:someone-else" } as any);
    });
    const bea = await w.asBea.query(api.plans.webGet, { id: one.plan_id });
    expect(bea?.doc_content).toBe(text("one"));
    expect(bea?.doc_round_hash).toBe((await w.rows("plan_rounds"))[0].hash);
  });
});
