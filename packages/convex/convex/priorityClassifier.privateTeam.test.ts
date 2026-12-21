// The per-session classifier on a private session in a team (priorityClassifier.ts classifierInput, lib/priorityLinks
// linkSession, lib/prioritySessionVisibility inOwnTeamFolder): it is offered its owner's own priorities in that team as
// well as its personal ones, and filed there across, which no teammate reads and the team's pass neither reads nor lets go.
import { describe, expect, setDefaultTimeout, afterEach, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { nextShortId } from "./counters";
import { H, pass, stubModel, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const model = stubModel();
afterEach(() => setSystemTime());
const fn = internal as any;
type World = Awaited<ReturnType<typeof world>>;

const isClassifier = (prompt: string) => prompt.includes("# The session");
const answer = (choice: string) => JSON.stringify({ reason: "fits", choice });
const taskRef = (id: string) => ({ kind: "task" as const, id, by: "pass" as const });

/** The world with the classifier on in Acme, Ana's tasks and plan there, and her priorities: two in Acme, one personal, one set aside; Ben's in Acme. */
async function classifierWorld(flag = true) {
  const w = await world();
  const ids = await w.t.run(async (ctx) => {
    await ctx.db.patch(w.acme, { features: { priorities: true, ...(flag ? { priority_classifier: true } : {}) } } as any);
    const project = await ctx.db.insert("projects", { title: "Evals", workspace: w.team, user_id: w.ana, created_at: 1, updated_at: 1 } as any);
    const plan = await ctx.db.insert("plans", { short_id: "pl-7", title: "Grader rollout", status: "active", workspace: w.team, user_id: w.ana, created_at: 1, updated_at: 1 } as any);
    await ctx.db.insert("tasks", { short_id: "ct-11", title: "Retry flaky grader calls", status: "in_progress", workspace: w.team, user_id: w.ana, plan_id: plan, project_id: project, created_at: 1, updated_at: 1 } as any);
    const prio = async (user: Id<"users">, workspace: string, title: string, refs: unknown[] = [], status = "active", last = w.now) =>
      ctx.db.insert("priorities", {
        user_id: user, workspace, short_id: await nextShortId(ctx.db, "pri"), title, summary: `${title}, going`, status, ai_rank: 1, refs,
        first_seen_at: 1, last_active_at: last, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      } as any);
    const grader = await prio(w.ana, w.team, "Trusted evals", [taskRef("ct-11")]);
    const deploys = await prio(w.ana, w.team, "Simple deploys", [], "active", w.now - H);
    const personal = await prio(w.ana, `user:${w.ana}`, "Laptop stops crashing");
    const asideP = await prio(w.ana, w.team, "Old migration", [], "set_aside");
    const bens = await prio(w.ben, w.team, "Ben's launch");
    return { grader, deploys, personal, asideP, bens };
  });
  return { ...w, ...ids };
}

/** Runs what a write scheduled to run now (the classify action and its settle). */
async function drain(w: World) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await w.t.finishInProgressScheduledFunctions();
  }
}

const title = async (w: World, conv: Id<"conversations">, text: string) => {
  await w.t.mutation(fn.titleGeneration.setTitleAndSubtitle, { conversation_id: conv, title: text, subtitle: "sub" });
  await drain(w);
};
const classifications = (w: World, conv?: Id<"conversations">) =>
  w.t.run(async (ctx) => (await ctx.db.query("priority_classifications").collect()).filter((r) => !conv || r.conversation_id === conv));

describe("a private session in a team", () => {
  test("a private session in a team is offered its owner's priorities there too and filed across, which no teammate reads and the team's pass neither reads nor lets go", async () => {
    const w = await classifierWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.teamConv, { is_private: true, team_visibility: "private" }));
    const grader = (await w.t.run((ctx: any) => ctx.db.get(w.grader)))!.short_id;
    let prompt = "";
    model.reply = (p) => ((prompt = p), answer(grader));
    await title(w, w.teamConv, "Retry the flaky grader, privately");
    // Its own workspace's priorities and its owner's in the team it sits in; never a teammate's.
    expect(prompt).toContain("Laptop stops crashing");
    expect(prompt).toContain("Trusted evals");
    expect(prompt).not.toContain("Ben's launch");
    expect((await classifications(w, w.teamConv)).map((r) => [r.workspace, r.status])).toEqual([[`user:${w.ana}`, "placed"]]);
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_set_by: "classifier", priority_across: true });
    // Ben, her teammate, reads the priority (through a session of hers shared with the team) but not the private session.
    await w.t.run((ctx: any) => ctx.db.patch(w.oldConv, { priority_id: w.grader, priority_set_by: "person" }));
    const asBen = w.t.withIdentity({ subject: `${w.ben}|session` });
    const shown = await asBen.query((api as any).priorities.show, { short_id: grader });
    expect(shown.sessions.map((c: any) => c.short_id)).toEqual(["jx7old"]);
    expect((await w.t.withIdentity({ subject: `${w.ana}|session` }).query((api as any).priorities.show, { short_id: grader })).sessions.map((c: any) => c.short_id)).toContain("jx7team");
    // The team's pass neither reads it nor lets it go.
    await w.send(w.ana, w.teamConv, w.now - H, "the secret private plan");
    await w.send(w.ana, w.oldConv, w.now - H, "team work");
    model.reply = () => JSON.stringify({ priorities: [], unassigned: [] });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    for (const p of model.prompts.filter((p) => !isClassifier(p))) expect(p).not.toContain("the secret private plan");
    expect(await w.conversation(w.teamConv)).toMatchObject({ priority_id: w.grader, priority_across: true });
  });

});
