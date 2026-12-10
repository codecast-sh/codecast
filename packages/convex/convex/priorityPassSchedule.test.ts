// The pass runs once a day (priorityPassSweep.ts, lib/priorityPassSchedule.ts):
// activity (a pin, an answered card, a task closing, a classifier's "new") asks
// for no pass of its own; a correction does, and a burst of them becomes one
// pass PASS_DEBOUNCE_MS after the last, never later than PASS_MAX_WAIT_MS
// after the first, paced only by spend. Also the `cast state --serves` hint
// reaching the pass's input.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import crons from "./crons";
import { performSetThreadState } from "./conversations";
import { patchTask } from "./lib/taskWrite";
import { priorityPassRequest } from "./lib/priorityPass";
import { PASS_AFTER_CALL_MS, PASS_DEBOUNCE_MS, PASS_MAX_WAIT_MS, passActivity, passOn } from "./lib/priorityPassSchedule";
import { askClassifier, classifierOn } from "./lib/priorityClassifierHook";
import { inheritLink, linkFromPlan, linkFromTask, linkSession, pullRequestMoved, taskStatusChanged } from "./lib/priorityLinks";
import { passAllowedAt } from "./priorityPassSchedule";
import { DAILY_PASS_UTC, nextDailyPass, passTiming } from "./priorityPassSweep";
import { H, pass, stubModel, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const model = stubModel();
afterEach(() => setSystemTime());

const fn = internal as any;
const MIN = 60_000;
type World = Awaited<ReturnType<typeof world>>;

/** Runs the jobs a write scheduled to run now (a hook's request, a fire's pass), and what they schedule in turn. */
async function settle(w: World) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await w.t.finishInProgressScheduledFunctions();
  }
}

const jobs = (w: World, name: string, kind = "pending") =>
  w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name === name && (!kind || j.state.kind === kind)));

const scheduleOf = (w: World, user: Id<"users">, workspace: string) =>
  w.t.run((ctx) => ctx.db.query("priority_pass_schedules").withIndex("by_user_workspace", (q) => q.eq("user_id", user).eq("workspace", workspace)).first());

/** A pin on `conv` at time `at` through the one pin write path. */
async function pinAt(w: World, conv: Id<"conversations">, at: number, text: string, status: "working" | "done" = "working", serves?: string) {
  setSystemTime(new Date(at));
  await w.t.run(async (ctx: any) => performSetThreadState(ctx, (await ctx.db.get(conv))!, text, status, null, serves));
  await settle(w);
}

/** A correction's ask for Ana's pass in the team at time `at` (what priorityWrite's correct calls). */
async function askAt(w: World, at: number) {
  setSystemTime(new Date(at));
  await w.t.run((ctx) => passActivity(ctx as any, w.ana, w.team));
  await settle(w);
}

/** The pair's pending fire job, run at its time: what it did. */
async function fireAt(w: World, at: number): Promise<string> {
  const [job] = await jobs(w, "priorityPassSchedule:fire");
  expect(job).toBeDefined();
  setSystemTime(new Date(at));
  await w.t.run((ctx) => ctx.scheduler.cancel(job._id));
  const out = await w.t.mutation(fn.priorityPassSchedule.fire, job.args[0]);
  await settle(w);
  return out;
}

describe("a call's summary", () => {
  test("its final summary asks each person in the call for a pass PASS_AFTER_CALL_MS later and marks when it landed; a live recap asks nothing", async () => {
    const w = await world();
    const now = Date.UTC(2026, 11, 8, 18);
    setSystemTime(new Date(now));
    const call = await w.t.run((ctx) => ctx.db.insert("transcripts", {
      room_key: "test:room", team_id: w.acme, started_by: w.ana, status: "live", started_at: now - H, routes: [], last_seq: 0,
      summary_status: "pending", summary_at: now - 30 * MIN, participants: [{ id: String(w.ana), name: "Ana" }, { id: String(w.ben), name: "Ben" }, { id: "guest-1", name: "Guest" }],
    } as any));

    await w.t.mutation(fn.transcripts.setSummary, { transcript_id: call, summary_status: "done", summary: "recap", action_items: ["Ana: ship it"], rolling: true });
    await settle(w);
    expect(await w.t.run((ctx) => ctx.db.query("priority_pass_schedules").collect())).toEqual([]);

    await w.t.run((ctx) => ctx.db.patch(call, { status: "ended", ended_at: now }));
    await w.t.mutation(fn.transcripts.setSummary, { transcript_id: call, summary_status: "done", summary: "what we said", action_items: ["Ana: ship it"] });
    await settle(w);
    expect((await w.t.run((ctx) => ctx.db.get(call)))?.summary_at).toBe(now);
    expect((await scheduleOf(w, w.ana, w.team))?.due_at).toBe(now + PASS_AFTER_CALL_MS);
    expect((await scheduleOf(w, w.ben, w.team))?.due_at).toBe(now + PASS_AFTER_CALL_MS);
    expect(await w.t.run((ctx) => ctx.db.query("priority_pass_schedules").collect())).toHaveLength(2);
  });
});

describe("debounce", () => {
  test("several asks in a burst become one pass, PASS_DEBOUNCE_MS after the last", async () => {
    const w = await world();
    const t0 = Date.now();
    for (const [i, text] of ["Reading the grader", "Grader faults at 12%", "Grader faults at 9%"].entries()) {
      await pinAt(w, w.teamConv, t0 + 2 * i * MIN, text);
      await askAt(w, t0 + 2 * i * MIN);
    }
    const row = await scheduleOf(w, w.ana, w.team);
    expect(row).toMatchObject({ due_at: t0 + 4 * MIN + PASS_DEBOUNCE_MS, since: t0 });
    // One job owns the burst: the later asks only moved its time.
    expect(await jobs(w, "priorityPassSchedule:fire")).toHaveLength(1);
    // The job fires at the first ask's time + debounce, finds the pass moved on, and waits for it.
    expect(await fireAt(w, t0 + PASS_DEBOUNCE_MS)).toBe("waiting");
    expect(await fireAt(w, t0 + 4 * MIN + PASS_DEBOUNCE_MS)).toBe("started");
    expect(await jobs(w, "priorityPassSchedule:fire")).toHaveLength(0);
    // The one pass read all three pins.
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain("Grader faults at 9%");
    expect((await w.runs()).map((r) => r.status)).toEqual(["ok"]);
  });

  test("steady asks hold the pass off no longer than PASS_MAX_WAIT_MS after the burst began", async () => {
    const w = await world();
    const t0 = Date.now();
    // An ask every five minutes: each would push the pass ten minutes on.
    for (let i = 0; i <= 5; i++) await askAt(w, t0 + i * 5 * MIN);
    expect((await scheduleOf(w, w.ana, w.team))!.due_at).toBe(t0 + PASS_MAX_WAIT_MS);
    expect(await fireAt(w, t0 + PASS_MAX_WAIT_MS)).toBe("started");
  });
});

describe("rate limit", () => {
  test("after a pass starts, the next follows the next burst's debounce: no fixed gap holds it", async () => {
    const w = await world();
    const t0 = Date.now();
    await pinAt(w, w.teamConv, t0, "First");
    await askAt(w, t0);
    expect(await fireAt(w, t0 + PASS_DEBOUNCE_MS)).toBe("started");
    const started = t0 + PASS_DEBOUNCE_MS;
    await pinAt(w, w.teamConv, started + 5 * MIN, "Second");
    await askAt(w, started + 5 * MIN);
    expect(await fireAt(w, started + 5 * MIN + PASS_DEBOUNCE_MS)).toBe("started");
    expect(model.prompts).toHaveLength(2);
  });

  test("a pass run by hand (`cast priorities run`) does not hold the next automatic one", async () => {
    const w = await world();
    const t0 = Date.now();
    await w.t.run((ctx) => ctx.db.insert("priority_pass_runs", { user_id: w.ana, workspace: w.team, started_at: t0 - 20 * MIN, finished_at: t0 - 19 * MIN, status: "ok", cost_usd: 0.02, cursor_at: t0 - 25 * MIN, model: "m", counts: { created: 0, updated: 0, merged: 0, mapped_sessions: 0 } }));
    await askAt(w, t0);
    expect(await fireAt(w, t0 + PASS_DEBOUNCE_MS)).toBe("started");
  });

  test("passAllowedAt: a token bucket of dollars, refilled at 80% of the ceiling a day, replayed from the day's runs (at a $1.50 ceiling)", () => {
    const allowed = (day: any[], now: number) => passAllowedAt(day, now, 1.5);
    const now = Date.now();
    const at = (ago: number, cost_usd: number, catch_up = false) => ({ started_at: now - ago, status: "ok", cost_usd, ...(catch_up ? { catch_up } : {}) }) as any;
    // $1.20 a day is $0.05 an hour.
    const refill = (dollars: number) => (dollars / 0.05) * H;
    const near = (got: number, want: number) => expect(Math.abs(got - want)).toBeLessThan(1_000);
    expect(allowed([], now)).toBe(-Infinity);
    // Cheap passes: the bucket always holds one, so the next may start at once.
    expect(allowed([at(H, 0.01), at(3 * H, 0.01)], now)).toBe(now);
    // $0.23 a pass: the bucket holds $0.30 (the ceiling's room beside a day's refill). After one pass $0.12 is left, $0.11 short.
    near(allowed([at(H, 0.23)], now), now + refill(0.11));
    // A chain's runs are one pass.
    near(allowed([at(H - MIN, 0.115), at(H, 0.115)], now), now + refill(0.11));
    // Three in three hours put the bucket $0.24 in debt: the next waits for $0.47.
    near(allowed([at(H, 0.23), at(2 * H, 0.23), at(3 * H, 0.23)], now), now + refill(0.47));
    // A pass dearer than the room holds one pass, and the refill slows to keep the day under the ceiling ($0.90 a day).
    near(allowed([at(H, 0.6)], now), now + (0.6 / (0.9 / 24) - 1) * H);
    // A catch-up spends its own allowance.
    expect(allowed([at(H, 2, true)], now)).toBe(now);
    // A pass at or past the whole ceiling: the refill is clamped to 5% of it a day, so the wait is long but finite and ahead.
    for (const cost of [1.5, 3]) {
      const next = allowed([at(H, cost)], now);
      expect(Number.isFinite(next)).toBe(true);
      expect(next).toBeGreaterThan(now);
      near(next, now + (cost / (0.05 * 1.5 / 24) - 1) * H);
    }
  });
});

describe("only a correction asks for a pass between daily passes", () => {
  test("a pin, a session going done, an answered card, a task closing and a classifier's \"new\" schedule nothing", async () => {
    const w = await world();
    await pinAt(w, w.teamConv, Date.now(), "Working on it");
    await pinAt(w, w.benConv, Date.now(), "Shipped", "done");
    const decision = await w.t.run((ctx: any) => ctx.db.insert("session_decisions", {
      conversation_id: w.personalConv, session_id: "jx7mine", user_id: w.ana, question: "Flip the flag?", options: [{ label: "Yes" }, { label: "No" }],
      blocking: true, status: "pending", created_at: Date.now(),
    }));
    await w.t.withIdentity({ subject: `${w.ana}|session` }).mutation(api.sessionDecisions.resolve, { decision_id: decision, status: "answered", answer_index: 0 });
    const task = await w.t.run((ctx) => ctx.db.insert("tasks", {
      user_id: w.ana, workspace: w.team, short_id: "ct-1", title: "Grader", status: "open", task_type: "task", priority: "medium", source: "human", created_at: Date.now(), updated_at: Date.now(),
    } as any));
    await w.t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(task), { status: "done", closed_at: Date.now() }));
    const classification = await w.t.run((ctx) => ctx.db.insert("priority_classifications", {
      user_id: w.ana, workspace: w.team, conversation_id: w.teamConv, at: Date.now(), trigger: "message", status: "pending", model: "m", held_usd: 0.01,
    }));
    await w.t.mutation(fn.priorityClassifier.settle, { classification_id: classification, choice: "new", cost_usd: 0.001 });
    await settle(w);
    expect(await jobs(w, "priorityPassSchedule:request", "")).toHaveLength(0);
    expect(await jobs(w, "priorityPassSchedule:fire", "")).toHaveLength(0);
    expect(await w.t.run((ctx) => ctx.db.query("priority_pass_schedules").collect())).toEqual([]);
  });

  test("a correction, and its pass reads it with nothing else new", async () => {
    const w = await world();
    const t0 = Date.now();
    await w.t.run((ctx) => ctx.db.insert("priorities", {
      user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Trusted evals", summary: "", status: "active", ai_rank: 1,
      steps: [], first_seen_at: t0, last_active_at: t0, pass_at: t0, created_at: t0, updated_at: t0, session_count: 0,
    } as any));
    setSystemTime(new Date(t0));
    await w.t.withIdentity({ subject: `${w.ana}|session` }).mutation((api as any).priorities.correct, { short_id: "pri-1", text: "This is about the grader, not the evals" });
    await settle(w);
    expect((await scheduleOf(w, w.ana, w.team))!.due_at).toBe(t0 + PASS_DEBOUNCE_MS);
    expect(await fireAt(w, t0 + PASS_DEBOUNCE_MS)).toBe("started");
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain("This is about the grader, not the evals");
    expect((await w.t.run((ctx) => ctx.db.query("priority_corrections").collect())).map((c) => c.status)).toEqual(["applied"]);
  });

  test("where the feature is off, an ask schedules nothing at all", async () => {
    const w = await world();
    await w.t.run((ctx) => passActivity(ctx as any, w.ana, `team:${w.other}`));
    await w.t.run((ctx) => passActivity(ctx as any, w.carl, `user:${w.carl}`));
    await settle(w);
    expect(await jobs(w, "priorityPassSchedule:request", "")).toHaveLength(0);
    expect(await jobs(w, "priorityPassSchedule:fire", "")).toHaveLength(0);
  });

  test("the list's next pass is the next daily pass when no correction scheduled one", async () => {
    const w = await world();
    const day = new Date(Date.now());
    const before = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), DAILY_PASS_UTC.hour, DAILY_PASS_UTC.minute) - MIN;
    expect(nextDailyPass(before)).toBe(before + MIN);
    expect(nextDailyPass(before + MIN)).toBe(before + MIN + 24 * H);
    setSystemTime(new Date(before));
    expect((await w.t.run((ctx) => passTiming(ctx, w.ana, w.team, before))).next_pass_at).toBe(before + MIN);
    await askAt(w, before - 2 * H);
    expect((await w.t.run((ctx) => passTiming(ctx, w.ana, w.team, before - 2 * H))).next_pass_at).toBe(before - 2 * H + PASS_DEBOUNCE_MS);
  });
});

describe("who never gets a pass", () => {
  test("an agent account (is_bot) gets no pass and no classifier call, whatever it does", async () => {
    const w = await world();
    const { bot, conv } = await w.t.run(async (ctx) => {
      const bot = await ctx.db.insert("users", { name: "Union", is_bot: true } as any);
      await ctx.db.insert("team_memberships", { user_id: bot, team_id: w.acme, role: "member", joined_at: 1 } as any);
      const conv = await ctx.db.insert("conversations", {
        user_id: bot, agent_type: "claude_code", session_id: "jx7bot", short_id: "jx7bot", title: "Bot work", started_at: Date.now(), updated_at: Date.now(),
        message_count: 3, status: "active", team_id: w.acme, is_private: false, team_visibility: "full",
      } as any);
      return { bot, conv };
    });
    await w.t.run((ctx) => passActivity(ctx as any, bot, w.team));
    await settle(w);
    expect(await jobs(w, "priorityPassSchedule:request", "")).toHaveLength(0);
    await w.send(bot, conv, Date.now() - H, "answer the inbox");
    model.prompts.length = 0;
    expect((await w.t.action(pass.runPass, { user_id: bot, workspace: w.team, force: true })).status).toBe("skipped");
    expect(model.prompts).toHaveLength(0);
    expect(await w.t.run((ctx) => classifierOn(ctx, bot, w.team))).toBe(false);
    // The person beside it still gets theirs.
    expect([await w.t.run((ctx) => passOn(ctx, bot, w.team)), await w.t.run((ctx) => passOn(ctx, w.ana, w.team))]).toEqual([false, true]);
  });
});

describe("with priorities off, an ask, title, PR close or link costs about a read", () => {
  /** Runs `fn` against a db that records each read: a get, or a query's table. */
  async function reads(w: World, fn: (ctx: any) => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    await w.t.run(async (ctx: any) => {
      const db = new Proxy(ctx.db, {
        get(target: any, prop: string) {
          if (prop === "query") return (table: string) => (seen.push(`query ${table}`), target.query(table));
          if (prop === "get") return (id: any) => (seen.push("get"), target.get(id));
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await fn({ ...ctx, db });
    });
    return seen;
  }

  test("Carl's team Other has priorities off and so does his personal workspace (no team of his has it on)", async () => {
    const w = await world();
    const { carlConv, carl, other } = w;
    const conv = await w.conversation(carlConv);
    // The pass: the team's flag, one read.
    expect(await reads(w, (ctx) => passActivity(ctx, carl, `team:${other}`))).toEqual(["get"]);
    // A session's title: its team's flag, then whether any team of its owner has it on; never the session's priority tables, or its owner.
    const titleCost = await reads(w, (ctx) => askClassifier(ctx, conv!, "title"));
    expect(titleCost.filter((r) => r !== "get" && r !== "query team_memberships")).toEqual([]);
    expect(titleCost.length).toBeLessThanOrEqual(3);
    // A team's pull request: its flag, one read.
    const pr = await w.t.run((ctx) => ctx.db.insert("pull_requests", {
      repository: "o/r", number: 1, github_pr_id: 1, title: "PR", body: "", state: "merged", author_github_username: "c", linked_session_ids: [carlConv], team_id: other, created_at: 1, updated_at: 1,
    } as any));
    const prRow = (await w.t.run((c) => c.db.get(pr)))!;
    expect(await reads(w, (ctx) => pullRequestMoved(ctx, prRow))).toEqual(["get"]);
    // The link writers: no priority, task or plan read.
    const plan = await w.t.run((ctx) => ctx.db.insert("plans", { user_id: carl, workspace: `team:${other}`, short_id: "pl-9", title: "P", status: "active", source: "human", created_at: 1, updated_at: 1 } as any));
    const planRow = (await w.t.run((c) => c.db.get(plan)))!;
    for (const link of [(ctx: any) => linkFromTask(ctx, conv!, { short_id: "ct-9" }), (ctx: any) => linkFromPlan(ctx, conv!, planRow)]) {
      const cost = await reads(w, link);
      expect(cost.filter((r) => r.startsWith("query ") && r !== "query team_memberships")).toEqual([]);
    }
    const p = await w.t.run((ctx) => ctx.db.insert("priorities", {
      user_id: carl, workspace: `team:${other}`, short_id: "pri-9", title: "x", summary: "", status: "active", steps: [], first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1,
    } as any));
    const linkCost = await reads(w, (ctx) => linkSession(ctx, conv!, p, undefined));
    expect(linkCost).toEqual(["get", "get"]);
    expect((await w.conversation(carlConv))?.priority_id).toBeUndefined();
  });

  test("a pin reads its owner's flag once; a task close reads no session, and a fork no parent, where priorities is off", async () => {
    const w = await world();
    const { carlConv, carl, other } = w;
    const gets: string[] = [];
    const queries: string[] = [];
    const recorded = (fn: (ctx: any) => Promise<unknown>) => w.t.run(async (ctx: any) => {
      gets.length = 0;
      queries.length = 0;
      const db = new Proxy(ctx.db, {
        get(target: any, prop: string) {
          if (prop === "query") return (table: string) => (queries.push(table), target.query(table));
          if (prop === "get") return (id: any) => (gets.push(String(id)), target.get(id));
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await fn({ ...ctx, db });
    });
    // One pin asks the classifier: the owner's teams are read once.
    await recorded(async (ctx) => performSetThreadState(ctx, (await ctx.db.get(carlConv))!, "Working on it", "working"));
    expect(queries.filter((q) => q === "team_memberships")).toHaveLength(1);
    // A task close in Other (off) reads none of its sessions.
    const task = await w.t.run((ctx) => ctx.db.insert("tasks", {
      user_id: carl, workspace: `team:${other}`, short_id: "ct-77", title: "t", status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1, conversation_ids: [carlConv],
    } as any));
    await recorded(async (ctx) => taskStatusChanged(ctx, (await ctx.db.get(task))!));
    expect(gets).not.toContain(String(carlConv));
    // A fork of Carl's session never reads the parent.
    const child = await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: carl, agent_type: "claude_code", session_id: "jx7kid9", short_id: "jx7kid9", started_at: 1, updated_at: 1, message_count: 1, status: "active", parent_conversation_id: carlConv } as any));
    await recorded((ctx) => inheritLink(ctx, child, carlConv, carl));
    expect(gets).not.toContain(String(carlConv));
    expect(queries.filter((q) => q !== "team_memberships")).toEqual([]);
  });

  test("a PR with no team reads no milestone where priorities is off", async () => {
    const w = await world();
    const { carlConv } = w;
    const queries: string[] = [];
    const pr = await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("pull_requests", { repository: "o/r", number: 2, github_pr_id: 2, title: "PR", body: "", state: "merged", author_github_username: "c", linked_session_ids: [carlConv], created_at: 1, updated_at: 1 } as any);
      return (await ctx.db.get(id))!;
    });
    await w.t.run(async (ctx: any) => {
      const db = new Proxy(ctx.db, {
        get(target: any, prop: string) {
          if (prop === "query") return (table: string) => (queries.push(table), target.query(table));
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await pullRequestMoved({ ...ctx, db }, pr);
    });
    // Its linking sessions' owners are read, then each owner's flag; no milestone read.
    expect(queries.filter((q) => q !== "team_memberships")).toEqual([]);
  });
});

describe("crons", () => {
  test("the priorities pass runs once a day, at DAILY_PASS_UTC", () => {
    const entries = Object.entries((crons as any).crons) as Array<[string, { name: string; schedule: { type: string; cron?: string } }]>;
    expect(entries.filter(([, c]) => c.name.startsWith("priorityPass")).map(([id, c]) => [id, c.schedule])).toEqual([
      ["priorities daily pass", { cron: `${DAILY_PASS_UTC.minute} ${DAILY_PASS_UTC.hour} * * *`, type: "cron" }],
    ]);
  });
});

describe("serves hint", () => {
  test("`cast state --serves` is stored on the pin event and shown to the pass as a hint for that session", async () => {
    const w = await world();
    const token = "cc_test_serves_ana";
    await w.t.run(async (ctx) => ctx.db.insert("api_tokens", { user_id: w.ana, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any));
    const set = (serves: string) => w.t.mutation(api.conversations.setThreadState, { session: "jx7team", text: "Grader faults at 9%", status: "working", serves, api_token: token });
    await expect(set("in-5")).rejects.toThrow("is not a priority or milestone");
    await set("PRI-3/s2");
    await settle(w);
    const [event] = await w.t.run((ctx) => ctx.db.query("thread_state_events").withIndex("by_conversation_at", (q) => q.eq("conversation_id", w.teamConv)).collect());
    expect(event.serves).toBe("pri-3/s2");

    setSystemTime(new Date(Date.now() + PASS_DEBOUNCE_MS));
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const session = read.input.sessions.find((s: any) => s.id === "jx7team");
    expect(session.serves).toBe("pri-3/s2");
    expect(priorityPassRequest(read.input).req.prompt).toContain("Its agent says it serves pri-3/s2: a hint");
  });

  test("re-pinning the same words with the same --serves adds no event; a new --serves does", async () => {
    const w = await world();
    const t0 = Date.now();
    const events = () => w.t.run((ctx) => ctx.db.query("thread_state_events").withIndex("by_conversation_at", (q) => q.eq("conversation_id", w.teamConv)).collect());
    await pinAt(w, w.teamConv, t0, "Grader faults at 9%", "working", "pri-3/s2");
    await pinAt(w, w.teamConv, t0 + 5 * MIN, "Grader faults at 9%", "working", "pri-3/s2");
    expect((await events()).length).toBe(1);
    await pinAt(w, w.teamConv, t0 + 6 * MIN, "Grader faults at 9%", "working", "pri-3/s3");
    expect((await events()).map((e) => e.serves)).toEqual(["pri-3/s2", "pri-3/s3"]);
  });
});
