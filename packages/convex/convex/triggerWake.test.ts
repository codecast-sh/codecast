// A stop takes a session's triggers, and whatever brings the session back brings back those it took: a restore, a
// Restart, or a message (lib/agentTaskRows rearmStoppedTriggers). Triggers a person's own stop took wait for a person.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { killConversation } from "./conversations";
import { stopStationHands } from "./workflow_runs";
import { enqueuePendingMessage } from "./pendingMessages";
import { reviveConversationOnDelivery } from "./pendingMessageWrites";
import { TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);
const T0 = Date.UTC(2030, 0, 7, 12, 0, 0);
const MIN = 60_000, HOUR = 60 * MIN;
beforeEach(() => { setSystemTime(new Date(T0)); });
afterEach(() => { setSystemTime(); });
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

async function session() {
  const w = await world();
  const lead = await w.conv("lead001", { message_count: 3 });
  const id = await w.conv("work001", { message_count: 9, is_subagent: true, parent_conversation_id: lead, owner_device_id: "mac" });
  await w.conv("other01", { session_id: "s-other" });
  const trigger = (extra: Record<string, unknown> = {}) => w.t.run((ctx) => ctx.db.insert("agent_tasks", {
    user_id: w.user, title: "check", prompt: "look", originating_conversation_id: id, schedule_type: "recurring", interval_ms: HOUR, run_at: T0 + 30 * MIN,
    mode: "apply", status: "scheduled", retry_count: 0, max_retries: 3, run_count: 0, created_at: T0, ...extra,
  } as any)) as Promise<Id<"agent_tasks">>;
  const get = (t: Id<"agent_tasks">) => w.t.run((ctx) => ctx.db.get(t)) as Promise<any>;
  const row = () => w.row(id);
  const cli = (action: string, extra: Record<string, unknown> = {}) => w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(id), action, api_token: TOKEN, ...extra } as any) as Promise<any>;
  let n = 0;
  const enqueue = (fields: Record<string, unknown>) => w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: id, client_id: `m-${++n}`, api_token: TOKEN, ...fields } as any);
  const person = () => enqueue({ content: "carry on", human: true });
  const machine = () => enqueue({ content: '<session-message from="jx7aaaa">report</session-message>' });
  const patchFromWeb = (action: string, patch: Record<string, unknown>) => w.asUser.mutation(api.dispatch.dispatch, { action, args: [String(id)], patches: { conversations: { [String(id)]: patch } } } as any);
  return { ...w, lead, id, trigger, get, row, cli, person, machine, patchFromWeb };
}
type S = Awaited<ReturnType<typeof session>>;

const byPerson = (s: S) => s.cli("kill");
const bySession = (s: S) => s.cli("kill", { from_session: "s-other" });
const byRun = (s: S) => s.cli("kill", { run_id: "run-1" });

describe("a message brings back what the stop took", () => {
  test("a person's message after a person's stop", async () => {
    const s = await session();
    const t = await s.trigger();
    await byPerson(s);
    expect((await s.get(t)).status).toBe("completed");
    await s.person();
    expect(await s.get(t)).toMatchObject({ status: "scheduled", run_at: T0 + 30 * MIN });
    expect((await s.get(t)).canceled_on_kill_at).toBeUndefined();
    expect((await s.row()).inbox_killed_at).toBeUndefined();
    expect((await s.row()).armed_trigger_kind).toBe("standing");
  });

  for (const [who, stop] of [["a session", bySession], ["a run", byRun]] as const) {
    test(`any waking message after a stop by ${who}`, async () => {
      const s = await session();
      const t = await s.trigger();
      await stop(s);
      await s.machine();
      expect((await s.get(t)).status).toBe("scheduled");
      expect((await s.row()).stop_record).toBeUndefined();
    });
  }

  test("a stop nobody is named for counts as nobody's", async () => {
    const s = await session();
    const t = await s.trigger({ status: "completed", canceled_on_kill_at: T0 });
    await s.t.run((ctx) => ctx.db.patch(s.id, { inbox_killed_at: T0, inbox_dismissed_at: T0, status: "completed" }));
    await s.machine();
    expect((await s.get(t)).status).toBe("scheduled");
  });

  test("a held message wakes nobody and arms nothing", async () => {
    const s = await session();
    const t = await s.trigger();
    await byRun(s);
    for (const park of [{ hold: true }, { queue: true }]) {
      await s.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, (await ctx.db.get(s.id)) as any, s.user, { content: "for later", human: true, ...park } as any); });
    }
    expect((await s.get(t)).status).toBe("completed");
    expect((await s.row()).inbox_killed_at).toBeNumber();
  });

  test("a stop with nobody writing keeps its triggers down", async () => {
    for (const stop of [byPerson, bySession, byRun]) {
      const s = await session();
      const t = await s.trigger();
      await stop(s);
      later(3 * HOUR);
      expect((await s.get(t)).status).toBe("completed");
      expect((await s.row()).armed_trigger_kind).not.toBe("standing");
    }
  });
});

describe("a person's stop waits for a person", () => {
  const backs: [string, (s: S) => Promise<unknown>][] = [
    ["a message", (s) => s.person()],
    ["cast restore", (s) => s.cli("undismiss")],
    ["cast restart", (s) => s.t.mutation(api.conversations.cliRestartSession, { session: String(s.id), api_token: TOKEN } as any)],
    ["Restart in the app", (s) => s.asUser.mutation(api.conversations.restartSession, { conversation_id: s.id } as any)],
    ["a restore in the app", (s) => s.patchFromWeb("restoreSession", { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_killed_at: null })],
  ];
  for (const [how, back] of backs) {
    test(`a machine's message wakes it and arms nothing, then ${how} does`, async () => {
      const s = await session();
      const t = await s.trigger();
      await byPerson(s);
      later(MIN);
      await s.machine();
      expect((await s.row()).inbox_killed_at).toBeUndefined();
      expect((await s.get(t)).status).toBe("completed");
      later(MIN);
      await back(s);
      expect((await s.get(t)).status).toBe("scheduled");
      expect((await s.row()).stop_record).toBeUndefined();
    });

    test(`${how} right after the stop arms them`, async () => {
      const s = await session();
      const t = await s.trigger();
      await byPerson(s);
      later(MIN);
      await back(s);
      expect((await s.get(t)).status).toBe("scheduled");
    });
  }

  test("a run's later stop gives back its own and leaves the person's", async () => {
    const s = await session();
    const persons = await s.trigger();
    await byPerson(s);
    later(MIN);
    await s.machine();
    const runs = await s.trigger({ run_at: T0 + 2 * HOUR });
    later(MIN);
    await byRun(s);
    later(MIN);
    await s.machine();
    expect((await s.get(runs)).status).toBe("scheduled");
    expect((await s.get(persons)).status).toBe("completed");
    await s.person();
    expect((await s.get(persons)).status).toBe("scheduled");
  });

  test("an owner's stop of a session another account runs also takes the owner's own trigger, and their message brings it back", async () => {
    const s = await session();
    const owner = await s.t.run((ctx) => ctx.db.insert("users", { name: "Bo" } as any)) as Id<"users">;
    await s.t.run((ctx) => ctx.db.patch(s.id, { owner_user_id: owner }));
    const mine = await s.trigger({ user_id: owner });
    await s.t.run(async (ctx) => { await killConversation(ctx, owner, { conversation_id: s.id, mark_completed: true }, { by: { user_id: owner } }); });
    expect((await s.get(mine)).status).toBe("completed");
    later(MIN);
    await s.machine();
    expect((await s.get(mine)).status).toBe("completed");
    await s.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, (await ctx.db.get(s.id)) as any, owner, { content: "carry on", human: true }); });
    expect((await s.get(mine)).status).toBe("scheduled");
  });

  test("a message delivered after the stop counts as the person's only when written after it", async () => {
    for (const [wrote, status] of [[-MIN, "completed"], [MIN, "scheduled"]] as const) {
      const s = await session();
      const t = await s.trigger();
      await byPerson(s);
      const deliver = { from_user_id: s.user, human: true, content: "carry on", created_at: T0 + wrote };
      await s.t.run(async (ctx) => {
        await reviveConversationOnDelivery({ db: ctx.db, runMutation: (fn: any, args: any) => (ctx as any).runMutation(fn, args) } as any, s.id, deliver);
      });
      expect((await s.row()).inbox_killed_at).toBeUndefined();
      expect((await s.get(t)).status).toBe(status);
    }
  });
});

describe("each trigger returns as it was", () => {
  const wakes: [string, (s: S) => Promise<unknown>][] = [["a message", (s) => s.person()], ["cast restore", (s) => s.cli("undismiss")], ["Restart in the app", (s) => s.asUser.mutation(api.conversations.restartSession, { conversation_id: s.id } as any)]];
  for (const [how, wake] of wakes) {
    test(`a paused one stays paused after ${how}, with who paused it`, async () => {
      const s = await session();
      const project = await s.t.run((ctx) => ctx.db.insert("projects", { user_id: s.user, title: "p", status: "paused", created_at: T0, updated_at: T0 } as any));
      const t = await s.trigger({ status: "paused", paused_by_project_id: project });
      await byPerson(s);
      await wake(s);
      expect(await s.get(t)).toMatchObject({ status: "paused", paused_by_project_id: project });
      expect((await s.get(t)).canceled_on_kill_at).toBeUndefined();
      expect((await s.get(t)).canceled_on_kill_from).toBeUndefined();
    });
  }

  test("a stop from before the earlier state was kept arms it", async () => {
    const s = await session();
    const t = await s.trigger({ status: "completed", canceled_on_kill_at: T0 });
    await s.t.run((ctx) => ctx.db.patch(s.id, { inbox_killed_at: T0, inbox_dismissed_at: T0 }));
    await s.person();
    expect((await s.get(t)).status).toBe("scheduled");
  });

  for (const [how, wake] of wakes) {
    test(`one cancelled before or after the stop, and one that ran to its end, stay ended after ${how}`, async () => {
      const s = await session();
      const before = await s.trigger(), after = await s.trigger(), ran = await s.trigger({ schedule_type: "once", interval_ms: undefined, status: "completed" });
      const cancel = (task_id: Id<"agent_tasks">) => s.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id } as any);
      await cancel(before);
      await byPerson(s);
      await cancel(after);
      await wake(s);
      for (const t of [before, after, ran]) expect((await s.get(t)).status).toBe("completed");
    });
  }

  test("a time that passed fires once: a once a minute on, a recurring at its next slot, an event at its event", async () => {
    const s = await session();
    const once = await s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 + 10 * MIN });
    const ahead = await s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 + 9 * HOUR });
    const hourly = await s.trigger();
    const event = await s.trigger({ schedule_type: "event", interval_ms: undefined, run_at: undefined, event_filter: { event_type: "pr_comment" } });
    await byPerson(s);
    later(5 * HOUR);
    await s.person();
    expect((await s.get(once)).run_at).toBe(T0 + 5 * HOUR + MIN);
    expect((await s.get(ahead)).run_at).toBe(T0 + 9 * HOUR);
    expect((await s.get(hourly)).run_at).toBe(T0 + 5 * HOUR + 30 * MIN);
    expect(await s.get(event)).toMatchObject({ status: "scheduled" });
    expect((await s.get(event)).run_at).toBeUndefined();
  });

  test("a second message, or a restore after it, moves nothing", async () => {
    const s = await session();
    const once = await s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 + MIN });
    await byPerson(s);
    later(HOUR);
    await s.person();
    const armed = (await s.get(once)).run_at;
    expect(armed).toBe(T0 + HOUR + MIN);
    later(20_000);
    await s.person();
    await s.machine();
    await s.cli("undismiss");
    await s.asUser.mutation(api.conversations.restartSession, { conversation_id: s.id } as any);
    expect((await s.get(once)).run_at).toBe(armed);
  });
});

test("a send reads triggers only for a session a stop is or was kept on", async () => {
  const s = await session();
  await s.trigger();
  const calls = async (human: boolean) => {
    let n = 0;
    await s.t.run(async (ctx) => {
      const probe = { db: ctx.db, scheduler: { runAfter: async () => null }, runMutation: async () => { n++; } };
      await enqueuePendingMessage(probe as any, (await ctx.db.get(s.id)) as any, s.user, { content: human ? "hi" : '<session-message from="jx7aaaa">x</session-message>', human });
    });
    return n;
  };
  expect(await calls(true)).toBe(0);
  expect(await calls(false)).toBe(0);
  await byPerson(s);
  await s.machine();
  expect(await calls(false)).toBe(0); // awake, and no machine may arm them
  await s.person();
  expect(await calls(true)).toBe(0); // all back: an ordinary session again
});

// ── Every path that stops a session, and whom its record names ─────────────
describe("whom each stop names decides who may arm its triggers", () => {
  const kill = (by?: Record<string, unknown>, cause = "delete") => (s: S) => s.t.run(async (ctx) => { await killConversation(ctx, s.user, { conversation_id: s.id, mark_completed: true }, { cause, ...(by ? { by } : {}) } as any); });
  const paths: [string, (s: S) => Promise<unknown>, "person" | "session" | "run" | "nobody"][] = [
    ["Kill in the app", (s) => s.asUser.mutation(api.conversations.killSession, { conversation_id: s.id, mark_completed: true }), "person"],
    ["the app's kill of a card", (s) => s.patchFromWeb("killSessions", { inbox_dismissed_at: Date.now() }), "person"],
    ["cast kill in a terminal", byPerson, "person"],
    ["cast kill of its lead in a terminal", (s) => s.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(s.lead), action: "kill", api_token: TOKEN } as any), "person"],
    ["a station dismissed from the banner", (s) => s.t.mutation(internal.conversations.killDismissedStation, { user_id: s.user, conversation_id: s.id }), "person"],
    ["cast kill from a session", bySession, "session"],
    ["cast kill of its lead from a session", (s) => s.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(s.lead), action: "kill", api_token: TOKEN, from_session: "s-other" } as any), "session"],
    ["a run's runner", byRun, "run"],
    ["a run's end", (s) => s.t.run((ctx) => stopStationHands(ctx as any, { _id: "run-2", user_id: s.user, primary_conversation_id: s.lead, node_statuses: [{ node_id: "drive", session_id: "s-work001" }] } as any)), "run"],
    ...["delete", "reader_done", "anchor_retire", "priority-passed", "priority-merged", "temporary_expired"].map((c) => [`the server's ${c}`, kill(undefined, c), "nobody"] as [string, (s: S) => Promise<unknown>, "nobody"]),
  ];
  for (const [path, stop, names] of paths) {
    test(`${path}: ${names}`, async () => {
      const s = await session();
      const t = await s.trigger();
      await stop(s);
      const r = (await s.row()).stop_record;
      expect(r.run_id ? "run" : r.session ? "session" : r.user_id ? "person" : "nobody").toBe(names);
      expect((await s.get(t)).status).toBe("completed");
      later(MIN);
      await s.machine();
      expect((await s.get(t)).status).toBe(names === "person" ? "completed" : "scheduled");
    });
  }

  // A stop path that is not in this list has not said whom it names. cli:retire refuses a session with a trigger armed,
  // and prSessionClear closes, so neither takes one.
  test("no stop path is missing above", () => {
    const found: string[] = [];
    for (const f of new Glob("**/*.ts").scanSync(import.meta.dir)) {
      if (/\.test\.|testkit|^_generated/.test(f)) continue;
      for (const line of readFileSync(join(import.meta.dir, f), "utf8").split("\n")) {
        if (!/(?<!function )\b(killConversation|applyHideTransition)\(ctx/.test(line)) continue;
        found.push(`${f} ${/cause: (["`][^"`]+["`]|[\w.?]+)/.exec(line)?.[1] ?? "-"} ${/by: \{ (\w+)/.exec(line)?.[1] ?? (/\bby\b/.test(line) ? "given" : "nobody")}`);
      }
    }
    expect(found.sort()).toEqual([
      'anchors.ts "anchor_retire" nobody',
      'cardRescue.ts "reader_done" nobody',
      "cleanup.ts - nobody", // a stash riding its lead's: no stop
      "cleanup.ts `cascade<-${opts?.cause ?? \" given", // whoever stopped the lead
      'conversations.ts "cli:retire" user_id',
      'conversations.ts "station_dismissed" user_id',
      "conversations.ts - user_id", // Kill in the app
      "conversations.ts `cli:${args.action}` given",
      "dispatch.ts opts?.cause user_id",
      'lib/deletionPlans.ts "delete" nobody',
      'lib/temporarySessions.ts "temporary_expired" nobody',
      "prSessionClear.ts - nobody",
      'prioritySessions.ts "priority-merged" nobody',
      'prioritySessions.ts "priority-passed" nobody',
      'sessionDelete.ts "delete" nobody',
      'workflow_runs.ts "station_ended" run_id',
    ]);
  });
});
