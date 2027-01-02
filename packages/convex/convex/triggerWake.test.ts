// A stop takes a session's triggers, and whatever brings the session back brings back those it took: a restore, a
// Restart, or a message (lib/agentTaskRows rearmStoppedTriggers). Triggers a person's own stop took wait for a person.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { applyHideTransition } from "./cleanup";
import { killConversation } from "./conversations";
import { stopStationHands } from "./workflow_runs";
import { enqueuePendingMessage } from "./pendingMessages";
import { abandonAmbiguousAndResendInDb, markDeliveryAmbiguousInDb, startDeliveryInDb } from "./executionBindings";
import * as fenced from "./executionBindings.testkit";
import { makeFakeDb } from "./testDb";
import { reviveConversationOnDelivery } from "./pendingMessageWrites";
import { ROLE_AGENDA_TITLE, syncProjectTriggers, cancelTasksOriginatingFrom } from "./lib/agentTaskRows";
import { cancelNextLooks } from "./prioritySessions";
import { syncRoleAgenda } from "./orgAgenda";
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
async function schedulerSend(s: S, taskId: Id<"agent_tasks">, clientId?: string) {
  const task = await s.get(taskId);
  return s.t.mutation(api.pendingMessages.sendMessageToSession, {
    conversation_id: s.id, api_token: TOKEN, origin: "scheduler", client_id: clientId,
    content: `<scheduled-task title="check" task-id="${taskId}">look</scheduled-task>`,
    trigger_claim: { task_id: taskId, generation: task.firing_generation ?? 1, daemon_id: task.lease_holder ?? "old" },
  });
}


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
    for (const park of [{ hold: true }, { until_stopped: true }]) {
      await s.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, (await ctx.db.get(s.id)) as any, s.user, { content: "for later", human: true, ...park } as any); });
    }
    expect((await s.get(t)).status).toBe("completed");
    expect((await s.row()).inbox_killed_at).toBeNumber();
  });

  test("a machine's queued continue for a killed session goes nowhere and arms nothing", async () => {
    const s = await session();
    const t = await s.trigger();
    await byRun(s);
    expect(await s.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: s.id, content: "continue", client_id: "acct-switch-cmd1-c", api_token: TOKEN } as any)).toBeNull();
    expect((await s.get(t)).status).toBe("completed");
    expect((await s.row()).inbox_killed_at).toBeNumber();
    await s.machine();
    expect((await s.get(t)).status).toBe("scheduled");
  });

  test("after Done, a machine's message reopens nothing and arms nothing; the owner's own words do both", async () => {
    const s = await session();
    const t = await s.trigger();
    await s.t.run(async (ctx) => {
      const doc = await ctx.db.get(s.id), patch = { inbox_dismissed_at: Date.now() };
      await ctx.db.patch(s.id, patch);
      await applyHideTransition(ctx as any, doc, patch, { forceKill: true, cause: "web:killSession", by: { user_id: s.user } } as any);
    });
    expect((await s.row() as any).inbox_done_at).toBeDefined();
    expect((await s.get(t)).status).toBe("completed");
    later(MIN);
    await s.machine();
    expect((await s.get(t)).status).toBe("completed");
    expect((await s.row() as any).inbox_killed_at).toBeDefined();
    await s.person();
    expect(await s.get(t)).toMatchObject({ status: "scheduled", run_at: T0 + 30 * MIN });
    expect((await s.row() as any).inbox_killed_at).toBeUndefined();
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

  test("a web kill that clears the stash does not restore stopped triggers", async () => {
    const s = await session();
    const t = await s.trigger();
    await byPerson(s);
    await s.machine();
    await s.patchFromWeb("patchConversation", { inbox_stashed_at: Date.now() });
    await s.patchFromWeb("killSessions", { inbox_dismissed_at: Date.now(), inbox_stashed_at: null });
    expect((await s.row()).inbox_killed_at).toBeNumber();
    expect((await s.get(t)).status).toBe("completed");
    await s.machine();
    expect((await s.get(t)).status).toBe("completed");
  });

  test("bulk cancellation after a stop prevents the next wake from rearming", async () => {
    const s = await session();
    const t = await s.trigger();
    await byRun(s);
    expect(await s.t.run((ctx) => cancelNextLooks(ctx, { session_id: s.id }))).toBe(1);
    expect((await s.get(t)).canceled_on_kill_at).toBeUndefined();
    await s.machine();
    expect((await s.get(t)).status).toBe("cancelled");
  });

  test("bulk cancellation clears only matching stop stamps and keeps naturally completed rows", async () => {
    const s = await session();
    const cancelled = await s.trigger({ title: "routine" });
    const kept = await s.trigger({ title: "personal" });
    const ended = await s.trigger({ title: "routine", status: "completed" });
    const before = await s.get(ended);
    await byRun(s);
    expect(await s.t.run((ctx) => cancelTasksOriginatingFrom(ctx, s.id, Date.now(), (t) => t.title === "routine"))).toBe(1);
    expect(await s.get(cancelled)).toMatchObject({ status: "cancelled" });
    expect((await s.get(cancelled)).canceled_on_kill_at).toBeUndefined();
    expect((await s.get(cancelled)).canceled_on_kill_from).toBeUndefined();
    expect((await s.get(kept)).canceled_on_kill_at).toBeDefined();
    await s.machine();
    expect((await s.get(kept)).status).toBe("scheduled");
    expect((await s.get(cancelled)).status).toBe("cancelled");
    expect(await s.get(ended)).toEqual(before);
  });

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
    await s.person();
    expect((await s.get(mine)).status).toBe("completed");
    expect((await s.row()).stop_record).toBeDefined();
    await s.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, (await ctx.db.get(s.id)) as any, owner, { content: "carry on", human: true }); });
    expect((await s.get(mine)).status).toBe("scheduled");
    expect((await s.row()).stop_record).toBeUndefined();
    const resumed = await s.get(mine);
    await s.person();
    expect(await s.get(mine)).toEqual(resumed);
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
      const t = await s.trigger({ status: "paused", project_id: project, project_spawn: true, paused_by_project_id: project });
      const byHand = await s.trigger({ status: "paused" });
      await byPerson(s);
      await wake(s);
      expect(await s.get(t)).toMatchObject({ status: "paused", paused_by_project_id: project });
      expect((await s.get(byHand)).status).toBe("paused");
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

  for (const delay of [0, 2 * MIN]) {
    test(`an unclaimed event batch remains due after wake at ${delay}`, async () => {
      const s = await session();
      const pending = [{ event_type: "pr_comment", title: "A comment", at: T0 }];
      const t = await s.trigger({ schedule_type: "event", interval_ms: undefined, event_filter: { event_type: "pr_comment" }, run_at: T0 + MIN, pending_events: pending });
      const empty = await s.trigger({ schedule_type: "event", interval_ms: undefined, run_at: undefined, pending_events: [] });
      await byRun(s);
      later(delay);
      await s.machine();
      expect(await s.get(t)).toMatchObject({ status: "scheduled", run_at: Math.max(T0 + MIN, Date.now()), pending_events: pending });
      expect((await s.get(empty)).run_at).toBeUndefined();
      if (!delay) later(MIN);
      const due = await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN });
      expect(due.map((row) => row._id)).toContain(t);
      expect(due.map((row) => row._id)).not.toContain(empty);
      const before = await s.get(t);
      await s.machine();
      expect(await s.get(t)).toEqual(before);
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

  test("recurring wake keeps a future slot and advances a past wall-clock slot", async () => {
    for (const interval_ms of [undefined, HOUR]) {
      const s = await session();
      const cadence = { zone: "UTC", minutes: 13 * 60, weekdays: [1, 2, 3, 4, 5] };
      const past = await s.trigger({ interval_ms, cadence, run_at: T0 - HOUR });
      const ahead = await s.trigger({ interval_ms, cadence, run_at: T0 - HOUR, cadence_slot_at: T0 + 3 * HOUR });
      await byRun(s);
      await s.machine();
      expect((await s.get(past)).run_at).toBe(T0 + HOUR);
      expect((await s.get(ahead)).run_at).toBe(T0 + 3 * HOUR);
    }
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

// The project a trigger feeds and the role whose session it runs in, as they stand when the session comes back.
describe("a project's or role's pause is judged when the session comes back", () => {
  const project = (s: S) => s.t.run((ctx) => ctx.db.insert("projects", { user_id: s.user, title: "p", status: "active", created_at: T0, updated_at: T0 } as any)) as Promise<Id<"projects">>;
  const moveProject = (s: S, id: Id<"projects">, from: string, to: string) => s.t.run(async (ctx) => { await ctx.db.patch(id, { status: to } as any); await syncProjectTriggers(ctx as any, id, from, to); });
  const seat = async (s: S) => {
    const role = await s.t.run((ctx) => ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: s.team, host_user_id: s.user, name: "Lead", handle: "lead", status: "active", tier: "role", created_at: T0, updated_at: T0 } as any)) as Id<"org_roles">;
    await s.t.run((ctx) => ctx.db.patch(s.id, { standing_role_id: role } as any));
    return role;
  };
  const roleIs = (s: S, id: Id<"org_roles">, status: string) => s.t.run((ctx) => ctx.db.patch(id, { status } as any));
  // A seat refuses an ordinary kill, so its stop is one the server makes.
  const stopSeat = (s: S) => s.t.run(async (ctx) => { await killConversation(ctx, s.user, { conversation_id: s.id, mark_completed: true }, { cause: "delete", retiring: true }); });

  test("a project paused after the stop: its trigger comes back paused, and the project's resume arms it", async () => {
    for (const rest of ["paused", "done"]) {
      const s = await session();
      const p = await project(s);
      const t = await s.trigger({ project_id: p, project_spawn: true }), plain = await s.trigger();
      await byPerson(s);
      await moveProject(s, p, "active", rest);
      await s.person();
      expect(await s.get(t)).toMatchObject({ status: "paused", paused_by_project_id: p });
      expect((await s.get(t)).canceled_on_kill_at).toBeUndefined();
      expect((await s.get(plain)).status).toBe("scheduled");
      await moveProject(s, p, rest, "active");
      expect((await s.get(t)).status).toBe("scheduled");
    }
  });

  test("a project resumed since the stop: its trigger comes back armed", async () => {
    const s = await session();
    const p = await project(s);
    const t = await s.trigger({ project_id: p, project_spawn: true });
    await moveProject(s, p, "active", "paused");
    expect((await s.get(t)).status).toBe("paused");
    await byPerson(s);
    await moveProject(s, p, "paused", "active");
    await s.person();
    expect((await s.get(t)).status).toBe("scheduled");
    expect((await s.get(t)).paused_by_project_id).toBeUndefined();
  });

  test("a role paused after the stop holds every trigger of its session", async () => {
    const s = await session();
    const role = await seat(s);
    const t = await s.trigger();
    await stopSeat(s);
    await roleIs(s, role, "paused");
    await s.person();
    expect(await s.get(t)).toMatchObject({ status: "paused", paused_by_role_id: role });
  });

  test("a role resumed since the stop: what its pause paused is armed, what a person or the empty agenda paused is not", async () => {
    const s = await session();
    const role = await seat(s);
    const t = await s.trigger({ status: "paused", paused_by_role_id: role }), byHand = await s.trigger({ status: "paused" });
    const agenda = await s.trigger({ status: "paused", paused_by_role_id: role, role_id: role, title: ROLE_AGENDA_TITLE });
    await stopSeat(s);
    await s.person();
    expect((await s.get(t)).status).toBe("scheduled");
    expect((await s.get(t)).paused_by_role_id).toBeUndefined();
    expect((await s.get(byHand)).status).toBe("paused");
    expect(await s.get(agenda)).toMatchObject({ status: "paused", paused_by_role_id: role });
  });

  for (const [hadReports, hasReports] of [[true, false], [false, true]]) {
    test(`agenda wake uses current reports: ${hadReports} to ${hasReports}`, async () => {
      const s = await session();
      const role = await seat(s);
      const reports = (present: boolean) => s.t.run(async (ctx) => {
        const member = await ctx.db.query("team_memberships").withIndex("by_user_team", (q) => q.eq("user_id", s.user).eq("team_id", s.team)).first();
        await ctx.db.patch(member!._id, { managers: present ? [{ kind: "role", role_id: role }] : [] });
      });
      const sync = () => s.t.run(async (ctx) => syncRoleAgenda(ctx, await ctx.db.get(role), await ctx.db.get(s.id)));
      await reports(hadReports);
      const agenda = await s.trigger({ title: ROLE_AGENDA_TITLE, role_id: role, status: hadReports ? "scheduled" : "paused", ...(hadReports ? {} : { paused_by_role_id: role }) });
      const manual = await s.trigger({ title: ROLE_AGENDA_TITLE, role_id: role, status: "paused" });
      await stopSeat(s);
      await reports(hasReports);
      await sync();
      await s.person();
      expect((await s.get(agenda)).status).toBe(hasReports ? "scheduled" : "paused");
      expect((await s.get(manual)).status).toBe("paused");
      const status = (await s.get(agenda)).status;
      await sync();
      expect((await s.get(agenda)).status).toBe(status);
    });
  }

  for (const first of ["project", "role"]) for (const projectBeforeWake of [true, false]) {
    test(`overlapping holds stay paused when ${first} resumes first, project paused before wake ${projectBeforeWake}`, async () => {
      const s = await session();
      const p = await project(s);
      const role = await seat(s);
      await s.t.run(async (ctx) => {
        const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: s.team, bot_user_id: s.user, host_user_id: s.user, conversation_id: s.id, name: "Lead", status: "active", created_at: T0 });
        await ctx.db.patch(role, { anchor_id: anchor });
        await ctx.db.patch(s.team, { features: { org: true, work_queue: true } });
      });
      const t = await s.trigger({ project_id: p, project_spawn: true, run_at: T0 });
      const manual = await s.trigger({ project_id: p, project_spawn: true, status: "paused" });
      await stopSeat(s);
      if (projectBeforeWake) await moveProject(s, p, "active", "paused");
      await roleIs(s, role, "paused");
      await s.person();
      if (!projectBeforeWake) await moveProject(s, p, "active", "paused");
      const resumeProject = () => moveProject(s, p, "paused", "active");
      const resumeRole = () => s.t.mutation(api.orgRoles.resume, { api_token: TOKEN, role_id: String(role) });
      await (first === "project" ? resumeProject() : resumeRole());
      expect((await s.get(t)).status).toBe("paused");
      expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map((task) => task._id)).not.toContain(t);
      await (first === "project" ? resumeRole() : resumeProject());
      expect((await s.get(t)).status).toBe("scheduled");
      expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map((task) => task._id)).toContain(t);
      expect((await s.get(manual)).status).toBe("paused");
    });
  }

  test("a trigger whose pausing project is gone stays paused", async () => {
    const s = await session();
    const p = await project(s);
    const t = await s.trigger({ status: "paused", project_id: p, project_spawn: true, paused_by_project_id: p });
    await byPerson(s);
    await s.t.run((ctx) => ctx.db.delete(p));
    await s.person();
    expect((await s.get(t)).status).toBe("paused");
  });

  test("a trigger a since retired role paused stays paused", async () => {
    const s = await session();
    const role = await seat(s);
    const t = await s.trigger({ status: "paused", paused_by_role_id: role });
    await stopSeat(s);
    await roleIs(s, role, "retired");
    await s.person();
    expect((await s.get(t)).status).toBe("paused");
  });
});

for (const wakeFirst of [false, true]) for (const clientId of [undefined, "old-send"]) {
  test(`a stopped firing cannot enqueue after ${wakeFirst ? "wake" : "stop"}, client id ${!!clientId}`, async () => {
    const s = await session();
    const t = await s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 });
    expect(await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "old" })).not.toBeNull();
    await byPerson(s);
    if (wakeFirst) await s.person();
    const send = () => schedulerSend(s, t, clientId);
    expect(await send()).toBeNull();
    expect(await s.t.run(async ctx => (await ctx.db.query("pending_messages").collect()).filter(m => m.origin === "scheduler"))).toHaveLength(0);
    if (!wakeFirst) await s.person();
    expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "old" })).toBe(false);
    later(2 * MIN);
    expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map(task => task._id)).toContain(t);
    expect(await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "new" })).not.toBeNull();
    expect(await send()).not.toBeNull();
    expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "new" })).toBe(true);
    later(2 * MIN);
    expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map(task => task._id)).not.toContain(t);
  });
}

test("an old daemon cannot complete an undelivered firing after wake", async () => {
  const s = await session();
  const t = await s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 });
  expect(await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "old" })).not.toBeNull();
  await schedulerSend(s, t);
  await byPerson(s);
  await s.person();
  expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "old" })).toBe(false);
  later(2 * MIN);
  expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map((task) => task._id)).toContain(t);
  expect(await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "new" })).not.toBeNull();
  expect(await schedulerSend(s, t)).not.toBeNull();
  expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "new" })).toBe(true);
});

describe("event batches interrupted by a stop", () => {
  for (const delivered of [false, true]) for (const hasLate of [false, true]) {
    test(`delivery ${delivered ? "landed" : "cancelled"}, later events ${hasLate}`, async () => {
      const s = await session();
      const first = { event_type: "pr_comment", title: "First comment", at: T0 };
      const late = { event_type: "pr_comment", title: "Later comment", at: T0 + 1000, after_claim: true };
      const t = await s.trigger({ schedule_type: "event", interval_ms: undefined, run_at: T0, pending_events: [first] });
      const claim = await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "d1" });
      expect(claim).not.toBeNull();
      await schedulerSend(s, t);
      if (delivered) await s.t.run(async (ctx) => {
        for (const m of await ctx.db.query("pending_messages").collect()) {
          if (m.origin === "scheduler") await ctx.db.patch(m._id, { status: "delivered", delivered_at: Date.now() });
        }
      });
      later(1000);
      if (hasLate) await s.t.run((ctx) => ctx.db.patch(t, { pending_events: [first, late] }));
      await byPerson(s);
      expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "d1" })).toBe(false);
      later(MIN);
      await s.person();
      const expected = [...(delivered ? [] : [first]), ...(hasLate ? [late] : [])];
      const row = await s.get(t);
      expect(row.status).toBe("scheduled");
      expect(row.pending_events ?? []).toEqual(expected);
      const due = await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN });
      expect(due.some((task) => task._id === t)).toBe(expected.length > 0);
      if (!expected.length) expect(row.run_at).toBeUndefined();
      await s.person();
      expect(await s.get(t)).toEqual(row);
      if (expected.length) {
        expect(await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t, daemon_id: "d2" })).not.toBeNull();
        expect(await schedulerSend(s, t)).not.toBeNull();
        expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "d2" })).toBe(true);
        expect((await s.get(t)).pending_events).toBeUndefined();
        expect((await s.get(t)).run_at).toBeUndefined();
      }
    });
  }
});

// A firing into the session is claimed, then its message is sent, then the machine reports it done. A stop can fall
// between any two of these.
describe("a once trigger caught mid-firing fires once at most", () => {
  const claimed = (s: S) => s.trigger({ schedule_type: "once", interval_ms: undefined, run_at: T0 - MIN, status: "running", firing_generation: 1, firing_claimed_at: T0, lease_holder: "d1", lease_expires_at: T0 + 5 * MIN });
  const fire = (s: S, t: Id<"agent_tasks">) => schedulerSend(s, t);
  const landed = (s: S, status: string, extra: Record<string, unknown> = {}) => s.t.run(async (ctx) => { for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.patch(m._id, { status, ...extra } as any); });

  test("only claimed: it fires after the wake", async () => {
    const s = await session();
    const t = await claimed(s);
    later(1000);
    await byPerson(s);
    later(HOUR);
    await s.person();
    expect(await s.get(t)).toMatchObject({ status: "scheduled", run_at: T0 + 1000 + HOUR + MIN });
  });

  for (const [how, status, extra] of [["delivered", "delivered", { delivered_at: T0 }], ["pasted, not yet confirmed", "injected", { paste_verified_at: T0 }], ["taken by the machine", "injected", { claimed_at: T0 }]] as const) {
    test(`its message ${how} before the stop: it stays ended`, async () => {
      const s = await session();
      const t = await claimed(s);
      later(1000);
      await fire(s, t);
      await landed(s, status, extra);
      later(1000);
      await byPerson(s);
      later(HOUR);
      await s.person();
      expect((await s.get(t)).status).toBe("completed");
      expect((await s.get(t)).canceled_on_kill_at).toBeUndefined();
    });
  }

  test("its message still queued, so the stop cancelled it: it fires after the wake", async () => {
    const s = await session();
    const t = await claimed(s);
    later(1000);
    await fire(s, t);
    later(1000);
    await byPerson(s);
    later(HOUR);
    await s.person();
    expect((await s.get(t)).status).toBe("scheduled");
  });

  test("a late scheduler message cannot wake the stop: a person rearms it", async () => {
    for (const stop of [byPerson, byRun]) {
      const s = await session();
      const t = await claimed(s), other = await s.trigger();
      later(1000);
      await stop(s);
      later(1000);
      expect(await fire(s, t)).toBeNull();
      expect((await s.row()).inbox_killed_at).toBeNumber();
      await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t, daemon_id: "d1" } as any);
      later(HOUR);
      await s.person();
      expect((await s.get(t)).status).toBe("scheduled");
      expect((await s.get(other)).status).toBe("scheduled");
    }
  });

  test("a recurring one goes on at its next slot either way", async () => {
    const s = await session();
    const t = await s.trigger({ status: "running", firing_generation: 1, run_at: T0 - MIN, firing_claimed_at: T0, lease_holder: "d1", lease_expires_at: T0 + 5 * MIN });
    later(1000);
    await fire(s, t);
    await landed(s, "delivered", { delivered_at: T0 });
    await byPerson(s);
    await s.person();
    expect(await s.get(t)).toMatchObject({ status: "scheduled", run_at: T0 - MIN + HOUR });
  });
});

test("a delivery and a risk resend that clear a stop each ask once for its triggers, as whoever wrote the message", async () => {
  for (const human of [true, undefined]) {
    const db = makeFakeDb(fenced.tables());
    const asked: any[] = [];
    const ctx: any = Object.assign(await fenced.initializeAndReady(db), { runMutation: async (_fn: any, args: any) => { asked.push(args); } });
    const id = await enqueuePendingMessage(ctx, await db.get(fenced.CONVERSATION), fenced.USER, { content: "carry on", human, client_id: "wake" } as any);
    const claimed = await fenced.claimDelivery(ctx, id);
    expect(asked).toEqual([]);
    const wake = { conversation_id: fenced.CONVERSATION, ...(human ? { person: fenced.USER } : {}) };
    await db.patch(fenced.CONVERSATION, { inbox_killed_at: 1 });
    const started = await startDeliveryInDb(ctx, fenced.USER, { ...fenced.fence(claimed.permit), now: 21 });
    expect(asked).toEqual([wake]);
    await markDeliveryAmbiguousInDb(ctx, fenced.USER, { ...fenced.fence(started), failureCode: "ACK_LOST", failureMessage: "the turn may have landed", now: 22 });
    await db.patch(fenced.CONVERSATION, { inbox_killed_at: 1 });
    await abandonAmbiguousAndResendInDb(ctx, fenced.USER, { ...fenced.fence(started), newClientId: "wake-again", resolutionEvidence: "user accepted duplicate-effect risk", now: 23 });
    expect(asked).toEqual([wake, wake]);
  }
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
      'conversations.ts "web:killSession" user_id', // Kill in the app
      "conversations.ts stopCause given", // cast kill, --final or not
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
