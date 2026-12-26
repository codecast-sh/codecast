// The silent state correction: what it writes, what it costs, and that a run can be previewed and undone.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { CHECK_WORST_USD, CHECKS_CAP_USD, PREVIEW_MAX } from "./modelOutageBackfill";
import { T0, waits } from "./modelOutageBackfill.testkit";

setDefaultTimeout(60_000);

describe("modelOutageBackfill checks", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  const realFallback = process.env.OPENROUTER_API_KEY;
  let calls = 0;
  let onCall: () => Promise<unknown> | void;
  let tokens = 1;
  let verdict = "needs_input";
  beforeEach(() => {
    calls = 0; tokens = 1; verdict = "needs_input"; onCall = () => {};
    process.env.ANTHROPIC_API_KEY = "test-key";
    delete process.env.OPENROUTER_API_KEY;
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      // Only the settle's own call counts: a job another file left running may ask the model too.
      if (init.body.includes("VERDICT: <needs_input")) { calls++; await onCall(); }
      return Response.json({ content: [{ type: "text", text: `VERDICT: ${verdict}\nSUMMARY: Choose a price band` }], usage: { input_tokens: tokens, output_tokens: 0 } });
    }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
    if (realFallback !== undefined) process.env.OPENROUTER_API_KEY = realFallback;
  });

  /** `n` sessions under a role that nobody judged, each with words to read, and Riley's own judged one. */
  async function missed(n: number) {
    const w = await waits(n, false);
    await w.t.run(async (ctx) => {
      for (const id of w.hands) {
        await ctx.db.patch(id, { settle_verdict: undefined, settle_verdict_at: undefined, idle_summary: "Before" });
        await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Which price band?", timestamp: 1 } as any);
      }
    });
    const rows = () => w.t.run((ctx) => Promise.all(w.hands.map((id) => ctx.db.get(id)))) as Promise<any[]>;
    const checks = (args: object = {}) => w.t.action(internal.modelOutageBackfill.checks, { since: 0, dry_run: false, ...args });
    const undo = (run: number, dry_run = false) => w.t.action(internal.modelOutageBackfill.undoChecks, { run, dry_run });
    const saved = () => w.t.run((ctx) => ctx.db.query("settle_corrections").collect());
    return { ...w, rows, run: checks, undo, saved };
  }

  test("a dry run counts what it would ask about and what it would leave, calls no model and writes nothing", async () => {
    const w = await missed(10);
    await w.t.run(async (ctx) => {
      const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
      await ctx.db.patch(session._id, { agent_status: "dormant" });
    });
    const before = await w.rows();
    const out = await w.run({ dry_run: true });
    expect(out).toMatchObject({ due: 11, answered: 0, cost_usd: 0, owners: [w.user], notes: { would_ask: 10, left_declared: 1 }, ended: "done" });
    expect([calls, await w.rows(), await w.saved()]).toEqual([0, before, []]);
  });

  test("a real run corrects each session, tells nobody, and undoes to exactly what was there", async () => {
    const w = await missed(10);
    // One closed by a viewer and one by its runner, both woken since: an ask brings them back.
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_viewer_triage", { user_id: w.user, conversation_id: w.hands[1], inbox_closed_at: 5, inbox_stashed_at: 5, inbox_stash_hidden: true, updated_at: 5 });
      await ctx.db.patch(w.hands[2], { inbox_closed_at: 5, inbox_stashed_at: 5, inbox_stash_hidden: true } as any);
      await ctx.db.patch(w.hands[1], { team_visibility: "full", is_private: false, team_owner_team_id: (await ctx.db.query("teams").first())!._id } as any);
    });
    const triage = () => w.t.run((ctx) => ctx.db.query("session_viewer_triage").collect());
    const [before, closes] = [await w.rows(), await triage()];
    const out = await w.run();
    expect(out).toMatchObject({ answered: 10, notes: { verdict_needs_input: 10 }, owners: [w.user], ended: "done" });
    expect((await w.rows()).map((c) => [c.settle_verdict, c.idle_summary])).toEqual(Array(10).fill(["needs_input", "Choose a price band"]));
    expect([(await triage())[0].inbox_stashed_at, (await w.rows())[2].inbox_stashed_at]).toEqual([undefined, undefined]);
    expect([await w.sent(), await w.checks()]).toEqual([[], []]);

    expect(await w.undo(out.run!, true)).toEqual({ undone: 10, moved_on: 0, back_to_waiting: 0 });
    expect(await w.saved()).toHaveLength(10);
    expect(await w.undo(out.run! + 1)).toEqual({ undone: 0, moved_on: 0, back_to_waiting: 0 });
    expect(await w.undo(out.run!)).toEqual({ undone: 10, moved_on: 0, back_to_waiting: 0 });
    expect([await w.rows(), await triage(), await w.saved()]).toEqual([before, closes, []]);
  });

  test("an undo leaves a session that moved on or was judged since, and counts the ones that wait again", async () => {
    const w = await missed(3);
    verdict = "done";
    const { run } = await w.run();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.hands[0], { updated_at: Date.now() });
      await ctx.db.patch(w.hands[1], { settle_verdict: "needs_input", settle_verdict_at: Date.now() + 1 });
    });
    expect(await w.undo(run!, true)).toEqual({ undone: 1, moved_on: 2, back_to_waiting: 1 });
    expect(await w.undo(run!)).toEqual({ undone: 1, moved_on: 2, back_to_waiting: 1 });
    expect((await w.rows()).map((c) => c.settle_verdict)).toEqual(["done", "needs_input", undefined]);
  });

  test("a run that stopped goes on from the total it returned, with the same cap and nobody counted twice", async () => {
    const w = await missed(20);
    tokens = 13_000;
    const first = await w.run({ cap_usd: 10 * CHECK_WORST_USD });
    expect(first).toMatchObject({ ended: "cap", owners: [w.user] });
    const { ended, run, ...so_far } = first;
    const rest = await w.run({ so_far, run });
    expect(rest).toMatchObject({ ended: "done", run, answered: 20, owners: [w.user], notes: { verdict_needs_input: 20 } });
    expect(rest.cost_usd).toBeGreaterThan(first.cost_usd);
    expect(await w.undo(run!, true)).toMatchObject({ undone: 20 });
    expect(await w.run({ so_far: { ...so_far, cost_usd: CHECKS_CAP_USD }, run })).toMatchObject({ ended: "cap" });
  });

  test("it stops before a group that could pass $2, and says what it spent", async () => {
    const w = await missed(40);
    tokens = 13_000; // just under the most one call is reckoned to cost
    expect(await w.run({ so_far: { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: CHECKS_CAP_USD } })).toMatchObject({ ended: "cap" });
    expect(calls).toBe(0);
    const cap_usd = 20 * CHECK_WORST_USD;
    const out = await w.run({ cap_usd });
    expect(out.ended).toBe("cap");
    expect(out.cost_usd).toBeLessThanOrEqual(cap_usd);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBe(out.answered);
    expect(calls).toBeLessThan(40);
    expect(await w.saved()).toHaveLength(calls);
  });

  test("a session that goes on while the model reads it keeps its own state", async () => {
    const w = await missed(1);
    onCall = () => w.t.run((ctx) => ctx.db.patch(w.hands[0], { updated_at: T0 + 5 }));
    expect(await w.run()).toMatchObject({ answered: 1, notes: { left_moved_on: 1 } });
    expect((await w.rows())[0].settle_verdict).toBeUndefined();
    expect(await w.saved()).toEqual([]);
  });

  test("a finished verdict closes nothing for a pull request that ended, as a live one would", async () => {
    const w = await missed(2);
    verdict = "done";
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.user, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any);
      for (const [i, id] of w.hands.entries()) {
        const pr = await ctx.db.insert("pull_requests", { user_id: w.user, provider: "github", repository: "acme/app", number: i, title: "Fix", state: "merged", merged_at: Date.now() - 60_000, created_at: 1, updated_at: 1 } as any);
        await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: id, tier: "committed", created_at: 1, updated_at: 1 } as any);
      }
    });
    const clears = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /clearForSettledSession/.test(j.name)).length);
    expect(await w.run()).toMatchObject({ notes: { verdict_done: 2 } });
    expect(await clears()).toBe(0);
    await w.t.mutation(internal.idleSummary.setIdleSummary, { conversation_id: w.hands[0], settle_verdict: "done" });
    expect(await clears()).toBe(1);
  });

  test("a preview returns the verdicts and saves nothing", async () => {
    const w = await missed(2);
    const before = await w.rows();
    const out = await w.t.action(internal.modelOutageBackfill.previewChecks, { ids: [...w.hands, w.refuted] });
    expect(out.sessions).toMatchObject([
      { conversation_id: w.hands[0], verdict: "needs_input", summary: "Choose a price band", waiting: true },
      { conversation_id: w.hands[1], verdict: "needs_input" },
      { conversation_id: w.refuted, left: "current" },
    ]);
    expect(out.cost_usd).toBeGreaterThan(0);
    expect([calls, await w.rows(), await w.saved()]).toEqual([2, before, []]);
    await expect(w.t.action(internal.modelOutageBackfill.previewChecks, { ids: Array(PREVIEW_MAX + 1).fill(w.hands[0]) })).rejects.toThrow("at most");
  });
});
