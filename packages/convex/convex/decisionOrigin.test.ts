// A decision's origin (lib/decisionOrigin): the words a person typed that set
// its work going, found by walking from the asking session up through whatever
// spawned it, and the hops from there to the card.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { formatDecisionAnswer, recRoomKey } from "@codecast/shared/contracts";
import { originGap, originSteps } from "@codecast/shared/contracts/decisionOrigin";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "d".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

const conv = (user: any, sid: string, title: string, at: number, extra: Record<string, unknown> = {}) => ({
  user_id: user, agent_type: "claude_code", session_id: sid, title, started_at: at, updated_at: at, message_count: 2,
  is_private: true, status: "active", project_path: "/repo", ...extra,
});

/** A message a person wrote, with the send-log row the server writes beside it (lib/userSend). */
async function says(ctx: any, user: any, conversation_id: any, content: string, timestamp: number, log: Record<string, unknown> = {}) {
  const message_id = await ctx.db.insert("messages", { conversation_id, role: "user", content, timestamp, nav_prompt: true });
  await ctx.db.insert("user_sends", { user_id: user, conversation_id, message_id, timestamp, words: 3, text: content, clipped: false, ...log });
}

async function seed() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    // Ana drives the root session; it spawns a worker that asks.
    const root = await ctx.db.insert("conversations", conv(ana, "sess-root", "Pricing work", now - 60_000) as any);
    await says(ctx, ana, root, "Make the pricing page say the annual plan is 20% off, and ask me before it ships.", now - 50_000);
    await ctx.db.insert("messages", { conversation_id: root, role: "assistant", content: "On it.", timestamp: now - 49_000 } as any);
    // A machine-delivered line after the spawn is never the person's words.
    await ctx.db.insert("messages", { conversation_id: root, role: "user", content: '<session-message from="jx1">done</session-message>', timestamp: now - 10_000, nav_prompt: true } as any);
    const worker = await ctx.db.insert("conversations", conv(ana, "sess-worker", "Annual discount copy", now - 40_000, { spawned_by_conversation_id: root, parent_conversation_id: root }) as any);
    await ctx.db.insert("messages", { conversation_id: worker, role: "user", content: "Brief: change the pricing copy.", timestamp: now - 39_000, nav_prompt: true } as any);
    return { ana, root, worker };
  });
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-worker", question: "Ship the 20% copy?",
    options: [{ label: "Ship", description: "x" }, { label: "No", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  const detail = () => t.withIdentity({ subject: `${String(ids.ana)}|test` }).query(api.sessionDecisions.getWithDoc, { decision_id: asked.id });
  return { t, ...ids, id: asked.id as string, detail };
}

test("a spawned worker's card names the person's words in the session that spawned it, whole", async () => {
  const { detail, root, worker } = await seed();
  const d: any = await detail();
  expect(d.origin.raw).toMatchObject({
    kind: "message",
    text: "Make the pricing page say the annual plan is 20% off, and ask me before it ships.",
    by_name: "Ana",
    conversation_id: String(root),
    conversation_title: "Pricing work",
  });
  expect(d.origin.hops.map((h: any) => [h.kind, h.conversation_id, h.launched])).toEqual([
    ["session", String(root), false],
    ["session", String(worker), true],
  ]);
});

/** Bob may read the card (it was asked of him too) but opens none of Ana's private sessions. */
async function withBob(t: any, id: string) {
  const bob = await t.run((ctx: any) => ctx.db.insert("users", { name: "Bob" } as any));
  const ana = await t.run(async (ctx: any) => {
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { asked_user_ids: [row.user_id, bob] });
    return row.user_id;
  });
  const as = (u: any) => t.withIdentity({ subject: `${String(u)}|test` }).query(api.sessionDecisions.getWithDoc, { decision_id: id });
  return { bob, ana, as };
}

test("a reader of the card who cannot open the sessions gets no words from them, only that they stand there", async () => {
  const { t, id } = await seed();
  const { bob, as } = await withBob(t, id);
  const d: any = await as(bob);
  expect(d).not.toBeNull();
  expect(d.origin.raw).toBeNull();
  expect(d.origin.hops.every((h: any) => h.kind !== "session" || (!h.readable && h.title === undefined))).toBe(true);
});

test("a task filed from a call: its creator reads the call's words, a reader who may not read the call gets neither title nor summary", async () => {
  const { t, id, ana } = await seed();
  await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Ana's team" } as any);
    const call = await ctx.db.insert("transcripts", { room_key: recRoomKey("a1b2c3d4e5f6"), team_id: team, started_by: ana, status: "ended", started_at: Date.now() - 1000, title: "Private pricing call", summary: "We agreed to 20% off annual." } as any);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-10", status: "open", source: "meeting", from_call: call, description: "Secret body", created_at: Date.now(), updated_at: Date.now() } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: task });
  });
  const { bob, as } = await withBob(t, id);
  const mine: any = await as(ana);
  expect(mine.origin.raw).toMatchObject({ kind: "call", summary: "We agreed to 20% off annual." });
  const his: any = await as(bob);
  expect(his.origin.raw).toBeNull();
  expect(his.origin.hops[0]).toMatchObject({ kind: "call" });
  expect(his.origin.hops[0].title).toBeUndefined();
});

test("with no person's words, the task's body is the source only for a viewer the task admits", async () => {
  const { t, id, ana, root, worker } = await seed();
  await t.run(async (ctx: any) => {
    // Nothing typed anywhere: the root's only prompt is gone.
    for (const m of [...(await ctx.db.query("messages").collect()), ...(await ctx.db.query("user_sends").collect())]) await ctx.db.delete(m._id);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-11", status: "open", source: "human", description: "The body as filed", created_at: Date.now(), updated_at: Date.now(), workspace: `user:${String(ana)}` } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: task });
  });
  expect([root, worker].length).toBe(2);
  const { bob, as } = await withBob(t, id);
  expect(((await as(ana)) as any).origin.raw).toMatchObject({ kind: "task", text: "The body as filed" });
  const his = ((await as(bob)) as any).origin;
  expect(his.raw).toBeNull();
  // That a person filed it is no secret; who did is the task's to tell.
  expect(his.hops.find((h: any) => h.kind === "task")).toMatchObject({ by_person: true });
  expect(JSON.stringify(his)).not.toContain("Ana");
});

test("cards from several workers under one lead each name the lead's words", async () => {
  const { t, ana, root } = await seed();
  const memoScans = await t.run(async (ctx: any) => {
    const { decisionOrigin, newOriginMemo } = await import("./lib/decisionOrigin");
    const memo = newOriginMemo();
    const rows = [];
    for (let i = 0; i < 4; i++) {
      const w = await ctx.db.insert("conversations", conv(ana, `sess-w${i}`, `Worker ${i}`, Date.now() - 30_000 + i * 1000, { spawned_by_conversation_id: root, parent_conversation_id: root }) as any);
      rows.push({ conversation_id: w, created_at: Date.now() });
    }
    const origins = [];
    for (const r of rows) origins.push(await decisionOrigin(ctx, r as any, ana, memo));
    return { texts: origins.map((o) => (o.raw as any)?.text) };
  });
  expect(new Set(memoScans.texts)).toEqual(new Set(["Make the pricing page say the annual plan is 20% off, and ask me before it ships."]));
});

test("a task filed from a session: the person's words before the task, then the task, then the asking session", async () => {
  const { t, ana, root, worker, id, detail } = await seed();
  const task = await t.run(async (ctx) => {
    const created = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-9", status: "open", source: "agent", created_from_conversation: root, description: "Filed text", created_at: Date.now(), updated_at: Date.now() } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: created });
    return created;
  });
  const d: any = await detail();
  expect(d.origin.raw.kind).toBe("message");
  expect(d.origin.raw.text).toContain("20% off");
  expect(d.origin.hops.map((h: any) => h.kind === "task" ? `task:${h.short_id}` : `session:${h.conversation_id}`)).toEqual([
    `session:${String(root)}`, "task:ct-9", `session:${String(worker)}`,
  ]);
  expect(task).toBeTruthy();
});

/** The origins of cards asked in one session of Ana's, read in one batch. Each card's time counts from the session's start. */
async function originsOf(cards: number[], build: (ctx: any, ana: any, session: (title: string, extra?: Record<string, unknown>) => Promise<any>) => Promise<any>) {
  const { t, ana } = await seed();
  return t.run(async (ctx: any) => {
    const { decisionOrigin, newOriginMemo } = await import("./lib/decisionOrigin");
    let n = 0;
    const asker = await build(ctx, ana, (title, extra = {}) => ctx.db.insert("conversations", conv(ana, `sess-x${n++}`, title, 1, extra) as any));
    const start = (await ctx.db.get(asker))._creationTime;
    const memo = newOriginMemo();
    const out: any[] = [];
    for (const at of cards) out.push(await decisionOrigin(ctx, { conversation_id: asker, created_at: start + at }, ana, memo));
    return out;
  });
}
const program = (ctx: any, conversation_id: any, content: string, timestamp: number, extra: Record<string, unknown> = {}) =>
  ctx.db.insert("messages", { conversation_id, role: "user", content, timestamp, nav_prompt: true, client_id: "q1", ...extra });
const startOf = async (ctx: any, id: any): Promise<number> => (await ctx.db.get(id))._creationTime;
/** What a role's own session is born with (anchors.ts insertStandingConversation): its seat, and no link to a launcher. */
async function seatOf(ctx: any, ana: any, name: string) {
  const standing_role_id = await ctx.db.insert("org_roles", { scope_type: "user", scope_user_id: ana, handle: name.toLowerCase().replace(/ /g, "-"), title: name, status: "active", created_by: ana, created_at: 1, updated_at: 1 } as any);
  const anchor_id = await ctx.db.insert("anchors", { scope_type: "user", scope_user_id: ana, org_role_id: standing_role_id, host_user_id: ana, bot_user_id: ana, name, status: "active", created_at: 1, updated_at: 1 } as any);
  return { standing_role_id, anchor_id, persistent: true };
}
const gapOf = (o: any) => originGap(o, originSteps(o));
const launched = (o: any) => o.hops.map((h: any) => h.launched);

test("words typed after the card never become its source", async () => {
  const [o] = await originsOf([5_000], async (ctx, ana, session) => {
    const c = await session("One");
    await says(ctx, ana, c, "why are you asking me this?", (await startOf(ctx, c)) + 9_000);
    return c;
  });
  expect(o.raw).toBeNull();
});

test("two cards of one session, read in one batch, each name the words before them", async () => {
  const origins = await originsOf([2_000, 4_000], async (ctx, ana, session) => {
    const c = await session("One"), t0 = await startOf(ctx, c);
    await says(ctx, ana, c, "ASK A", t0 + 1_000);
    await says(ctx, ana, c, "ASK B", t0 + 3_000);
    return c;
  });
  expect(origins.map((o) => o.raw?.text)).toEqual(["ASK A", "ASK B"]);
});

test("what a program sent in the person's name, a long run of it, and a picked option are not their words", async () => {
  const [o] = await originsOf([90_000], async (ctx, ana, session) => {
    const c = await session("One"), t0 = await startOf(ctx, c);
    await says(ctx, ana, c, "Make the annual plan 20% off, ask before shipping.", t0 + 1_000);
    for (let i = 0; i < 40; i++) await program(ctx, c, "continue", t0 + 2_000 + i);
    await says(ctx, ana, c, "Ship", t0 + 50_000, { decision: { question: "Ship?", picked: true } });
    return c;
  });
  expect(o.raw).toMatchObject({ kind: "message", text: "Make the annual plan 20% off, ask before shipping.", by_name: "Ana" });
  expect(launched(o)).toEqual([false]);
});

test("a session carried on by a switch or a plan handoff names what the person typed since, at its terminal too", async () => {
  for (const marker of ["agent-switch", "plan-handoff"]) {
    const carried = (since: (ctx: any, ana: any, c: any, t0: number) => Promise<unknown>) => async (ctx: any, ana: any, session: any) => {
      const first = await session("First");
      await says(ctx, ana, first, "Plan the pricing change.", (await startOf(ctx, first)) - 1_000);
      const c = await session("Second", { parent_conversation_id: first, parent_message_uuid: marker }), t0 = await startOf(ctx, c);
      await program(ctx, c, "Implement the following plan:\n\n# Pricing", t0 + 10, { client_id: undefined });
      await since(ctx, ana, c, t0);
      return c;
    };
    const [composer] = await originsOf([5_000], carried((ctx, ana, c, t0) => says(ctx, ana, c, "Also change the footer.", t0 + 1_000)));
    expect(composer.raw?.text).toBe("Also change the footer.");
    expect(launched(composer)).toEqual([false]);
    const [terminal] = await originsOf([5_000], carried(async (ctx, _ana, c, t0) => {
      await program(ctx, c, "Typed at the terminal.", t0 + 1_000, { client_id: undefined });
      await program(ctx, c, "continue", t0 + 2_000);
    }));
    expect(terminal.raw?.text).toBe("Typed at the terminal.");
    const [none] = await originsOf([5_000], carried(async () => {}));
    expect(none.raw?.text).toBe("Plan the pricing change.");
    expect(launched(none)).toEqual([false, false]);
  }
});

test("a fork of a worker names the person's ask above it, never the brief it copied", async () => {
  for (const how of [() => ({ fork_status: "complete" }), (t0: number) => ({ fork_copied: 1, fork_cutoff_timestamp: t0 })]) {
    const [o] = await originsOf([5_000], async (ctx, ana, session) => {
      const lead = await session("Lead");
      await says(ctx, ana, lead, "The person's ask.", (await startOf(ctx, lead)) - 1_000);
      const worker = await session("Worker", { spawned_by_conversation_id: lead });
      const fork = await session("Fork", { forked_from: worker, ...how(await startOf(ctx, worker)) });
      for (const c of [worker, fork]) await program(ctx, c, "Brief: change the copy.", (await startOf(ctx, worker)) - 10, { client_id: undefined });
      return fork;
    });
    expect(o.raw?.text).toBe("The person's ask.");
    // The fork is its person's own thread, whatever it was cut from.
    expect(launched(o)).toEqual([false, true, false]);
  }
});

test("a trigger's run names the words that led to the trigger, not later ones, and is a program's", async () => {
  const [o] = await originsOf([5_000], async (ctx, ana, session) => {
    const maker = await session("Maker");
    await says(ctx, ana, maker, "Check CI every morning.", (await startOf(ctx, maker)) - 1_000);
    const trigger = await ctx.db.insert("agent_tasks", { user_id: ana, title: "CI", prompt: "Check CI", status: "scheduled", schedule_type: "recurring", created_by_conversation_id: maker, created_at: 1, retry_count: 0, max_retries: 1, run_count: 0 } as any);
    await new Promise((r) => setTimeout(r, 20));
    await says(ctx, ana, maker, "Unrelated, later.", (await ctx.db.get(trigger))._creationTime + 5);
    const run = await session("Run", { agent_task_id: trigger });
    await program(ctx, run, "Check CI", await startOf(ctx, run), { client_id: undefined });
    return run;
  });
  expect(o.raw?.text).toBe("Check CI every morning.");
  expect(launched(o)).toEqual([false, true]);
});

test("a flow's session with no parent is a program's; a person's own session that ran a workflow stays theirs", async () => {
  const run = (ctx: any, ana: any, extra = {}) => ctx.db.insert("workflow_runs", { user_id: ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1, ...extra } as any);
  const [station] = await originsOf([5_000], async (ctx, ana, session) => {
    const c = await session("Station", { workflow_run_id: await run(ctx, ana) });
    await program(ctx, c, "Brief: build it.", (await startOf(ctx, c)) + 1, { client_id: undefined });
    return c;
  });
  expect(station.raw).toBeNull();
  expect(launched(station)).toEqual([true]);
  const [own] = await originsOf([5_000], async (ctx, ana, session) => {
    const c = await session("Mine");
    await ctx.db.patch(c, { workflow_run_id: await run(ctx, ana, { primary_conversation_id: c, spawner_conversation_id: c }) });
    await program(ctx, c, "Run the audit workflow.", (await startOf(ctx, c)) + 1, { client_id: undefined });
    return c;
  });
  expect(own.raw?.text).toBe("Run the audit workflow.");
  expect(launched(own)).toEqual([false]);
});

test("a chain longer than the walk says the search ran out, rather than that no person started it", async () => {
  const [o] = await originsOf([5_000], async (_ctx, _ana, session) => {
    let c = await session("Top");
    for (let i = 0; i < 9; i++) c = await session(`Worker ${i}`, { spawned_by_conversation_id: c });
    return c;
  });
  expect(o.raw).toBeNull();
  expect(o.exhausted).toBe(true);
});

/** A card on a task an agent filed from its own trigger run; the asking session is Ana's, and `pick` types in it. */
async function agentFiled(pick?: string, description: string | undefined = "The sweep's write-up.") {
  const { t, ana } = await seed();
  return t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const sweep = await ctx.db.insert("conversations", conv(ana, "sess-sweep", "Nightly sweep", 1, { cli_flags: "--print" }) as any);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Slow index", short_id: "ct-1", status: "open", source: "agent", created_from_conversation: sweep, description, created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
    const asker = await ctx.db.insert("conversations", conv(ana, "sess-pick", "Slow index", 1) as any);
    const t0 = await startOf(ctx, asker);
    if (pick) await says(ctx, ana, asker, pick, t0 + 1_000);
    const o: any = await decisionOrigin(ctx, { task_id: task, conversation_id: asker, created_at: t0 + 5_000 }, ana);
    return { o, path: o.hops.map((h: any) => h.short_id ?? h.title) };
  });
}

test("a task an agent filed is the agent's, never credited to the account it ran on", async () => {
  const { o, path } = await agentFiled();
  expect(o.raw).toMatchObject({ kind: "task", text: "The sweep's write-up." });
  const filed = o.hops.find((h: any) => h.kind === "task");
  expect(filed.by_agent).toBe(true);
  expect(filed.by_name).toBeUndefined();
  expect(originSteps(o).find((s) => s.lead)).toMatchObject({ kind: "task", agent: true, ref: "ct-1" });
  expect(path).toEqual(["Nightly sweep", "ct-1", "Slow index"]);
});

test("a person who picked up a task an agent filed is its source: the words they typed in the asking session", async () => {
  const { o, path } = await agentFiled("Pick up ct-1 and show me two options before changing the index.");
  expect(o.raw).toMatchObject({ kind: "message", by_name: "Ana", text: "Pick up ct-1 and show me two options before changing the index." });
  expect(path).toEqual(["Nightly sweep", "ct-1", "Slow index"]);
});

test("a session dragged under another still names what the person typed at its terminal since", async () => {
  const [o] = await originsOf([5_000], async (ctx, ana, session) => {
    const lead = await session("Lead");
    const c = await session("Mine", { parent_conversation_id: lead, adopted_at: 2 }), t0 = await startOf(ctx, c);
    await says(ctx, ana, c, "Fix the login page first please.", t0 + 1_000);
    await program(ctx, c, "Now change the pricing page to 20% off and ask me.", t0 + 2_000, { client_id: undefined });
    return c;
  });
  expect(o.raw?.text).toBe("Now change the pricing page to 20% off and ask me.");
  expect(launched(o)).toEqual([false]);
});

/** Ana typed about something else first, then picked up a task no session filed; the card is asked there or by a worker. */
async function pickedUp(source: string, opts: { typed?: boolean; worker?: boolean; external?: any } = {}) {
  const { t, ana } = await seed();
  return t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const mine = await ctx.db.insert("conversations", conv(ana, "sess-mine", "My session", 1) as any);
    const t0 = await startOf(ctx, mine);
    if (opts.typed !== false) await says(ctx, ana, mine, "fix the login page", t0 - 1_000);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Slow index", short_id: "ct-1", status: "open", source, description: "The index is slow.", external: opts.external, created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
    let asker = mine;
    if (opts.typed !== false) await says(ctx, ana, mine, "pick up ct-1 and show me two options", (await ctx.db.get(task))._creationTime + 1);
    if (opts.worker) {
      await new Promise((r) => setTimeout(r, 20));
      asker = await ctx.db.insert("conversations", conv(ana, "sess-w", "Worker", 1, { spawned_by_conversation_id: mine }) as any);
      await program(ctx, asker, "Brief: compare two indexes for ct-1.", (await startOf(ctx, asker)) + 1);
    }
    const o: any = await decisionOrigin(ctx, { task_id: task, conversation_id: asker, created_at: (await startOf(ctx, asker)) + 60_000 }, ana);
    return { o, path: o.hops.map((h: any) => h.short_id ?? h.title) };
  });
}

test("a task filed from no session: the words that picked it up, never older ones about something else", async () => {
  for (const source of ["human", "agent"]) {
    const direct = await pickedUp(source);
    expect(direct.o.raw.text).toBe("pick up ct-1 and show me two options");
    expect(direct.path).toEqual(["ct-1", "My session"]);
    const viaWorker = await pickedUp(source, { worker: true });
    expect(viaWorker.o.raw.text).toBe("pick up ct-1 and show me two options");
    expect(viaWorker.path).toEqual(["ct-1", "My session", "Worker"]);
  }
});

test("a synced issue is its tracker's, and a templated or copied task is the person's; neither is an agent's", async () => {
  const external = { provider: "linear", id: "x", identifier: "ENG-12", url: "https://linear.app/x", remote_updated_at: 1, synced_at: 1 };
  const synced = (await pickedUp("import", { typed: false, external })).o, issue = synced.hops.find((h: any) => h.kind === "task");
  expect(synced.raw).toMatchObject({ kind: "task", text: "The index is slow." });
  expect(issue.tracker).toEqual({ name: "Linear", ref: "ENG-12" });
  expect(issue.by_agent).toBeUndefined();
  expect(originSteps(synced).find((s) => s.lead)).toMatchObject({ by: "Linear ENG-12" });
  for (const source of ["template", "fork"]) {
    const task = (await pickedUp(source, { typed: false })).o.hops.find((h: any) => h.kind === "task");
    expect(task).toMatchObject({ by_person: true, by_name: "Ana" });
    expect(task.by_agent).toBeUndefined();
  }
});

test("each session an agent started carries the brief it was given, word for word; a flow's station carries none", async () => {
  const { detail, t, id } = await seed();
  const d: any = await detail();
  expect(d.origin.hops.map((h: any) => h.brief?.text)).toEqual([undefined, "Brief: change the pricing copy."]);
  const { bob, as } = await withBob(t, id);
  expect(JSON.stringify(((await as(bob)) as any).origin)).not.toContain("Brief:");
  const [station] = await originsOf([5_000], async (ctx, ana, session) => {
    const run = await ctx.db.insert("workflow_runs", { user_id: ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any);
    const c = await session("Station", { workflow_run_id: run });
    await program(ctx, c, "The flow's standing brief.", (await startOf(ctx, c)) + 1);
    return c;
  });
  expect(station.hops[0].brief).toBeUndefined();
});

test("a person who typed in the worker itself leaves its brief credited to the session that wrote it, for a viewer who may open that one", async () => {
  const { t, id, ana, root, worker, detail } = await seed();
  await t.run((ctx: any) => says(ctx, ana, worker, "Say 20% in the headline too.", Date.now() - 30_000));
  const own: any = (await detail() as any).origin;
  expect(own.hops.map((h: any) => h.conversation_id)).toEqual([String(worker)]);
  expect(originSteps(own).map((s) => [s.kind, s.by])).toEqual([["brief", "Pricing work"], ["message", "Ana"]]);
  // Bob owns the worker with her and may open it, but not the private session above it.
  const { bob, as } = await withBob(t, id);
  await t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: worker, user_id: bob, added_by: ana, added_at: 1 }));
  const his: any = (await as(bob) as any).origin;
  expect(his.hops[0].readable).toBe(true);
  expect(originSteps(his)[0]).toMatchObject({ kind: "brief", text: "Brief: change the pricing copy." });
  expect(JSON.stringify(his)).not.toContain("Pricing work");
  expect(JSON.stringify(his)).not.toContain(String(root));
});

test("a brief on a task another session filed is credited to its writer, never to the session that filed the task", async () => {
  const { t, ana } = await seed();
  const by = (writer: "readable" | "private" | "none") => t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const bob = await ctx.db.insert("users", { name: "Bob" } as any);
    const sweep = await ctx.db.insert("conversations", conv(ana, `sweep-${writer}`, "Nightly sweep", 1) as any);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Slow index", short_id: "ct-1", status: "open", source: "agent", created_from_conversation: sweep, created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
    const lead = await ctx.db.insert("conversations", conv(writer === "private" ? bob : ana, `lead-${writer}`, "Real lead", 1) as any);
    const link = writer === "none" ? { agent_task_id: await ctx.db.insert("agent_tasks", { user_id: ana, title: "Sweep", prompt: "Go", status: "scheduled", schedule_type: "recurring", created_at: 1, retry_count: 0, max_retries: 1, run_count: 0 } as any) } : { spawned_by_conversation_id: lead };
    const worker = await ctx.db.insert("conversations", conv(ana, `worker-${writer}`, "Worker", 1, link) as any);
    await program(ctx, worker, "Brief: fix the index.", (await startOf(ctx, worker)) + 1);
    const o: any = await decisionOrigin(ctx, { task_id: task, conversation_id: worker, created_at: (await startOf(ctx, worker)) + 60_000 }, ana);
    expect(o.hops.map((h: any) => h.title)).toContain("Nightly sweep");
    const brief = originSteps(o).find((s) => s.kind === "brief");
    expect(brief?.text).toBe("Brief: fix the index.");
    return brief?.by ?? null;
  });
  expect(await by("readable")).toBe("Real lead");
  expect(await by("private")).toBeNull();
  expect(await by("none")).toBeNull();
});

test("in a lead an agent runs, a person's words count only when they opened the turn that briefed the worker", async () => {
  const chain = (wake: boolean) => async (ctx: any, ana: any, session: any) => {
    const lead = await session("Desk lead", await seatOf(ctx, ana, "Desk lead")), t0 = await startOf(ctx, lead);
    await says(ctx, ana, lead, "These cards belong with Cam.", t0 + 1);
    if (wake) await program(ctx, lead, '<session-message from="jx1">The fee card is wrong.</session-message>', t0 + 2);
    await new Promise((r) => setTimeout(r, 20));
    const worker = await session("Fee card", { spawned_by_conversation_id: lead });
    await program(ctx, worker, "Fix the fee card.", (await startOf(ctx, worker)) + 1);
    return worker;
  };
  const [woken] = await originsOf([5_000], chain(true));
  expect(woken.raw).toBeNull();
  expect(woken.set_aside).toBe(true);
  expect(gapOf(woken)).toBe("It came out of a session working on several requests");
  expect(woken.exhausted).toBeUndefined();
  expect(originSteps(woken).find((s) => s.lead)).toMatchObject({ kind: "brief", by: "Desk lead", title: "Fee card", text: "Fix the fee card." });
  const [asked] = await originsOf([5_000], chain(false));
  expect(asked.raw?.text).toBe("These cards belong with Cam.");
  // Her message opened the lead, so it is her words there and never also a brief an agent gave.
  expect(originSteps(asked).map((s) => s.kind)).toEqual(["message", "brief"]);
});

test("an old message in a role's session is not the source of what a later wake set going: the role's card, its worker's, or one on a task it filed", async () => {
  const OLD = "These cards belong with Cam.";
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const trigger = await ctx.db.insert("agent_tasks", { user_id: ana, title: "Sweep", prompt: "Check your area", status: "scheduled", schedule_type: "recurring", created_at: 1, retry_count: 0, max_retries: 1, run_count: 0 } as any);
    let n = 0;
    for (const link of [await seatOf(ctx, ana, "Engineering lead"), { agent_task_id: trigger }]) for (const wake of [true, false]) {
      const role = await ctx.db.insert("conversations", conv(ana, `sess-w${n++}`, "Engineering lead", 1, link) as any), t0 = await startOf(ctx, role);
      await program(ctx, role, "You are the Engineering lead.", t0 - 3_000);
      await says(ctx, ana, role, OLD, t0 - 2_000);
      if (wake) await program(ctx, role, '<session-message from="jx1">The fee card is wrong.</session-message>', t0 - 1_000);
      const worker = await ctx.db.insert("conversations", conv(ana, `sess-w${n++}`, "Fee card", 1, { spawned_by_conversation_id: role }) as any);
      await program(ctx, worker, "Fix the fee card.", (await startOf(ctx, worker)) + 1);
      const task = await ctx.db.insert("tasks", { user_id: ana, title: "Fee card", short_id: `ct-${n}`, status: "open", source: "agent", created_from_conversation: role, description: "The role's write-up.", created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
      for (const card of [{ conversation_id: role }, { conversation_id: worker }, { conversation_id: role, task_id: task }]) {
        const o: any = await decisionOrigin(ctx, { ...card, created_at: t0 + 60_000 }, ana);
        expect(o.hops.find((h: any) => h.conversation_id === String(role)).launched).toBe(true);
        if (wake) {
          expect(o.raw?.text).not.toBe(OLD);
          expect(gapOf(o)).toBe("It came out of a session working on several requests");
        } else {
          expect(o.raw).toMatchObject({ kind: "message", text: OLD, by_name: "Ana" });
          expect(gapOf(o)).toBeNull();
        }
      }
    }
  });
});

test("a role that moved to a new session: neither an old worker's card nor the new seat's names an old message a wake came after", async () => {
  const OLD = "These cards belong with Cam.";
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    for (const wake of [true, false]) {
      const seat = await seatOf(ctx, ana, "Engineering lead");
      const old = await ctx.db.insert("conversations", conv(ana, `sess-old${wake}`, "Engineering lead", 1, seat) as any), t0 = await startOf(ctx, old);
      await ctx.db.patch(seat.anchor_id, { conversation_id: old });
      await says(ctx, ana, old, OLD, t0 - 2_000);
      if (wake) await program(ctx, old, '<session-message from="jx1">The fee card is wrong.</session-message>', t0 - 1_000);
      const worker = await ctx.db.insert("conversations", conv(ana, `sess-wk${wake}`, "Fee card", 1, { spawned_by_conversation_id: old }) as any);
      await program(ctx, worker, "Fix the fee card.", (await startOf(ctx, worker)) + 1);
      // What reseatRole leaves: the marks gone, the retired anchor still naming the session.
      await ctx.db.patch(old, { standing_role_id: undefined, anchor_id: undefined, acting_user_id: undefined });
      await ctx.db.patch(seat.anchor_id, { status: "decommissioned" });
      const next = await ctx.db.insert("conversations", conv(ana, `sess-new${wake}`, "Engineering lead", 1, { ...(await seatOf(ctx, ana, "Engineering lead")), handed_off_from_conversation_id: old }) as any);
      for (const conversation_id of [worker, next]) {
        const o: any = await decisionOrigin(ctx, { conversation_id, created_at: t0 + 60_000 }, ana);
        if (wake) expect(o.raw).toBeNull();
        else expect(o.raw).toMatchObject({ kind: "message", text: OLD });
        expect(gapOf(o)).toBe(wake ? "It came out of a session working on several requests" : null);
      }
    }
  });
});

test("a person's fork of a role's session is their own thread: a worker's report there never hides what they asked", async () => {
  const ASK = "Make the annual plan 20% off.";
  for (const typed of ["composer", "terminal"]) {
    const [o] = await originsOf([5_000], async (ctx, ana, session) => {
      const role = await session("Engineering lead", await seatOf(ctx, ana, "Engineering lead"));
      await says(ctx, ana, role, "These cards belong with Cam.", (await startOf(ctx, role)) - 1_000);
      await new Promise((r) => setTimeout(r, 20));
      const fork = await session("My fork", { forked_from: role, fork_status: "complete" }), t0 = await startOf(ctx, fork);
      if (typed === "composer") await says(ctx, ana, fork, ASK, t0 + 1);
      else await program(ctx, fork, ASK, t0 + 1, { client_id: undefined });
      await program(ctx, fork, '<session-message from="jx1">The copy is ready.</session-message>', t0 + 2);
      await new Promise((r) => setTimeout(r, 20));
      const second = await session("Page", { spawned_by_conversation_id: fork });
      await program(ctx, second, "Write the page.", (await startOf(ctx, second)) + 1);
      return second;
    });
    expect(o.raw).toMatchObject({ kind: "message", text: ASK, by_name: "Ana" });
    expect(gapOf(o)).toBeNull();
  }
});

test("a person's own answer and a bare continue carry their ask on, whether the role asks the card or a worker it spawned", async () => {
  const ASK = "Make the annual plan 20% off and ask me before it ships.";
  const role = (worker: boolean) => async (ctx: any, ana: any, session: any) => {
    const lead = await session("Pricing role", await seatOf(ctx, ana, "Pricing role")), t0 = await startOf(ctx, lead);
    await program(ctx, lead, "You are the pricing role.", t0 - 10);
    await says(ctx, ana, lead, ASK, t0 + 1);
    await says(ctx, ana, lead, formatDecisionAnswer({ id: "k1", question: "Start now?", answer: "Go" }), t0 + 2, { text: "Go", decision: { question: "Start now?", picked: true } });
    await program(ctx, lead, "continue", t0 + 3);
    await says(ctx, ana, lead, "go ahead", t0 + 4);
    if (!worker) return lead;
    await new Promise((r) => setTimeout(r, 20));
    const w = await session("Copy", { spawned_by_conversation_id: lead });
    await program(ctx, w, "Change the copy.", (await startOf(ctx, w)) + 1);
    return w;
  };
  for (const worker of [false, true]) {
    const [o] = await originsOf([5_000], role(worker));
    expect(o.raw).toMatchObject({ kind: "message", text: ASK, by_name: "Ana" });
    expect(o.set_aside).toBeUndefined();
    expect(gapOf(o)).toBeNull();
  }
});

test("a nudge is the source only when the person said nothing else", async () => {
  const [o] = await originsOf([5_000], async (ctx, ana, session) => {
    const c = await session("One");
    await says(ctx, ana, c, "go ahead", (await startOf(ctx, c)) + 1_000);
    return c;
  });
  expect(o.raw?.text).toBe("go ahead");
});

test("a task a person filed with only a title names them, asked by a flow's station or a trigger's worker", async () => {
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Make annual 20% off", short_id: "ct-1", status: "open", source: "human", created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
    const run = await ctx.db.insert("workflow_runs", { user_id: ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any);
    const trigger = await ctx.db.insert("agent_tasks", { user_id: ana, title: "Sweep", prompt: "Pick up a task", status: "scheduled", schedule_type: "recurring", created_at: 1, retry_count: 0, max_retries: 1, run_count: 0 } as any);
    for (const [i, link] of [{ workflow_run_id: run }, { agent_task_id: trigger }].entries()) {
      const asker = await ctx.db.insert("conversations", conv(ana, `sess-t${i}`, "Worker", 1, link) as any), t0 = await startOf(ctx, asker);
      await program(ctx, asker, "Pick up the next task.", t0 + 1);
      const o: any = await decisionOrigin(ctx, { task_id: task, conversation_id: asker, created_at: t0 + 5_000 }, ana);
      expect(originSteps(o).find((s) => s.lead)).toMatchObject({ kind: "task", by: "Ana", person: true, title: "Make annual 20% off" });
      expect(gapOf(o)).toBeNull();
    }
  });
});

test("a nudge typed in a worker, a station or before the task never stands in for what the person asked", async () => {
  const ASK = "Make the annual plan 20% off and ask me before it ships.";
  for (const nudge of ["continue", "go ahead"]) {
    const [o] = await originsOf([5_000], async (ctx, ana, session) => {
      const lead = await session("Lead");
      await says(ctx, ana, lead, ASK, (await startOf(ctx, lead)) - 1_000);
      const worker = await session("Worker", { spawned_by_conversation_id: lead }), t0 = await startOf(ctx, worker);
      await program(ctx, worker, "Change the copy.", t0 + 1);
      await says(ctx, ana, worker, nudge, t0 + 1_000);
      return worker;
    });
    expect(o.raw).toMatchObject({ kind: "message", text: ASK, conversation_title: "Lead" });
  }
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const run = await ctx.db.insert("workflow_runs", { user_id: ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any);
    const filed = (source: string, description: string | undefined, extra = {}) => ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-1", status: "open", source, description, created_at: 1, updated_at: 1, workspace: `user:${String(ana)}`, ...extra } as any);
    const station = await ctx.db.insert("conversations", conv(ana, "sess-st", "Station", 1, { workflow_run_id: run }) as any), t0 = await startOf(ctx, station);
    await says(ctx, ana, station, "continue", t0 + 1_000);
    const card = async (task_id: any, conversation_id = station, at = t0 + 5_000): Promise<any> => decisionOrigin(ctx, { task_id, conversation_id, created_at: at }, ana);
    expect((await card(await filed("human", "Make the annual plan 20% off."))).raw).toMatchObject({ kind: "task", text: "Make the annual plan 20% off." });
    // A title alone is still what she asked for; an agent's write-up is not, so there her "continue" is all a person said.
    const titled = await card(await filed("human", undefined));
    expect(titled.raw).toBeNull();
    expect(originSteps(titled).find((s) => s.lead)).toMatchObject({ kind: "task", by: "Ana" });
    expect((await card(await filed("agent", "The sweep's write-up."))).raw).toMatchObject({ kind: "message", text: "continue" });

    const mine = await ctx.db.insert("conversations", conv(ana, "sess-mn", "Mine", 1) as any), m0 = await startOf(ctx, mine);
    await says(ctx, ana, mine, "continue", m0 - 1_000);
    const task = await filed("agent", "Filed text", { created_from_conversation: mine }), at = (await startOf(ctx, task)) + 1;
    await says(ctx, ana, mine, "Do the pricing task with 20% off.", at);
    expect((await card(task, mine, at + 5_000)).raw).toMatchObject({ kind: "message", text: "Do the pricing task with 20% off." });
  });
});

test("a role that filed the task itself: the person's request after it is the source, past an older message a wake set aside", async () => {
  const PICK = "Pick up ct-1 and show me two options.";
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    for (const [n, picks, wokenAfter] of [[0, true, false], [1, false, false], [2, true, true]] as const) {
      const role = await ctx.db.insert("conversations", conv(ana, `sess-r${n}`, "Role", 1, await seatOf(ctx, ana, `Role ${n}`)) as any), t0 = await startOf(ctx, role);
      await says(ctx, ana, role, "These cards belong with Cam.", t0 - 2_000);
      await program(ctx, role, '<session-message from="jx1">The index is slow.</session-message>', t0 - 1_000);
      const task = await ctx.db.insert("tasks", { user_id: ana, title: "Slow index", short_id: "ct-1", status: "open", source: "agent", created_from_conversation: role, description: "The role's write-up.", created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any), at = await startOf(ctx, task);
      if (picks) {
        await says(ctx, ana, role, PICK, at + 1_000);
        await program(ctx, role, "continue", at + 1_500);
      }
      if (wokenAfter) await program(ctx, role, '<session-message from="jx1">Something else.</session-message>', at + 2_000);
      const o: any = await decisionOrigin(ctx, { task_id: task, conversation_id: role, created_at: at + 5_000 }, ana);
      if (picks && !wokenAfter) {
        expect(o.raw).toMatchObject({ kind: "message", text: PICK, by_name: "Ana" });
        expect(o.set_aside).toBeUndefined();
        expect(gapOf(o)).toBeNull();
      } else {
        expect(o.raw).toMatchObject({ kind: "task", text: "The role's write-up." });
        expect(o.set_aside).toBe(true);
      }
    }
  });
});

test("a role that filed the task on a person's request keeps it when its worker reports back before the role asks", async () => {
  const ASK = "Make the annual plan 20% off and ask me before it ships.";
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin } = await import("./lib/decisionOrigin");
    const role = await ctx.db.insert("conversations", conv(ana, "sess-r", "Role", 1, await seatOf(ctx, ana, "Role")) as any), t0 = await startOf(ctx, role);
    await says(ctx, ana, role, ASK, t0 - 1_000);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-1", status: "open", source: "agent", created_from_conversation: role, description: "The role's write-up.", created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any), at = await startOf(ctx, task);
    await program(ctx, role, '<session-message from="jx1">The copy is ready.</session-message>', at + 1_000);
    const card = (task_id?: any): Promise<any> => decisionOrigin(ctx, { task_id, conversation_id: role, created_at: at + 5_000 }, ana);
    const o = await card(task);
    expect(o.raw).toMatchObject({ kind: "message", text: ASK, by_name: "Ana" });
    expect(gapOf(o)).toBeNull();
    // With no task, nothing ties the card to her words past the report.
    expect((await card()).set_aside).toBe(true);
  });
});

test("cards that followed different words of one lead each keep their own, read in any order", async () => {
  const { t, ana } = await seed();
  await t.run(async (ctx: any) => {
    const { decisionOrigin, newOriginMemo } = await import("./lib/decisionOrigin");
    const lead = await ctx.db.insert("conversations", conv(ana, "sess-l", "Lead", 1) as any);
    const cards: { conversation_id: any; created_at: number; text: string }[] = [];
    for (const text of ["ASK A", "ASK B", "ASK C"]) {
      await new Promise((r) => setTimeout(r, 15));
      await says(ctx, ana, lead, text, Date.now());
      await new Promise((r) => setTimeout(r, 15));
      const w = await ctx.db.insert("conversations", conv(ana, `sess-${text}`, text, 1, { spawned_by_conversation_id: lead }) as any);
      cards.push({ conversation_id: w, created_at: (await startOf(ctx, w)) + 60_000, text });
    }
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const memo = newOriginMemo();
      for (const i of order) expect(((await decisionOrigin(ctx, cards[i], ana, memo)).raw as any).text).toBe(cards[i].text);
    }
  });
});

// Convex refuses a query past 4,096 db calls, and the prefetch of open cards (getWithDocMany) reads up to 200 at once.
test("200 open cards from flow stations under a deep chain of leads stay well under the read cap", async () => {
  const { t, ana } = await seed();
  const CARDS = 200, CAP = 4_096, DEPTH = 5;
  const ids = await t.run(async (ctx: any) => {
    const seat = await seatOf(ctx, ana, "Lead");
    let lead: any;
    for (let d = 0; d < DEPTH; d++) {
      lead = await ctx.db.insert("conversations", conv(ana, `sess-lead${d}`, `Lead ${d}`, 1, d ? { spawned_by_conversation_id: lead } : seat) as any);
      await says(ctx, ana, lead, "These cards belong with Cam.", (await startOf(ctx, lead)) - 1_000);
      await program(ctx, lead, '<session-message from="jx1">Next.</session-message>', (await startOf(ctx, lead)) - 900);
    }
    const out: string[] = [];
    for (let i = 0; i < CARDS; i++) {
      const run = await ctx.db.insert("workflow_runs", { user_id: ana, status: "running", node_statuses: [], created_at: 1, updated_at: 1, spawner_conversation_id: lead } as any);
      const task = await ctx.db.insert("tasks", { user_id: ana, title: `T${i}`, short_id: `ct-${100 + i}`, status: "open", source: "agent", created_from_conversation: lead, description: "Body", created_at: 1, updated_at: 1, workspace: `user:${String(ana)}` } as any);
      const c = await ctx.db.insert("conversations", conv(ana, `sess-st${i}`, "Station", 1, { workflow_run_id: run }) as any);
      out.push(await ctx.db.insert("session_decisions", { user_id: ana, conversation_id: c, task_id: task, workflow_run_id: run, short_id: `sd-${100 + i}`, question: "Ship?", options: [{ label: "Ship" }, { label: "No" }], status: "pending", blocking: true, created_at: (await startOf(ctx, c)) + 60_000 } as any));
    }
    return out;
  });
  const { calls, rows } = await t.withIdentity({ subject: `${String(ana)}|test` }).run(async (ctx: any) => {
    let n = 0;
    const db = new Proxy(ctx.db, { get: (d, p) => { const v = d[p]; return typeof v !== "function" ? v : (...a: any[]) => { if (p === "get" || p === "query") n++; return v.apply(d, a); }; } });
    const { getWithDocMany } = await import("./sessionDecisions");
    const rows = await (getWithDocMany as any)._handler({ ...ctx, db }, { decision_ids: ids });
    return { calls: n, rows };
  });
  console.log(`open cards prefetch: ${calls} db calls for ${rows.length} cards`);
  expect(rows).toHaveLength(CARDS);
  expect(rows.every((r: any) => r.origin.hops.length === DEPTH + 2 && r.origin.set_aside)).toBe(true);
  expect(calls).toBeLessThan(CAP * 0.75);
});
