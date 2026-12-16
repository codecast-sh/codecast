import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { collectOrgWaiting, scanWorkspaceCandidates, WAITING_SCAN_CAP } from "./orgWaiting";
import { inboxEpoch } from "@codecast/shared/contracts";

const DAY = 24 * 60 * 60 * 1000;

async function seed(t: ReturnType<typeof convexTest>) {
  return t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string, extra: Record<string, unknown> = {}) => ctx.db.insert("users", { name, ...extra } as any);
    const viewer = await user("Viewer");
    const bea = await user("Bea");
    const cal = await user("Cal");
    const bot = await user("Bot", { is_bot: true });
    const outsider = await user("Outsider");
    const T = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    const O = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "o" });
    for (const u of [viewer, bea, cal, bot]) await ctx.db.insert("team_memberships", { user_id: u, team_id: T, role: "member", joined_at: now });
    await ctx.db.insert("team_memberships", { user_id: outsider, team_id: O, role: "member", joined_at: now });
    await ctx.db.insert("team_memberships", { user_id: bea, team_id: O, role: "member", joined_at: now });

    const lead = await ctx.db.insert("org_roles", {
      short_id: "or-1", scope_type: "team", host_user_id: bea, created_at: now, updated_at: now,
      team_id: T, name: "Lead", handle: "lead", status: "active",
      scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: bea },
    } as any);
    const hand = await ctx.db.insert("org_roles", {
      short_id: "or-2", scope_type: "team", host_user_id: bea, created_at: now, updated_at: now,
      team_id: T, name: "Hand", handle: "hand", status: "active",
      scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "role", role_id: lead },
    } as any);

    const session = (label: string, user_id: any, opts: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id, team_id: T, is_private: false, agent_type: "claude_code", session_id: label, title: label,
      started_at: now - DAY, updated_at: now - 2 * 60 * 60_000, message_count: 4, last_message_role: "assistant", status: "active",
      ...opts,
    } as any);

    const ids = {
      viewerPrivate: await session("viewer private waiting", viewer, { is_private: true }),
      beaTeam: await session("bea team waiting", bea),
      beaPrivate: await session("bea private waiting", bea, { is_private: true }),
      beaOtherTeam: await session("bea waiting in O", bea, { team_id: O }),
      calOld: await session("cal old waiting", cal, { updated_at: now - 10 * DAY, started_at: now - 11 * DAY }),
      calDone: await session("cal done", cal, { thread_state_status: "done" }),
      calDismissed: await session("cal dismissed", cal, { inbox_dismissed_at: now - 1000 }),
      botHand: await session("bot hand waiting", bot, { org_role_id: hand }),
      beaCompleted: await session("bea completed waiting", bea, { status: "completed" }),
    };
    for (let i = 0; i < 70; i++) {
      await session(`cal fresh ${i}`, cal, { message_count: 0, last_message_role: undefined, updated_at: now - 1000 * (i + 1) });
    }
    await ctx.db.insert("session_owners", { conversation_id: ids.beaTeam, user_id: cal, added_by: bea, added_at: now } as any);
    return { viewer, bea, cal, bot, outsider, T, O, lead, hand, ids };
  });
}

test("the waiting feed lists every readable needs-input session in the workspace, old ones included", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  const res: any = await t.withIdentity({ subject: s.viewer }).query(api.orgWaiting.list, { team_id: s.T });
  const titles = res.sessions.map((r: any) => r.title).sort();
  expect(titles).toEqual([
    "bea completed waiting",
    "bea team waiting",
    "bot hand waiting",
    "cal old waiting",
    "viewer private waiting",
  ]);
  expect(res.workspace).toBe(`team:${s.T}`);
  expect(res.rows.every((r: any) => r.workspace === `team:${s.T}`)).toBe(true);
  expect(res.rows.map((r: any) => String(r._id)).sort()).toEqual(res.sessions.map((r: any) => String(r._id)).sort());
  expect(res.truncated).toEqual([]);

  const board: any = await t.withIdentity({ subject: s.viewer }).query(api.conversations.listTeamInboxSessions, { activeTeamId: s.T });
  expect(board.sessions.map((r: any) => r.title)).not.toContain("cal old waiting");

  const by = new Map(res.rows.map((r: any) => [String(r._id), r.waits_on]));
  expect(by.get(String(s.ids.beaTeam))).toEqual({ via: "owners", user_ids: [s.cal], role_id: null });
  expect(by.get(String(s.ids.calOld))).toEqual({ via: "owners", user_ids: [s.cal], role_id: null });
  expect(by.get(String(s.ids.viewerPrivate))).toEqual({ via: "owners", user_ids: [s.viewer], role_id: null });
  expect(by.get(String(s.ids.botHand))).toEqual({ via: "role", user_ids: [s.bea], role_id: s.hand });
});

test("another member sees their own private waiting session and not the viewer's", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  const res: any = await t.withIdentity({ subject: s.bea }).query(api.orgWaiting.list, { team_id: s.T });
  const titles = res.sessions.map((r: any) => r.title);
  expect(titles).toContain("bea private waiting");
  expect(titles).not.toContain("viewer private waiting");
  expect(titles).not.toContain("bea waiting in O");
});

test("a teammate's session the viewer hid stays off the feed", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("inbox_hides", { user_id: s.viewer, conversation_id: s.ids.beaTeam, kind: "dismiss", at: Date.now() } as any);
  });
  const res: any = await t.withIdentity({ subject: s.viewer }).query(api.orgWaiting.list, { team_id: s.T });
  expect(res.sessions.map((r: any) => r.title)).not.toContain("bea team waiting");
});

test("a team the caller is not in answers null", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  expect(await t.withIdentity({ subject: s.outsider }).query(api.orgWaiting.list, { team_id: s.T })).toBeNull();
  expect(await t.query(api.orgWaiting.list, { team_id: s.T })).toBeNull();
});

test("a session shared as a summary lists without its prompt text", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  await t.run(async (ctx) => {
    await ctx.db.patch(s.ids.beaTeam, { team_visibility: "summary", last_message_preview: "secret prompt" } as any);
  });
  const res: any = await t.withIdentity({ subject: s.viewer }).query(api.orgWaiting.list, { team_id: s.T });
  const row = res.sessions.find((r: any) => String(r._id) === String(s.ids.beaTeam));
  expect(row).toBeDefined();
  expect(JSON.stringify(row)).not.toContain("secret prompt");
});

test("a settled session whose nested child is still producing is not waiting", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  for (const owner of ["viewer", "bea"] as const) {
    await t.run(async (ctx) => {
      const now = Date.now();
      const runner = s[owner];
      const parent = await ctx.db.insert("conversations", {
        user_id: runner, team_id: s.T, is_private: false, agent_type: "claude_code", session_id: `parent-${owner}`, title: `parent of ${owner}`,
        started_at: now - 3 * 60 * 60_000, updated_at: now - 2 * 60 * 60_000, message_count: 4, last_message_role: "assistant", status: "active",
      } as any);
      const child = await ctx.db.insert("conversations", {
        user_id: runner, team_id: s.T, is_private: false, agent_type: "claude_code", session_id: `child-${owner}`, title: `child of ${owner}`,
        parent_conversation_id: parent, is_subagent: true,
        started_at: now - 60_000, updated_at: now - 5_000, message_count: 2, last_message_role: "assistant", status: "active",
      } as any);
      await ctx.db.insert("managed_sessions", {
        session_id: `child-${owner}`, conversation_id: child, user_id: runner, pid: 1,
        started_at: now - 60_000, last_heartbeat: now - 1_000, agent_status: "working", agent_status_updated_at: now - 5_000,
      } as any);
    });
  }
  const res: any = await t.withIdentity({ subject: s.viewer }).query(api.orgWaiting.list, { team_id: s.T });
  const titles = res.sessions.map((r: any) => r.title);
  expect(titles).not.toContain("parent of viewer");
  expect(titles).not.toContain("parent of bea");
  expect(titles).toContain("bea team waiting");
});

test("a teammate's private session the viewer co-owns is on the viewer's feed", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("session_owners", { conversation_id: s.ids.beaPrivate, user_id: s.viewer, added_by: s.bea, added_at: Date.now() } as any);
  });
  const res: any = await t.withIdentity({ subject: s.viewer }).query(api.orgWaiting.list, { team_id: s.T });
  const row = res.sessions.find((r: any) => String(r._id) === String(s.ids.beaPrivate));
  expect(row?.owned_by_me).toBe(true);
  expect(res.rows.find((r: any) => String(r._id) === String(s.ids.beaPrivate))?.waits_on.user_ids.map(String).sort()).toEqual([String(s.viewer)]);
  const cal: any = await t.withIdentity({ subject: s.cal }).query(api.orgWaiting.list, { team_id: s.T });
  expect(cal.sessions.map((r: any) => r.title)).not.toContain("bea private waiting");
});

type Reads = { docs: Record<string, number>; ranges: number; filtered: number; gets: number };

function countingCtx(ctx: any): { ctx: any; reads: Reads } {
  const reads: Reads = { docs: {}, ranges: 0, filtered: 0, gets: 0 };
  const add = (table: string, n: number) => { reads.docs[table] = (reads.docs[table] ?? 0) + n; };
  const wrap = (q: any, table: string): any => new Proxy(q, {
    get(target, key) {
      const v = target[key];
      if (typeof v !== "function") return v;
      if (key === "take" || key === "collect" || key === "first" || key === "unique") {
        return async (...a: any[]) => {
          reads.ranges++;
          const out = await v.apply(target, a);
          add(table, Array.isArray(out) ? out.length : out ? 1 : 0);
          return out;
        };
      }
      return (...a: any[]) => {
        if (key === "filter") reads.filtered++;
        const out = v.apply(target, a);
        return out && typeof out === "object" && typeof out.then !== "function" ? wrap(out, table) : out;
      };
    },
  });
  const db = new Proxy(ctx.db, {
    get(target, key) {
      if (key === "query") return (table: string) => wrap(target.query(table), table);
      if (key === "get") {
        return async (...a: any[]) => {
          reads.gets++;
          const out = await target.get(...a);
          if (out) add(String(a.length > 1 ? a[0] : "byId"), 1);
          return out;
        };
      }
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { ctx: { ...ctx, db }, reads };
}

const total = (r: Reads) => Object.values(r.docs).reduce((a, b) => a + b, 0);

test("the candidate scan reads no more conversation rows than its budget, other teams' rows included", async () => {
  const t = convexTest(schema, allModules);
  const s = await seed(t);
  await t.run(async (ctx) => {
    const now = Date.now();
    for (let i = 0; i < 120; i++) {
      await ctx.db.insert("conversations", {
        user_id: s.bea, team_id: i % 2 ? s.O : s.T, is_private: false, agent_type: "claude_code", session_id: `flood-${i}`, title: `flood ${i}`,
        started_at: now - DAY, updated_at: now - 1000 * (i + 1), message_count: 0, status: i % 3 ? "active" : "completed",
        ...(i % 4 === 0 ? { is_subagent: false } : {}),
      } as any);
    }
  });
  const cap = 90;
  const scanned = await t.run(async (raw) => {
    const { ctx, reads } = countingCtx(raw);
    const truncated = new Set<any>();
    const memberIds = [s.viewer, s.bea, s.cal, s.bot];
    const out = await scanWorkspaceCandidates(ctx, s.viewer, memberIds, s.T, inboxEpoch(Date.now()), truncated, cap);
    return { reads, truncated: [...truncated], titles: out.rows.map((c: any) => c.title) };
  });
  expect(scanned.reads.docs.conversations ?? 0).toBeLessThanOrEqual(cap);
  expect(scanned.reads.filtered).toBe(0);
  expect(scanned.truncated).toContain("member_rows");
  expect(scanned.titles).toContain("viewer private waiting");
  expect(scanned.titles).toContain("bot hand waiting");
  expect(scanned.titles.some((x: string) => x.startsWith("flood"))).toBe(true);

  const full = await t.run(async (raw) => {
    const { ctx, reads } = countingCtx(raw);
    const truncated = new Set<any>();
    await scanWorkspaceCandidates(ctx, s.viewer, [s.viewer, s.bea, s.cal, s.bot], s.T, inboxEpoch(Date.now()), truncated);
    return { reads, truncated: [...truncated] };
  });
  expect(full.truncated).toEqual([]);
  expect(full.reads.docs.conversations).toBeLessThanOrEqual(WAITING_SCAN_CAP);
});

test("reads per call on a Codecast-sized workspace", async () => {
  const t = convexTest(schema, allModules);
  const shape = await t.run(async (ctx) => {
    const now = Date.now();
    const T = await ctx.db.insert("teams", { name: "Codecast", created_at: now, invite_code: "cc" });
    const people = [
      { name: "Lead", sessions: 260, pins: 6, owned: 40 },
      { name: "P2", sessions: 30, pins: 2, owned: 5 },
      { name: "P3", sessions: 20, pins: 0, owned: 2 },
      { name: "P4", sessions: 15, pins: 0, owned: 0 },
      { name: "P5", sessions: 0, pins: 0, owned: 0 },
      { name: "P6", sessions: 0, pins: 0, owned: 0 },
    ];
    const ids: any[] = [];
    for (const p of people) {
      const u = await ctx.db.insert("users", { name: p.name } as any);
      ids.push(u);
      await ctx.db.insert("team_memberships", { user_id: u, team_id: T, role: "member", joined_at: now });
    }
    const bots: any[] = [];
    for (let i = 0; i < 6; i++) {
      const b = await ctx.db.insert("users", { name: `Role ${i}`, is_bot: true } as any);
      bots.push(b);
      await ctx.db.insert("team_memberships", { user_id: b, team_id: T, role: "member", joined_at: now });
    }
    let waiting = 0;
    let n = 0;
    const lead = ids[0];
    const insert = async (user_id: any, i: number, extra: Record<string, unknown> = {}) => {
      n++;
      const settled = i % 9 === 0;
      if (settled) waiting++;
      const conv = await ctx.db.insert("conversations", {
        user_id, team_id: T, is_private: i % 5 === 0, agent_type: "claude_code", session_id: `cc-${n}`, title: `cc ${n}`,
        started_at: now - (i % 28) * DAY - 60_000, updated_at: now - (i % 28) * DAY - 2 * 60 * 60_000,
        message_count: 6, last_message_role: "assistant", status: i % 4 === 0 ? "completed" : "active",
        ...(settled ? {} : { thread_state_status: "done" }),
        ...extra,
      } as any);
      await ctx.db.insert("messages", { conversation_id: conv, message_uuid: `m-${n}`, role: "assistant", content: "ok", timestamp: now - DAY } as any);
      if (i % 3 === 0) {
        for (let k = 0; k < 2; k++) {
          await ctx.db.insert("conversations", {
            user_id, team_id: T, is_private: false, agent_type: "claude_code", session_id: `cc-${n}-sub-${k}`, title: "sub",
            parent_conversation_id: conv, is_subagent: true, started_at: now - DAY, updated_at: now - DAY, message_count: 3, status: "completed",
          } as any);
        }
      }
      return conv;
    };
    for (let p = 0; p < people.length; p++) {
      for (let i = 0; i < people[p].sessions; i++) {
        const conv = await insert(ids[p], i, i < people[p].pins ? { inbox_pinned_at: now - i } : {});
        if (p !== 0 && i < people[p].owned) {
          await ctx.db.insert("session_owners", { conversation_id: conv, user_id: lead, added_by: ids[p], added_at: now - i } as any);
        }
      }
    }
    for (let b = 0; b < bots.length; b++) for (let i = 0; i < 20; i++) await insert(bots[b], i);
    for (let i = 0; i < 40; i++) {
      await ctx.db.insert("managed_sessions", { session_id: `cc-${i + 1}`, user_id: lead, pid: i, started_at: now - DAY, last_heartbeat: now - 2_000, agent_status: "idle", agent_status_updated_at: now - 60 * 60_000 } as any);
    }
    return { T, lead, top: n, waiting };
  });
  const measured = await t.run(async (raw) => {
    const { ctx, reads } = countingCtx(raw);
    const res = await collectOrgWaiting(ctx, shape.lead, shape.T, inboxEpoch(Date.now()));
    return { reads, rows: res.rows.length, truncated: res.truncated };
  });
  console.log(`[orgWaiting reads] ${shape.top} top-level sessions, ${shape.waiting} settled without a verdict, ${measured.rows} waiting rows returned: ${total(measured.reads)} documents (${JSON.stringify(measured.reads.docs)}), ${measured.reads.ranges} index ranges, ${measured.reads.gets} gets, ${measured.reads.filtered} filtered ranges, truncated ${JSON.stringify(measured.truncated)}`);
  expect(measured.rows).toBeGreaterThan(0);
  expect(measured.truncated).toEqual([]);
  expect(measured.reads.docs.conversations).toBeLessThan(WAITING_SCAN_CAP);
  expect(total(measured.reads)).toBeLessThan(4000);
});
