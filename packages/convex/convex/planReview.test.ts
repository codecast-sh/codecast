// A plan review: `cast plan review <file>` puts a file's text up as a round, the plan's people approve it or send
// their notes back, and the answer is checked on the server against the round. The kind is a light decision: it uses
// the decisions' queue, wake and notification, and skips the page and the readers, which every other kind keeps.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { PLAN_FILE_MAX_BYTES } from "./lib/planReview";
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
  const answer = (as: typeof asAda, decision: any, action: "approve" | "changes", hash?: string) => as.mutation(api.reviewNotes.planReviewAnswer, { decision_id: String(decision), action, hash });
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

describe("access", () => {
  test("whoever reads the session reads the rounds, text and notes; nobody else does", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    const state = await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id });
    expect(state.notes).toHaveLength(1);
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
