// A priority history stays under Convex's per-query read cap (4,096
// documents on this backend) in the list's worst-case world
// (priorityReadBudget.testkit), read for one workspace or every one, with
// typing at its caps and its milestone links followed (priorityHistory.ts).
import { expect, setDefaultTimeout, test } from "bun:test";
import { HISTORY_CONVERSATION_CAP, HISTORY_REACH_READS, HISTORY_SESSION_DAYS_CAP, TEAMMATE_PRIORITIES_CAP } from "./priorityRead";
import { countSessionSend } from "./lib/sessionSendDaily";
import { DOCS_BUDGET, DOCS_CAP, NOW, world } from "./priorityReadBudget.testkit";

setDefaultTimeout(180_000);

test("a history at the teammate cap, of one workspace or every one, follows milestone links within its ref budget and stays under the read cap with typing at the caps", async () => {
  // Every milestone's task in a plan and a milestone naming a session: each ref reads its task and plan, or a lookup.
  const { t, ada, bea, history } = await world(TEAMMATE_PRIORITIES_CAP, ["Acme", "Beta"], 0, true);
  const quiet = await history();
  console.log(`priority history, no typing: ${quiet.calls} db calls, ${quiet.docs} documents`);
  expect(quiet.docs).toBeLessThan(DOCS_BUDGET);
  // No typing, no lanes: nothing marks a priority the reach left out.
  expect(quiet.out.lanes).toEqual([]);

  // Bea and Ada each type the most a history reads of one person beside teammates: a message a day in each of
  // their first-made sessions on each of the last days, so Bea's are her top-ranked priorities', the ones reach
  // follows first.
  await t.run(async (ctx: any) => {
    for (const user of [bea, ada]) {
      const convs = (await ctx.db.query("conversations").collect()).filter((c: any) => String(c.user_id) === String(user)).slice(0, HISTORY_CONVERSATION_CAP / 2);
      for (let i = 0; i < HISTORY_SESSION_DAYS_CAP / 2; i++) {
        const c = convs[i % convs.length];
        const timestamp = NOW - 1_000 - Math.floor(i / convs.length) * 86_400_000;
        const message = await ctx.db.insert("messages", { conversation_id: c._id, role: "user", content: "x", timestamp });
        await ctx.db.insert("user_sends", { user_id: user, team_id: c.team_id, conversation_id: c._id, message_id: message, timestamp, words: 1, text: "x", clipped: false });
        await countSessionSend(ctx, { user_id: user, conversation_id: c._id, timestamp });
      }
    }
  });
  // Bea's #1 holds 5 sessions and reaches 13 more: its tasks' 8, its plans' 4 current ones and the one a milestone names.
  const top = await t.run(async (ctx: any) => {
    const p = (await ctx.db.query("priorities").collect()).find((x: any) => String(x.user_id) === String(bea) && x.ai_rank === 1);
    const held = (await ctx.db.query("conversations").collect()).filter((c: any) => String(c.priority_id) === String(p._id)).map((c: any) => String(c._id));
    const reached: string[] = [];
    for (const ref of p.steps.flatMap((s: any) => s.refs)) {
      if (ref.kind === "session") reached.push(String((await ctx.db.query("conversations").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first())._id));
      const task = ref.kind === "task" ? await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first() : null;
      if (task) reached.push(...task.conversation_ids.map(String), String((await ctx.db.get(task.plan_id)).current_session_id));
    }
    const typed = (await ctx.db.query("user_sends").collect()).filter((x: any) => String(x.user_id) === String(bea));
    const typedIn = (ids: string[]) => typed.filter((x: any) => ids.includes(String(x.conversation_id))).length;
    return { short_id: p.short_id, reached: reached.length, held: typedIn(held), all: typedIn([...held, ...reached]) };
  });
  expect(top.reached).toBe(13);
  expect(top.all).toBeGreaterThan(top.held);
  // The CLI reads one workspace; web and phone read every workspace.
  const ws = await t.run(async (ctx: any) => (await ctx.db.query("priorities").collect()).find((p: any) => String(p.user_id) === String(bea)).workspace);
  for (const workspace of [ws, undefined]) {
    const busy = await history(workspace);
    console.log(`priority history ${workspace ? "of one workspace" : "of every workspace"}, typing at the caps: ${busy.calls} db calls, ${busy.docs} documents`);
    expect(busy.docs).toBeLessThan(DOCS_CAP);
    expect(busy.out.lanes.find((l: any) => l.key === top.short_id)?.total).toBe(top.all);
  }
});

test("a history whose priorities each name many milestones follows them up to HISTORY_REACH_READS reads and stays under the read cap with typing at the caps", async () => {
  const { t, ada, bea, history } = await world(TEAMMATE_PRIORITIES_CAP, ["Acme", "Beta"], 0, true, 25);
  await t.run(async (ctx: any) => {
    for (const user of [bea, ada]) {
      const convs = (await ctx.db.query("conversations").collect()).filter((c: any) => String(c.user_id) === String(user)).slice(0, HISTORY_CONVERSATION_CAP / 2);
      for (let i = 0; i < HISTORY_SESSION_DAYS_CAP / 2; i++) {
        const c = convs[i % convs.length];
        await countSessionSend(ctx, { user_id: user, conversation_id: c._id, timestamp: NOW - 1_000 - Math.floor(i / convs.length) * 86_400_000 });
      }
    }
  });
  for (const workspace of [undefined]) {
    const busy = await history(workspace);
    console.log(`priority history, ${HISTORY_REACH_READS} reads of links, typing at the caps: ${busy.calls} db calls, ${busy.docs} documents`);
    expect(busy.docs).toBeLessThan(DOCS_CAP);
  }
});
