// A priority orchestrator's lifecycle (pl-1202 "Code-side lifecycle"):
// creating a priority starts none, restore wakes a running one and set aside /
// snooze / merge put it to sleep, focus never holds it, it may not stash or
// kill what is live, and its person may delete it. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { doCreate } from "./priorityCreate";
import { focusExplain } from "./lib/priorityFocus";
import { deleteSessionAsOwner } from "./sessionDelete";
import type { Id } from "./_generated/dataModel";
import { ADA, DAY, NOW, pri, ps, world } from "./prioritySessions.lifecycle.testkit";

setDefaultTimeout(60_000);

describe("creating a priority starts no orchestrator", () => {
  test("from the CLI, the web, the listener, and by a teammate for its owner", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ada, { github_username: "ada" }));
    const before = await w.started();
    const ada = w.t.withIdentity({ subject: `${w.ada}|s` });
    const made = [
      await w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch the beta", workspace: "team", team_id: w.acme }),
      await ada.mutation((api as any).dispatch.dispatch, { action: "createPriority", args: ["k1", { workspace: w.ws, title: "Launch day" }] }),
      await w.t.run((ctx: any) => doCreate(ctx, w.ada, { workspace: w.ws, title: "Hire a designer" })),
      await w.t.run((ctx: any) => doCreate(ctx, w.bea, { workspace: w.ws, title: "Fix onboarding", owner: "@ada" })),
    ];
    for (const res of made as any[]) expect(res?.error).toBeUndefined();
    const rows: any[] = await w.t.run((ctx: any) => ctx.db.query("priorities").collect());
    expect(rows.map((p) => p.title)).toEqual(expect.arrayContaining(["Launch the beta", "Launch day", "Hire a designer", "Fix onboarding"]));
    expect(rows.filter((p) => p.session_id)).toEqual([]);
    expect(await w.started()).toEqual(before);
  });
});

describe("restore, snooze, set aside and merge", () => {
  test("restore of a set-aside priority wakes its running session; set aside first cancels its armed next looks", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review pri-1", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.mutation(pri.cliSetAside, { api_token: ADA, short_id: "pri-1" });
    expect((await w.get(look)).status).toBe("cancelled");
    await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
    const pending: any[] = await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect());
    expect(pending.map((m) => m.content).join("\n")).toContain("A note on pri-1: Ada restored it: it is active again.");
  });

  test("snooze cancels the next looks", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + DAY });
    expect((await w.get(look)).status).toBe("cancelled");
  });

  test("with none running, a restore, an unsnooze, a snooze's end and a merge into it start nothing: each leaves its note", async () => {
    const w = await world();
    const before = await w.started();
    const said = async () => (await w.notes(w.p2)).map((n) => n.text).join("\n");
    await w.t.mutation(pri.cliSetAside, { api_token: ADA, short_id: "pri-2" });
    await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-2" });
    expect(await said()).toContain("Ada restored it: it is active again.");
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: NOW + DAY });
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: null });
    expect(await said()).toContain("Ada woke it from its snooze");
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: NOW + DAY });
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p2, snoozed_until: NOW + DAY })).toEqual({ woke: true });
    expect(await said()).toContain("Ada's snooze of it ran out");
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2" });
    expect(await said()).toContain("pri-1");
    expect((await w.get(w.p2)).session_id).toBeUndefined();
    expect(await w.started()).toEqual(before);
  });

  test("a snooze that runs out wakes its session; a re-snooze or an earlier wake makes the old wake a no-op", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const told = async () => ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[]).map((m) => m.content).join("\n");
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + DAY });
    const [first] = await w.scheduled("wakeFromSnooze");
    expect(first.args[0]).toEqual({ priority_id: w.p1, snoozed_until: NOW + DAY });
    expect(first.scheduledTime).toBe(NOW + DAY);
    // Re-snoozed for longer: the first end is no wake.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + 2 * DAY });
    expect(await w.t.mutation(ps.wakeFromSnooze, first.args[0])).toEqual({ woke: false });
    expect(await told()).not.toContain("ran out");
    // The second end is.
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: NOW + 2 * DAY })).toEqual({ woke: true });
    expect(await told()).toContain("A note on pri-1: Ada's snooze of it ran out: it is active again.");
    // Woken early by the person: the scheduled end changes nothing.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + 3 * DAY });
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: NOW + 3 * DAY })).toEqual({ woke: false });
  });

  test("merge tells the survivor's session the absorbed plan body, and kills the absorbed session and its workers", async () => {
    const w = await world();
    const survivor = await w.seat(w.p2, "jx7pri2");
    const absorbed = await w.seat(w.p1, "jx7pri1");
    const worker = await w.conv("jx7wrk1", { parent_conversation_id: absorbed, is_subagent: true });
    await w.t.run(async (ctx: any) => {
      const doc = await ctx.db.insert("docs", { user_id: w.ada, title: "pri-1 plan", content: "Done when ten people use it.", created_at: NOW, updated_at: NOW } as any);
      await ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-7", title: "pri-1", status: "active", source: "agent", doc_id: doc, created_at: NOW, updated_at: NOW } as any);
    });
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-7", conversation_id: "uuid-jx7pri1" });
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2" });
    const told: any[] = await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), survivor)).collect());
    expect(told.map((m) => m.content).join("\n")).toContain("Done when ten people use it.");
    expect((await w.get(absorbed)).inbox_killed_at).toBeDefined();
    expect((await w.get(worker)).inbox_dismissed_at).toBeDefined();
  });
});

describe("focus, delete and the stash and kill guard", () => {
  test("a priority session is never held by the top-priorities focus; the same priority's other session is", async () => {
    const w = await world();
    const s = await w.seat(w.p2, "jx7pri2");
    const other = await w.conv("jx7oth1", { priority_id: w.p2 });
    const user = { _id: w.ada, priority_focus: [{ workspace: w.ws, top: 1 }] } as any;
    const verdict = (c: Id<"conversations">) => w.t.run(async (ctx: any) => focusExplain(ctx, user, await ctx.db.get(c)));
    expect(await verdict(s)).toMatchObject({ held: false, reason: "priority_session" });
    expect(await verdict(other)).toMatchObject({ held: true, reason: "out_of_top" });
  });

  test("its person may delete it, though it is persistent; a persistent session that is no priority's is still refused", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    // It bound its spine plan while it ran.
    await w.t.run((ctx: any) => ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-3", title: "pri-1", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any));
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-3", conversation_id: "uuid-jx7pri1" });
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review pri-1", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, s));
    expect(await w.get(s)).toBeNull();
    // Its armed next looks die with it: a kill spares a persistent session's, a delete does not.
    expect((await w.get(look)).status).toBe("cancelled");
    // Its priority lets it go, and no note starts another.
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: true, source_kind: "settle" });
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    const standing = await w.conv("jx7std1", { persistent: true });
    await expect(w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, standing))).rejects.toThrow("standing session cannot be deleted");
  });

  test("it cannot stash or kill a session that is working, dormant or waiting on the person; done ones and its own workers it may", async () => {
    const w = await world();
    const me = await w.seat(w.p1, "jx7pri1");
    const at = NOW - 60_000;
    // Settled ten minutes ago.
    const parked = Date.now() - 10 * 60_000;
    const working = await w.conv("jx7wkg1");
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { user_id: w.ada, session_id: "uuid-jx7wkg1", conversation_id: working, agent_status: "working", agent_status_updated_at: Date.now() - 5_000, last_heartbeat: Date.now() - 1_000, pid: 1, started_at: 1 } as any));
    // Parked on a standing trigger.
    const dormant = await w.conv("jx7drm1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "dormant", thread_state_at: parked, armed_trigger_kind: "standing" });
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { user_id: w.ada, session_id: "uuid-jx7drm1", conversation_id: dormant, agent_status: "dormant", agent_status_updated_at: parked, last_heartbeat: Date.now() - 1_000, pid: 2, started_at: 1 } as any));
    const asking = await w.conv("jx7ask1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "blocked", thread_state_at: parked });
    const done = await w.conv("jx7don1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "done", thread_state_at: parked });
    const worker = await w.conv("jx7wrk1", { parent_conversation_id: me, is_subagent: true, thread_state_status: "blocked", thread_state_at: at, last_turn_at: at - 1_000 });
    const hide = (session: string, action: "dismiss" | "kill", from_session = "uuid-jx7pri1") =>
      w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session, action, from_session });
    for (const [s, why] of [["jx7wkg1", "working"], ["jx7drm1", "dormant"], ["jx7ask1", "waiting on its person"]] as const) {
      for (const action of ["dismiss", "kill"] as const) await expect(hide(s, action)).rejects.toThrow(`pri-1's session cannot ${action === "kill" ? "kill" : "stash"} ${s}: it is ${why}`);
    }
    for (const c of [working, dormant, asking]) expect((await w.get(c)).inbox_stashed_at ?? (await w.get(c)).inbox_dismissed_at).toBeUndefined();
    await hide("jx7don1", "dismiss");
    expect((await w.get(done)).inbox_stashed_at).toBeDefined();
    await hide("jx7wrk1", "kill");
    expect((await w.get(worker)).inbox_dismissed_at).toBeDefined();
    // The same stash from Ada's own session, which is no priority's: allowed.
    await hide("jx7ask1", "dismiss", "uuid-jx7ada1");
    expect((await w.get(asking)).inbox_stashed_at).toBeDefined();
  });

  test("it stashes and kills a session in any state once its person asked", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const parked = Date.now() - 10 * 60_000;
    const asking = await w.conv("jx7ask1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "blocked", thread_state_at: parked });
    const hide = (action: "dismiss" | "kill", asked?: boolean) =>
      w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session: "jx7ask1", action, from_session: "uuid-jx7pri1", ...(asked ? { asked } : {}) });
    await expect(hide("kill")).rejects.toThrow("run it again with --asked");
    await hide("dismiss", true);
    expect((await w.get(asking)).inbox_stashed_at).toBeDefined();
    await hide("kill", true);
    expect((await w.get(asking)).inbox_killed_at).toBeDefined();
  });
});

describe("ct-110184 review fixes", () => {
  test("every write verb from the priority's own session bumps its written_at; the same verb from another session does not", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const writtenAt = async () => (await w.get(w.p1)).written_at;
    const verbs: Array<[string, Record<string, unknown>]> = [
      ["cliMove", { short_id: "pri-1", to: 2 }],
      ["cliCorrect", { short_id: "pri-1", text: "it is about the beta" }],
      ["cliSnooze", { short_id: "pri-1", until: Date.now() + DAY }],
      ["cliSnooze", { short_id: "pri-1", until: null }],
      ["cliSetAside", { short_id: "pri-1" }],
      ["cliRestore", { short_id: "pri-1" }],
      ["cliClose", { short_id: "pri-1" }],
    ];
    for (const [fn, args] of verbs) {
      // From Ada's other session: no bump.
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
      const other = await w.t.mutation(pri[fn], { api_token: ADA, ...args, conversation_id: "uuid-jx7ada1" });
      expect(other?.error).toBeUndefined();
      expect(await writtenAt()).toBe(1);
      // Undo the write so the own session's same verb is a write again.
      if (fn === "cliSnooze" && args.until !== null) await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
      if (fn === "cliSnooze" && args.until === null) await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: Date.now() + DAY });
      if (fn === "cliSetAside" || fn === "cliClose") await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
      if (fn === "cliRestore") await w.t.mutation(pri.cliSetAside, { api_token: ADA, short_id: "pri-1" });
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
      const own = await w.t.mutation(pri[fn], { api_token: ADA, ...args, conversation_id: "uuid-jx7pri1" });
      expect(own?.error).toBeUndefined();
      expect(await writtenAt()).toBeGreaterThan(1);
    }
    // A merge from the absorbed priority's own session bumps it; from no session, nothing.
    await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2", conversation_id: "uuid-jx7pri1" });
    expect(await writtenAt()).toBeGreaterThan(1);
  });

  test("the priority's own session binding a plan makes it the spine (plan_id); a link, or another session's bind, does not", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const plan = (short_id: string) => w.t.run((ctx: any) => ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id, title: short_id, status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any));
    const serving = await plan("pl-2");
    const spine = await plan("pl-3");
    await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "pl-2", conversation_id: "uuid-jx7pri1" });
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-2", conversation_id: "uuid-jx7ada1" });
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-3", conversation_id: "uuid-jx7pri1" });
    expect(String((await w.get(w.p1)).plan_id)).toBe(String(spine));
    expect(serving).toBeDefined();
  });

  test("binding refuses a plan of another workspace from the priority's own session, and a team plan from a private session that is no priority's", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    await w.t.run(async (ctx: any) => {
      const beta = await ctx.db.insert("teams", { name: "Beta", created_at: NOW });
      await ctx.db.insert("team_memberships", { user_id: w.ada, team_id: beta, role: "member", joined_at: 1 });
      await ctx.db.insert("plans", { user_id: w.ada, workspace: `team:${beta}`, team_id: beta, short_id: "pl-7", title: "Beta's", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any);
      // A team plan from before the stored workspace key: its team decides.
      await ctx.db.insert("plans", { user_id: w.ada, team_id: w.acme, short_id: "pl-8", title: "Acme's", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any);
    });
    await w.conv("jx7priv");
    const bind = (short_id: string, session: string) => w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id, conversation_id: `uuid-${session}` });
    await expect(bind("pl-7", "jx7pri1")).rejects.toThrow(/another workspace/);
    await expect(bind("pl-8", "jx7priv")).rejects.toThrow(/another workspace/);
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
  });

  test("a server wake skips a priority that is asleep, set aside or done: the note is written, nothing is delivered", async () => {
    for (const patch of [{ snoozed_until: NOW + DAY }, { status: "set_aside" }, { status: "done", done_at: NOW }]) {
      const w = await world();
      const s = await w.seat(w.p1, "jx7pri1");
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, patch));
      const res = await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "Its critical path is complete.", wake: true, source_kind: "settle" });
      expect(res).toMatchObject({ delivered: false, session: { state: "running" } });
      const notes: any[] = await w.t.run((ctx: any) => ctx.db.query("priority_notes").collect());
      expect(notes).toHaveLength(1);
      expect(((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[])).toEqual([]);
    }
  });

  test("a snooze's end wakes once: two ends at the same time, or an unsnooze after it ran out, wake nothing more", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const wakes = async () => ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[]).filter((m) => m.content.includes("ran out") || m.content.includes("woke it")).length;
    const until = Date.now() + DAY;
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until });
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until });
    // The end comes: the snooze is over in the row too.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { snoozed_until: until }));
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: until })).toEqual({ woke: true });
    expect((await w.get(w.p1)).snoozed_until).toBeUndefined();
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: until })).toEqual({ woke: false });
    expect(await wakes()).toBe(1);
    // A snooze that ran out with no end fired yet (the row still says it): the person's unsnooze wakes nothing.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { snoozed_until: Date.now() - 1_000 }));
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
    expect(await wakes()).toBe(1);
  });
});
