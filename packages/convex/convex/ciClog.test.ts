// Changes late for want of test machines post one card asking a person to scale up (ciClog.ts), under convex-test.
// Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { CLEAR_MS, MACHINE_LATE_MS, QUEUE_LATE_MS, QUIET_MS, REPORT_STALE_MS, RETURN_MS } from "./ciClog";

setDefaultTimeout(120_000);
const REPO = "acme/shop";
const T0 = Date.parse("2027-01-02T03:00:00Z");
const MIN = 60_000;
afterEach(() => { setSystemTime(); });

async function world(o: { infra?: boolean } = {}) {
  setSystemTime(new Date(T0));
  const t = convexTest(schema, allModules);
  const { user, team } = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Ana" });
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true }, invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team });
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["linux"], last_host: "line-1", registered_at: 1, updated_at: 1 });
    if (o.infra !== false) {
      const role = await ctx.db.insert("org_roles", { name: "Infra", handle: "infra", host_user_id: user, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: 1, updated_at: 1 });
      const conv = await ctx.db.insert("conversations", { user_id: user, team_id: team, session_id: "sess-infra", agent_type: "claude_code", status: "active", message_count: 1, started_at: 1, updated_at: 1 });
      const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, bot_user_id: user, host_user_id: user, conversation_id: conv, name: "infra", status: "active", org_role_id: role, created_at: 1 });
      await ctx.db.patch(role, { anchor_id: anchor });
    }
    return { user, team };
  });
  let n = 0;
  const lease = (over: Record<string, unknown>) => t.run(async (ctx: any) => ctx.db.insert("ci_leases", {
    workspace: `team:${team}`, team_id: team, repository: REPO, sha: String(++n).padStart(40, "a"), lane: "linux", event: "pull_request", landing: `land/${n}`, status: "queued", attempts: 0, queued_at: T0, updated_at: T0, ...over,
  }));
  /** A run that holds the machines, alive at every time the test reads. */
  const busy = () => lease({ status: "running", host: "line-1", run_id: "r1", attempts: 1, claimed_at: T0, heartbeat_at: T0 + 30 * 24 * 60 * MIN });
  const check = async (ms: number) => { setSystemTime(new Date(T0 + ms)); return (await t.mutation(internal.ciClog.check, {}))[0]; };
  const cards = (): Promise<any[]> => t.run(async (ctx: any) => ctx.db.query("session_decisions").collect());
  const report = (ms: number, body: { waiting: number; oldest_at?: number; machines?: number; busy?: number }) => { setSystemTime(new Date(T0 + ms)); return t.withIdentity({ subject: `${user}|s` }).mutation(api.ciClog.reportQueue, { repository: REPO, machines: 4, busy: 4, ...body }); };
  const clearQueue = () => t.run(async (ctx: any) => { for (const l of await ctx.db.query("ci_leases").collect()) if (l.status === "queued") await ctx.db.patch(l._id, { status: "done" }); });
  return { t, user, lease, busy, check, cards, report, clearQueue };
}

describe("changes late for want of test machines", () => {
  test("ask the infrastructure role's person once, as soon as a landing waited too long, and not before", async () => {
    const w = await world();
    await w.busy();
    await w.lease({});
    expect(await w.check(MACHINE_LATE_MS - 1)).toBeNull();
    expect(await w.cards()).toHaveLength(0);
    expect(await w.check(MACHINE_LATE_MS)).toBe("asked");
    expect(await w.check(MACHINE_LATE_MS + MIN)).toBeNull();
    const [card, ...more] = await w.cards();
    expect(more).toHaveLength(0);
    expect(card).toMatchObject({ status: "pending", category: "limit", question: "Changes to shop are backed up: add test machines?", asked_user_ids: [w.user] });
    expect(card.context_md).toContain("1 test run waiting for a free machine, the longest for 15 minutes");
  });

  test("count an approved change the runner reports, whatever its batch waits, and name the machines", async () => {
    const w = await world();
    await w.busy();
    await w.lease({ queued_at: T0 + QUEUE_LATE_MS - 2 * MIN, updated_at: T0 + QUEUE_LATE_MS - 2 * MIN });
    await w.report(QUEUE_LATE_MS - MIN, { waiting: 12, oldest_at: T0 });
    expect(await w.check(QUEUE_LATE_MS - MIN)).toBeNull();
    expect(await w.check(QUEUE_LATE_MS)).toBe("asked");
    const [card] = await w.cards();
    expect(card.context_md).toContain("12 approved changes not live yet, the oldest approved 25 minutes ago");
    expect(card.context_md).toContain("all 4 test machines are busy");
  });

  test("a reported queue is judged by its report alone: requests its runner never serves are no shortage", async () => {
    const w = await world();
    await w.busy();
    await w.lease({ queued_at: T0 - 5 * 24 * 60 * MIN, updated_at: T0 - 5 * 24 * 60 * MIN });
    await w.report(MIN, { waiting: 3, oldest_at: T0 });
    expect(await w.check(MIN)).toBeNull();
    expect(await w.cards()).toHaveLength(0);
    // Asked before the first report: seen clear from then on, so it closes itself.
    const early = await world();
    await early.busy();
    await early.lease({ queued_at: T0 - 5 * 24 * 60 * MIN, updated_at: T0 - 5 * 24 * 60 * MIN });
    expect(await early.check(0)).toBe("asked");
    await early.report(MIN, { waiting: 0 });
    expect(await early.check(MIN)).toBeNull();
    await early.report(MIN + CLEAR_MS, { waiting: 0 });
    expect(await early.check(MIN + CLEAR_MS)).toBe("cleared");
  });

  test("with a machine to spare ask nobody", async () => {
    const spare = await world();
    await spare.busy();
    await spare.lease({});
    await spare.report(QUEUE_LATE_MS, { waiting: 12, oldest_at: T0, busy: 1 });
    expect(await spare.check(QUEUE_LATE_MS)).toBeNull();
    expect(await spare.cards()).toHaveLength(0);
  });

  test("a runner that stops reporting neither asks nor clears: the card stands through the gap", async () => {
    const w = await world();
    await w.busy();
    await w.lease({});
    await w.report(QUEUE_LATE_MS, { waiting: 12, oldest_at: T0 });
    expect(await w.check(QUEUE_LATE_MS)).toBe("asked");
    await w.clearQueue();
    for (let m = REPORT_STALE_MS; m <= REPORT_STALE_MS + 2 * CLEAR_MS; m += MIN) expect(await w.check(QUEUE_LATE_MS + m)).toBeNull();
    const back = QUEUE_LATE_MS + REPORT_STALE_MS + 2 * CLEAR_MS + MIN;
    await w.report(back, { waiting: 12, oldest_at: T0 });
    expect(await w.check(back)).toBeNull();
    expect((await w.cards()).map((c) => c.status)).toEqual(["pending"]);
    const silent = await world();
    await silent.busy();
    await silent.lease({});
    await silent.report(0, { waiting: 12, oldest_at: T0 - QUEUE_LATE_MS });
    expect(await silent.check(MACHINE_LATE_MS)).toBeNull();
  });

  test("the report goes to the pool of the team's own workspace, not one merely routed to the team", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      const mine = await ctx.db.query("ci_pools").first();
      const { _id, _creationTime, ...row } = mine;
      await ctx.db.delete(_id);
      await ctx.db.insert("ci_pools", { ...row, workspace: "team:another" });
      await ctx.db.insert("ci_pools", row);
    });
    await w.report(0, { waiting: 1, oldest_at: T0 });
    const pools: any[] = await w.t.run(async (ctx: any) => ctx.db.query("ci_pools").collect());
    expect(pools.map((p) => !!p.queue)).toEqual([false, true]);
  });

  test("with no run in progress ask nobody: more machines would not help", async () => {
    const w = await world();
    await w.lease({});
    expect(await w.check(MACHINE_LATE_MS * 4)).toBeNull();
    expect(await w.cards()).toHaveLength(0);
  });

  test("withdraw the card once the queue was seen clear on end, and ask again an hour later if it is late again", async () => {
    const w = await world();
    await w.busy();
    await w.lease({});
    await w.check(MACHINE_LATE_MS);
    await w.clearQueue();
    const clear = MACHINE_LATE_MS + MIN;
    expect(await w.check(clear)).toBeNull();
    expect(await w.check(clear + CLEAR_MS - 1)).toBeNull();
    expect(await w.check(clear + CLEAR_MS)).toBe("cleared");
    expect((await w.cards())[0].status).toBe("withdrawn");
    await w.lease({});
    expect(await w.check(clear + CLEAR_MS + RETURN_MS - 1)).toBeNull();
    expect(await w.check(clear + CLEAR_MS + RETURN_MS)).toBe("asked");
    expect(await w.cards()).toHaveLength(2);
  });

  test("after a person's answer, wait the quiet time", async () => {
    const w = await world();
    await w.busy();
    await w.lease({});
    await w.check(MACHINE_LATE_MS);
    await w.t.run(async (ctx: any) => { const c = await ctx.db.query("session_decisions").first(); await ctx.db.patch(c._id, { status: "answered", resolved_at: T0 + MACHINE_LATE_MS }); });
    expect(await w.check(MACHINE_LATE_MS + QUIET_MS - 1)).toBeNull();
    expect(await w.check(MACHINE_LATE_MS + QUIET_MS)).toBe("asked");
  });

  test("a team with no infrastructure session gets no card and no failure", async () => {
    const w = await world({ infra: false });
    await w.busy();
    await w.lease({});
    expect(await w.check(MACHINE_LATE_MS)).toBeNull();
    expect(await w.cards()).toHaveLength(0);
  });
});
