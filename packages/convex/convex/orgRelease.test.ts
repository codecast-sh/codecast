// A retire of a role with a long history (orgRelease.ts). Union's Release
// Captain (or-46, 2026-12-28) could not be retired: the mutation released
// every session it had ever held in one transaction and hit the backend's
// 4,096 reads. The seat now comes down with a first page, and the rest leave
// page by page. Every transaction here runs under Convex's own limits.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { performCreateRole, performProvisionRole, performResetOrg, performRetireRole } from "./orgRoles";
import { applyRetire } from "./orgInit";
import { HANDOFF_DEADLINE_MS } from "./orgHandoff";
import { performUndo, planUndo, undoPagesCore } from "./orgChanges";
import { performReparentSession } from "./sessionOwnership";
import { RELEASE_PAGE, RELEASE_STALLED_MS } from "./orgRelease";

setDefaultTimeout(120_000);
const api = anyApi as any;

async function seed(sessions: number) {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.co" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { session_owners: true, org: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "admin", joined_at: 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: me, team_id: team, workspace: `team:${team}`, short_id: "pr-1", title: "Releases", status: "active", created_at: 1, updated_at: 1 } as any);
    const plan = await ctx.db.insert("plans", { user_id: me, team_id: team, workspace: `team:${team}`, short_id: "pl-1", title: "Ship", status: "active", project_id: project, created_at: 1, updated_at: 1 } as any);
    const base = { user_id: me, team_id: team, status: "active", started_at: 1, updated_at: now, message_count: 3, agent_type: "claude_code", is_private: false, team_visibility: "full", auto_shared: true } as any;
    const seat = await ctx.db.insert("conversations", { ...base, title: "The captain", session_id: "sess-seat", short_id: "jxseat1" });
    const head = await performCreateRole(ctx as any, me, { name: "Head of People", handle: "head-of-people", team_id: team } as any);
    const role = await performCreateRole(ctx as any, me, { name: "Release Captain", handle: "release", team_id: team, scope: { project_ids: [project], plan_ids: [] } } as any);
    await performProvisionRole(ctx as any, me, { role_id: String(role._id), adopt_conversation_id: String(seat) });
    for (let i = 0; i < sessions; i++) {
      // Most of a long history is finished, and all of it worked on the role's plan.
      await ctx.db.insert("conversations", { ...base, title: `Work ${i}`, session_id: `sess-${i}`, short_id: `jxw${String(i).padStart(4, "0")}`, org_role_id: role._id, org_role_hold: "bound", status: i % 4 ? "completed" : "active", active_plan_id: plan });
    }
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("ada_clisecret"), name: "studio", created_at: 1, last_used_at: 1, device_id: "dev" } as any);
    return { me, team, project, plan, seat, head: head._id, role: role._id };
  });
  /** Run what each function schedules, as the scheduler would, until nothing is left. */
  const settle = async () => {
    for (let quiet = 0; quiet < 3; ) {
      await new Promise((r) => setTimeout(r, 5));
      await t.finishInProgressScheduledFunctions();
      const open = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => ["pending", "inProgress"].includes(f.state.kind) && f.scheduledTime <= Date.now() && /orgRelease|orgHandoff|orgChanges/.test(f.name)).length);
      quiet = open ? 0 : quiet + 1;
    }
  };
  const failures = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.state.kind === "failed" && /orgRelease|orgHandoff|orgChanges/.test(f.name)).map((f: any) => `${f.name}: ${f.state.error}`));
  const retireNow = () => t.run((ctx) => performRetireRole(ctx as any, me(), { role_id: String(ids.role), handoff: "skip" }));
  const me = () => ids.me as any;
  const filed = (role: any) => t.run(async (ctx) => (await ctx.db.query("conversations").withIndex("by_org_role", (q: any) => q.eq("org_role_id", role)).collect()).length);
  const batchOf = () => t.run(async (ctx) => String((await ctx.db.query("org_changes").collect()).find((r: any) => r.kind === "retire" && r.subject.id === String(ids.role))!.batch));
  const work = (i: number) => t.run(async (ctx) => (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === `jxw${String(i).padStart(4, "0")}`)!._id);
  const keptIn = (batch: string) => t.run(async (ctx) => (await ctx.db.query("org_changes").collect()).filter((r: any) => String(r.batch) === batch).reduce((n: number, r: any) => n + (r.effects.sessions_kept ?? 0), 0));
  const row = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  return { t, ...ids, api_token: presentToken("ada_clisecret", "dev"), settle, failures, retireNow, filed, row, batchOf, work, keptIn };
}

describe("retiring a role with a long history", () => {
  test("a role that held 300 sessions retires: the seat at once, every session after it", async () => {
    const s = await seed(300);
    const out: any = await s.retireNow();
    expect(out).toMatchObject({ status: "retired", cleared: RELEASE_PAGE, still_releasing: true, standing_session: "retired" });
    expect((await s.row(s.role)).status).toBe("retired");
    expect((await s.row(s.seat)).standing_role_id).toBeUndefined();
    await s.settle();
    expect(await s.failures()).toEqual([]);
    expect(await s.filed(s.role)).toBe(0);
    expect((await s.row(s.role)).releasing).toBeUndefined();
    // The area fell back to the head of people, who takes every page as it takes the first.
    expect(await s.filed(s.head)).toBe(300);
    // One gesture stays one entry, and each session is in it once.
    const log = await s.t.run(async (ctx) => {
      const rows: any[] = (await ctx.db.query("org_changes").collect()).filter((r: any) => r.subject.id === String(s.role));
      const batch = rows.find((r) => r.kind === "retire").batch;
      return { batches: new Set(rows.filter((r) => r.effects.sessions_released).map((r) => r.batch)).size, released: rows.filter((r) => r.batch === batch).flatMap((r) => (r.effects.sessions_released ?? []).map((c: any) => c.conversation_id)) };
    });
    expect(log.batches).toBe(1);
    expect(log.released).toHaveLength(300);
    expect(new Set(log.released).size).toBe(300);
  });

  test("a running session is told to stop, whichever page it is on", async () => {
    const s = await seed(60);
    const last = await s.t.run(async (ctx) => {
      const conv = (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === "jxw0056")!;
      await ctx.db.insert("managed_sessions", { conversation_id: conv._id, session_id: "sess-56", user_id: s.me, last_heartbeat: Date.now(), agent_status: "working" } as any);
      return conv._id;
    });
    await s.retireNow();
    await s.settle();
    const told = await s.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === last && String(m.content).includes("(@release) was retired")).length);
    expect(told).toBe(1);
  });

  test("undo brings the role and all its sessions back, and redo retires it again", async () => {
    const s = await seed(130);
    await s.retireNow();
    await s.settle();
    const batch = await s.t.run(async (ctx) => String((await ctx.db.query("org_changes").collect()).find((r: any) => r.kind === "retire")!.batch));
    const preview = await s.t.run(async (ctx) => (await planUndo(ctx as any, s.me, batch)).preview);
    expect(preview.refused).toBeUndefined();
    expect(preview.will_change.flatMap((r: any) => r.effects.sessions_released ?? [])).toHaveLength(130);
    await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    expect((await s.row(s.role)).status).toBe("active");
    await s.settle();
    expect(await s.failures()).toEqual([]);
    expect(await s.filed(s.role)).toBe(130);
    expect(await s.filed(s.head)).toBe(0);
    await s.t.mutation(api.orgChanges.redo, { batch, api_token: s.api_token });
    await s.settle();
    expect(await s.failures()).toEqual([]);
    expect((await s.row(s.role)).status).toBe("retired");
    expect(await s.filed(s.role)).toBe(0);
  });

  for (const [when, i] of [["the first page", 3], ["a later page", 33]] as const) {
    for (const heir of [true, false]) {
      test(`a redo releases a teammate's session on ${when}, ${heir ? "with" : "without"} an heir`, async () => {
        const s = await seed(60);
        const theirs = await s.work(i);
        const left = await s.work(i + 1);
        await s.t.run(async (ctx) => {
          const person = async (name: string, onTeam: boolean) => {
            const id = await ctx.db.insert("users", { name, email: `${name}@x.co` } as any);
            if (onTeam) await ctx.db.insert("team_memberships", { user_id: id, team_id: s.team, role: "member", joined_at: 1, visibility: "full" } as any);
            return id;
          };
          const grace = await person("grace", true);
          await ctx.db.patch(theirs, { user_id: grace } as any);
          // Owned by someone who has since left the team.
          const alan = await person("alan", false);
          await ctx.db.insert("session_owners", { conversation_id: left, user_id: alan, added_by: alan, added_at: 1 } as any);
          await ctx.db.patch(left, { owner_user_id: alan } as any);
          if (!heir) await ctx.db.patch(s.head, { status: "retired" } as any);
        });
        const owners = async () => Promise.all([theirs, left].map(async (id) => { const c = await s.row(id); return [c.user_id, c.owner_user_id]; }));
        const before = await owners();
        await s.retireNow();
        await s.settle();
        const batch = await s.batchOf();
        for (const verb of ["undo", "redo", "undo", "redo"] as const) {
          const out: any = await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
          await s.settle();
          expect(await s.failures()).toEqual([]);
          expect(await s.filed(s.role)).toBe(verb === "undo" ? 60 : 0);
          expect(await s.keptIn(out.batch)).toBe(0);
          expect((await s.row(out.batch)).undoing).toBeUndefined();
          expect(await owners()).toEqual(before);
        }
      });
    }
  }

  test("a retire undone while its sessions were leaving can be redone, and undone whole again", async () => {
    const s = await seed(80);
    // The first page only, then the undo before the rest runs.
    const cut = (run: (ctx: any) => Promise<any>) => s.t.run((ctx) => run({ db: ctx.db, scheduler: { runAfter: async () => {} } }));
    await cut((ctx) => performRetireRole(ctx, s.me, { role_id: String(s.role), handoff: "skip" }));
    const batch = await s.batchOf();
    await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    await s.settle();
    expect(await s.filed(s.role)).toBe(80);
    const preview = await s.t.run(async (ctx) => (await planUndo(ctx as any, s.me, batch)).preview);
    expect(preview.refused).toBeUndefined();
    expect(preview.will_change.flatMap((r: any) => r.effects.sessions_released ?? [])).toHaveLength(80);
    // The redo is cut short too, before any session that never left has gone.
    await cut((ctx) => performUndo(ctx, s.me, { batch }, true));
    expect(await s.filed(s.role)).toBe(80 - RELEASE_PAGE);
    await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    await s.settle();
    expect(await s.filed(s.role)).toBe(80);
    for (const verb of ["redo", "undo", "redo", "undo"] as const) {
      const out: any = await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
      await s.settle();
      expect(await s.failures()).toEqual([]);
      expect(out.left_alone).toBe(0);
      expect(await s.keptIn(out.batch)).toBe(0);
      expect((await s.row(s.role)).status).toBe(verb === "undo" ? "active" : "retired");
      expect((await s.row(s.role)).releasing).toBeUndefined();
      expect(await s.filed(s.role)).toBe(verb === "undo" ? 80 : 0);
      expect(await s.filed(s.head)).toBe(verb === "undo" ? 0 : 80);
    }
  });

  test("an undo while sessions are still leaving keeps the rest with the role", async () => {
    const s = await seed(80);
    // The first page only: the rest is scheduled and has not run.
    const batch = await s.t.run(async (ctx) => {
      await performRetireRole({ db: ctx.db, scheduler: { runAfter: async () => {} } } as any, s.me, { role_id: String(s.role), handoff: "skip" });
      return String((await ctx.db.query("org_changes").collect()).find((r: any) => r.kind === "retire")!.batch);
    });
    expect(await s.filed(s.role)).toBe(80 - RELEASE_PAGE);
    await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    await s.t.mutation(api.orgRelease.next, { role_id: s.role });
    expect(await s.row(s.role)).toMatchObject({ status: "active" });
    expect((await s.row(s.role)).releasing).toBeUndefined();
    expect(await s.filed(s.role)).toBe(80);
  });
});

describe("an undo or redo that cannot put every session back", () => {
  test("a session that may not return stays, and every other one goes back", async () => {
    const s = await seed(130);
    await s.retireNow();
    await s.settle();
    const batch = await s.batchOf();
    // One on the first page, one on a later page.
    for (const i of [3, 77]) {
      const id = await s.work(i);
      await s.t.run((ctx) => ctx.db.patch(id, { is_private: true, team_visibility: "private" } as any));
    }
    const out: any = await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    expect(out.left_alone).toBe(1);
    await s.settle();
    expect(await s.failures()).toEqual([]);
    expect(await s.filed(s.role)).toBe(128);
    for (const i of [3, 77]) expect((await s.row(await s.work(i))).org_role_id).toBe(s.head);
    // The later page could not be judged in the preview, so the entry says it.
    expect(await s.keptIn(out.batch)).toBe(1);
    expect((await s.row(out.batch)).undoing).toBeUndefined();
  });

  test("a redo after the heir was retired leaves nothing under the retired role", async () => {
    const s = await seed(60);
    await s.retireNow();
    await s.settle();
    const batch = await s.batchOf();
    await s.t.mutation(api.orgChanges.undo, { batch, api_token: s.api_token });
    await s.settle();
    await s.t.run((ctx) => performRetireRole(ctx as any, s.me, { role_id: String(s.head), handoff: "skip" }));
    await s.settle();
    const out: any = await s.t.mutation(api.orgChanges.redo, { batch, api_token: s.api_token });
    await s.settle();
    expect(await s.failures()).toEqual([]);
    expect((await s.row(s.role)).status).toBe("retired");
    expect(await s.filed(s.role)).toBe(0);
    expect(await s.filed(s.head)).toBe(0);
    expect(out.left_alone).toBe(0);
    expect(await s.keptIn(out.batch)).toBe(0);
  });

  for (const [fits, count] of [["fits the first page", 6], ["does not", 60]] as const) {
    test(`an undo after that redo brings every session back, for a role that ${fits}`, async () => {
      const s = await seed(count);
      await s.retireNow();
      await s.settle();
      const batch = await s.batchOf();
      const go = async (verb: "undo" | "redo") => {
        const out: any = await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
        await s.settle();
        expect(await s.failures()).toEqual([]);
        expect(out.left_alone).toBe(0);
        expect(await s.keptIn(out.batch)).toBe(0);
        expect(await s.filed(s.role)).toBe(verb === "undo" ? count : 0);
      };
      await go("undo");
      await s.t.run((ctx) => performRetireRole(ctx as any, s.me, { role_id: String(s.head), handoff: "skip" }));
      await s.settle();
      await go("redo");
      const preview = await s.t.run(async (ctx) => (await planUndo(ctx as any, s.me, batch)).preview);
      expect(preview.left_alone).toEqual([]);
      expect(preview.will_change.flatMap((r: any) => r.effects.sessions_released ?? [])).toHaveLength(count);
      // Round again: the entry says where each session is after every turn.
      await go("undo");
      await go("redo");
      await go("undo");
    });
  }

  // One entry, as an accepted proposal writes it: the head of people retires and
  // its sessions go to @release, which then retires too.
  const both = async (first: number, ops = false) => {
    const s = await seed(14);
    const mine = await s.t.run(async (ctx) => {
      const { _id, _creationTime, ...like } = (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === "jxw0001") as any;
      const ids: any[] = [];
      for (let i = 0; i < first; i++) ids.push(await ctx.db.insert("conversations", { ...like, title: `Head ${i}`, session_id: `head-${i}`, short_id: `jxh${String(i).padStart(4, "0")}`, org_role_id: s.head }));
      return ids;
    });
    const last = ops ? await s.t.run(async (ctx) => {
      // A role that covers the project, so it inherits what the narrower @release leaves.
      await ctx.db.patch(s.role, { scope: { project_ids: [], plan_ids: [s.plan] } } as any);
      return (await performCreateRole(ctx as any, s.me, { name: "Ops", handle: "ops", team_id: s.team, scope: { project_ids: [s.project], plan_ids: [] } } as any))._id;
    }) : null;
    const batch = await s.t.run(async (ctx) => {
      for (const role of [s.head, s.role]) await performRetireRole(ctx as any, s.me, { role_id: String(role), handoff: "skip" });
      const rows = (await ctx.db.query("org_changes").collect()).filter((r: any) => r.kind === "retire");
      expect(new Set(rows.map((r: any) => String(r.batch))).size).toBe(1);
      return String(rows[0].batch);
    });
    await s.settle();
    const go = async (verb: "undo" | "redo") => {
      const out: any = await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
      await s.settle();
      expect(await s.failures()).toEqual([]);
      expect(out.left_alone).toBe(0);
      expect(await s.keptIn(out.batch)).toBe(0);
      expect(await s.filed(s.head)).toBe(verb === "undo" ? first : 0);
      expect(await s.filed(s.role)).toBe(verb === "undo" ? 14 : 0);
      if (verb === "undo") for (const id of mine) expect((await s.row(id)).org_role_id).toBe(s.head);
    };
    return { s, go, last };
  };
  for (const first of [4, 12]) {
    test(`an entry that retired two roles, the first with ${first} sessions, puts each session back where it started`, async () => {
      const { go } = await both(first);
      for (const verb of ["undo", "redo", "undo", "redo", "undo"] as const) await go(verb);
    });

    test(`the same with ${first} sessions, when the role that took them all was retired before the redo`, async () => {
      const { s, go, last } = await both(first, true);
      expect(await s.filed(last)).toBeGreaterThan(0);
      await go("undo");
      await s.t.run((ctx) => performRetireRole(ctx as any, s.me, { role_id: String(last), handoff: "skip" }));
      await s.settle();
      for (const verb of ["redo", "undo", "redo", "undo"] as const) await go(verb);
    });
  }

  test("sessions an entry moved to a role and back, when it then retired that role, stay where they are", async () => {
    const s = await seed(14);
    const moved = await s.work(13);
    const batch = await s.t.run(async (ctx) => {
      await ctx.db.patch(moved, { org_role_id: s.head } as any);
      await performReparentSession(ctx as any, s.me, { session_id: String(moved), target: { kind: "role", role_id: String(s.role) } } as any);
      await performRetireRole(ctx as any, s.me, { role_id: String(s.role), handoff: "skip" });
      return String((await ctx.db.query("org_changes").collect()).find((r: any) => r.kind === "retire")!.batch);
    });
    await s.settle();
    expect(await s.filed(s.head)).toBe(14);
    for (const verb of ["undo", "redo", "undo"] as const) {
      await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
      await s.settle();
      expect(await s.failures()).toEqual([]);
      expect(await s.filed(s.role)).toBe(verb === "undo" ? 13 : 0);
      expect((await s.row(moved)).org_role_id).toBe(s.head);
    }
  });

  test("an undo that lost its next page goes on, and a page that keeps failing holds back no other", async () => {
    const s = await seed(60);
    await s.retireNow();
    await s.settle();
    const batch = await s.batchOf();
    const { batch: undo }: any = await s.t.run((ctx) => performUndo({ db: ctx.db, scheduler: { runAfter: async () => {} } } as any, s.me, { batch }));
    expect(await s.filed(s.role)).toBe(RELEASE_PAGE);
    const left: string[] = (await s.row(undo)).undoing.rows;
    expect((await s.t.mutation(api.orgHandoff.sweep, {})).resumed).toEqual([]);
    await s.t.run(async (ctx) => { const b: any = await ctx.db.get(undo); await ctx.db.patch(undo, { undoing: { ...b.undoing, at: Date.now() - RELEASE_STALLED_MS - 1 } } as any); });
    expect((await s.t.mutation(api.orgHandoff.sweep, {})).resumed).toEqual([undo]);
    expect((await s.row(undo)).undoing.rows).toEqual([...left.slice(1), left[0]]);
    await s.settle();
    expect(await s.filed(s.role)).toBe(60);
  });

  // Undo and redo pressed at any moment, with pages of the last one still to run.
  for (const heir of [true, false]) {
    for (const ran of [0, 2]) {
      test(`an undo after ${ran} of the redo's pages stops the rest, and it can be redone, ${heir ? "with" : "without"} an heir`, async () => {
        const s = await seed(60);
        if (!heir) await s.t.run((ctx) => ctx.db.patch(s.head, { status: "retired" } as any));
        await s.retireNow();
        await s.settle();
        const batch = await s.batchOf();
        const go = async (verb: "undo" | "redo") => {
          const out: any = await s.t.mutation(api.orgChanges[verb], { batch, api_token: s.api_token });
          await s.settle();
          expect(await s.failures()).toEqual([]);
          expect(await s.keptIn(out.batch)).toBe(0);
          expect((await s.row(s.role)).status).toBe(verb === "undo" ? "active" : "retired");
          expect(await s.filed(s.role)).toBe(verb === "undo" ? 60 : 0);
        };
        await go("undo");
        const cut = { runAfter: async () => {} };
        const { batch: redo }: any = await s.t.run((ctx) => performUndo({ db: ctx.db, scheduler: cut } as any, s.me, { batch }, true));
        for (let i = 0; i < ran; i++) await s.t.run((ctx) => undoPagesCore({ db: ctx.db, scheduler: cut } as any, redo));
        expect(await s.filed(s.role)).toBe(50 - ran * RELEASE_PAGE);
        await go("undo");
        expect((await s.row(redo)).undoing).toBeUndefined();
        const preview = await s.t.run(async (ctx) => (await planUndo(ctx as any, s.me, batch)).preview);
        expect(preview.refused).toBeUndefined();
        expect(new Set(preview.will_change.flatMap((r: any) => (r.effects.sessions_released ?? []).map((c: any) => c.conversation_id))).size).toBe(60);
        for (const verb of ["redo", "undo", "redo", "undo"] as const) await go(verb);
        // The redo that was cut off stays off, whatever ran since.
        await s.t.mutation(api.orgChanges.undoPages, { batch: redo });
        expect(await s.filed(s.role)).toBe(60);
        expect(await s.keptIn(redo)).toBe(0);
      });
    }
  }
});

describe("what a retire reports", () => {
  test("a long role's count says the rest are still leaving", async () => {
    const s = await seed(30);
    const applied = await s.t.run((ctx) => applyRetire(ctx as any, s.me, { team_id: s.team } as any, "@head-of-people"));
    expect(applied.note).not.toContain("so far");
    const reset = await s.t.run((ctx) => performResetOrg(ctx as any, s.me, { team_id: s.team }));
    expect(reset).toMatchObject({ sessions_returned: RELEASE_PAGE, still_releasing: true });
    await s.settle();
    expect(await s.filed(s.role)).toBe(0);
  });
});

describe("the handoff sweep", () => {
  test("a role that cannot close leaves the others to close, and a long one closes past its deadline", async () => {
    const s = await seed(60);
    const past = Date.now() - 1000;
    const waiting = { reason: "retire", started_at: past - HANDOFF_DEADLINE_MS, deadline: past, by: s.me, receivers: [], retire: {} } as any;
    const broken = await s.t.run(async (ctx) => {
      // Whoever asked for this one is gone, so its retire is refused every time.
      const gone = await ctx.db.insert("users", { name: "Gone", email: "gone@x.co" } as any);
      const b = await performCreateRole(ctx as any, s.me, { name: "Broken", handle: "broken", team_id: s.team } as any);
      await ctx.db.patch(b._id, { handing_over: { ...waiting, by: gone } } as any);
      await ctx.db.patch(s.role, { handing_over: waiting } as any);
      return b._id;
    });
    const { due } = await s.t.mutation(api.orgHandoff.sweep, {});
    expect(due).toHaveLength(2);
    await s.settle();
    expect((await s.row(broken)).status).toBe("active");
    expect((await s.row(s.role)).status).toBe("retired");
    expect(await s.filed(s.role)).toBe(0);
    expect(await s.failures()).toHaveLength(1);
  });

  test("a release that lost its next page goes on", async () => {
    const s = await seed(60);
    await s.t.run((ctx) => performRetireRole({ db: ctx.db, scheduler: { runAfter: async () => {} } } as any, s.me, { role_id: String(s.role), handoff: "skip" }));
    expect((await s.t.mutation(api.orgHandoff.sweep, {})).resumed).toEqual([]);
    await s.t.run(async (ctx) => { const r: any = await ctx.db.get(s.role); await ctx.db.patch(s.role, { releasing: { ...r.releasing, at: Date.now() - RELEASE_STALLED_MS - 1 } } as any); });
    expect((await s.t.mutation(api.orgHandoff.sweep, {})).resumed).toHaveLength(1);
    await s.settle();
    expect(await s.filed(s.role)).toBe(0);
  });
});
