// The CI pool's leases under convex-test: one host wins a sha, a dead holder's lease is taken over once its heartbeat
// is older than LEASE_TTL_MS, the old holder's heartbeat then says it lost the sha, and a finished sha is not run again
// unless asked. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { LEASE_TTL_MS } from "./ciLeases";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "ab".repeat(20);
const SHA2 = "cd".repeat(20);

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" } as any);
    const outsider = await ctx.db.insert("users", { name: "Oz", email: "oz@other.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Other", invite_code: "OTHER123", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: outsider, team_id: other, role: "member", joined_at: 1 } as any);
    // The GitHub App on acme's account routes acme/app to the team.
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team } as any);
    return { host, outsider, team };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, ...ids, as };
}

const key = { repository: REPO, sha: SHA, lane: "linux" as const };

describe("claiming a commit's CI", () => {
  test("of two hosts asking for one sha, the first wins and the second is told who holds it", async () => {
    const { as, host } = await setup();
    const a = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    const b = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" });
    expect(a).toMatchObject({ claimed: true, lease: { host: "codecast-ci-1", status: "running", attempts: 1 } });
    expect(b).toMatchObject({ claimed: false, reason: "held", lease: { host: "codecast-ci-1" } });
    // The holder asking again (a retried request) still holds it.
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toMatchObject({ claimed: true });
  });

  test("a holder that stops heartbeating loses the sha to the next host, and its own heartbeat then says so", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    expect(await as(host).mutation(api.ciLeases.heartbeat, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toEqual({ held: true, holder: "codecast-ci-1" });
    // codecast-ci-1 dies: its last heartbeat ages past the TTL.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("ci_leases").collect())[0]!;
      await ctx.db.patch(row._id, { heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 });
    });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(pending.leases).toMatchObject([{ sha: SHA, expired: true, host: "codecast-ci-1" }]);
    const b = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" });
    expect(b).toMatchObject({ claimed: true, took_over: "codecast-ci-1", lease: { host: "codecast-ci-2", attempts: 2, taken_from: { host: "codecast-ci-1", run_id: "run-a" } } });
    expect(await as(host).mutation(api.ciLeases.heartbeat, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toEqual({ held: false, holder: "codecast-ci-2" });
    expect(await as(host).mutation(api.ciLeases.finish, { ...key, host: "codecast-ci-1", run_id: "run-a", conclusion: "success" })).toMatchObject({ finished: false });
  });

  test("a finished sha is not claimed again unless asked; a released one goes back on the queue", async () => {
    const { as, host } = await setup();
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    expect(await as(host).mutation(api.ciLeases.finish, { ...key, host: "codecast-ci-1", run_id: "run-a", conclusion: "failure" })).toMatchObject({ finished: true });
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" })).toMatchObject({ claimed: false, reason: "done", lease: { conclusion: "failure" } });
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b", again: true })).toMatchObject({ claimed: true, lease: { attempts: 2, conclusion: null } });
    expect(await as(host).mutation(api.ciLeases.release, { ...key, host: "codecast-ci-2", run_id: "run-b" })).toEqual({ released: true });
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toMatchObject([{ sha: SHA, status: "queued", host: null }]);
  });

  test("enqueue is idempotent and pending lists the queue oldest first, per lane", async () => {
    const { as, host } = await setup();
    expect(await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }, { sha: SHA2, before: SHA }] })).toEqual({ added: 2 });
    expect(await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }] })).toEqual({ added: 0 });
    const p = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(p.leases.map((l) => [l.sha, l.before])).toEqual([[SHA, null], [SHA2, SHA]]);
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "darwin" })).leases).toEqual([]);
  });

  test("only the repository's team claims its shas", async () => {
    const { as, outsider } = await setup();
    await expect(as(outsider).mutation(api.ciLeases.claim, { ...key, host: "evil", run_id: "x" })).rejects.toThrow("belongs to a team you are not a member of");
  });
});
