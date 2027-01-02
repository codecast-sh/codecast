// Who may speak for a repository's CI (lib/ciRunner.ts, ciRunners.ts): a machine of a team admin, and once the list is
// on, only the repository's CI machines, as the server bound their tokens. A plain member still lands: Land asks for a
// run, reads the gate and reads the verdict. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/tokenFormat";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { reservedForCiOf } from "./lib/ciRunner";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "ab".repeat(20);

async function world() {
  const t = convexTest(schema, allModules);
  const tokens = { laptop: "tok_laptop", pool: "tok_pool", line: "tok_line", loose: "tok_loose", member: "tok_member" };
  const ids = await t.run(async (ctx: any) => {
    const admin = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev" });
    const member = await ctx.db.insert("users", { name: "Bo", email: "bo@acme.dev" });
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: admin, team_id: team, role: "admin", joined_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: member, team_id: team, role: "member", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team });
    const token = async (user_id: any, secret: string, device_id?: string) =>
      ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(secret), name: secret, created_at: 1, last_used_at: 1, ...(device_id ? { device_id } : {}) });
    await token(admin, tokens.laptop, "laptop");
    await token(admin, tokens.pool, "pool-1");
    await token(admin, tokens.line, "line-1");
    await token(admin, tokens.loose);
    await token(member, tokens.member, "bo-mac");
    const device = (user_id: any, device_id: string, reserved_for?: string) =>
      ctx.db.insert("devices", { user_id, device_id, label: device_id, platform: "linux", last_seen: Date.now(), created_at: 1, ...(reserved_for ? { reserved_for } : {}) });
    await device(admin, "laptop");
    await device(admin, "pool-1", "ci: acme/app pool");
    await device(admin, "line-1", "Acme line");
    // A member's own machine under the same label is still a member's.
    await device(member, "bo-mac", "ci: acme/app pool");
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["linux"], name: "acme-ci", last_host: "ci-1", registered_at: 1, updated_at: 1, landing_gate: { on: true, at: 1, by: "Ana" } });
    return { admin, member, team };
  });
  const as = {
    laptop: presentToken(tokens.laptop, "laptop"), pool: presentToken(tokens.pool, "pool-1"), line: presentToken(tokens.line, "line-1"),
    loose: tokens.loose, looseSayingPool: presentToken(tokens.loose, "pool-1"), member: presentToken(tokens.member, "bo-mac"),
  };
  const pass = (api_token: string, over: Record<string, unknown> = {}) => t.mutation(api.ciVerdicts.record, {
    api_token, repository: REPO, sha: SHA, name: "acme-ci", run_kind: "main", host: "ci-1", run_id: "r1", started_at: Date.now(), status: "completed", conclusion: "success", jobs: [], ...over,
  } as any);
  const rows = (table: string) => t.run(async (ctx: any) => ctx.db.query(table).collect()) as Promise<any[]>;
  return { t, ...ids, as, pass, rows };
}

describe("a plain member", () => {
  test("cannot record a verdict, nor write any lease", async () => {
    const { t, as, pass, rows } = await world();
    const key = { api_token: as.member, repository: REPO, sha: SHA, lane: "linux" as const, host: "ci-1", run_id: "r1" };
    await expect(pass(as.member)).rejects.toThrow("admin of acme/app's team");
    await expect(pass(as.member, { run_kind: "landing", same_config: true })).rejects.toThrow("admin of acme/app's team");
    await expect(t.mutation(api.ciLeases.registerPool, { api_token: as.member, repository: REPO, branch: "elsewhere", lanes: ["linux"], host: "x", name: "other" })).rejects.toThrow("admin of acme/app's team");
    await expect(t.mutation(api.ciLeases.enqueue, { api_token: as.member, repository: REPO, lane: "linux", commits: [{ sha: SHA }] })).rejects.toThrow("admin of acme/app's team");
    await t.mutation(api.ciLeases.request, { api_token: as.member, repository: REPO, sha: SHA, landing: "bo/fix" });
    await expect(t.mutation(api.ciLeases.claim, { ...key, event: "pull_request" })).rejects.toThrow("admin of acme/app's team");
    for (const verb of ["heartbeat", "release"] as const) await expect(t.mutation(api.ciLeases[verb], { ...key, event: "pull_request" })).rejects.toThrow("admin of acme/app's team");
    await expect(t.mutation(api.ciLeases.finish, { ...key, event: "pull_request", conclusion: "success" })).rejects.toThrow("admin of acme/app's team");
    expect(await rows("commit_ci")).toEqual([]);
    expect((await rows("ci_leases")).map((l) => l.status)).toEqual(["queued"]);
    expect((await rows("ci_pools"))[0]).toMatchObject({ branch: "main", name: "acme-ci" });
  });

  test("cannot switch the landing gate or the machine list, and still lands: asks for a run, reads the gate and the verdict", async () => {
    const { t, as, pass } = await world();
    const b = { api_token: as.member, repository: REPO };
    await expect(t.mutation(api.ciLeases.gate, { ...b, on: false })).rejects.toThrow("Only an admin");
    await expect(t.mutation(api.ciRunners.set, { ...b, on: false })).rejects.toThrow("Only an admin");
    expect(await t.mutation(api.ciLeases.gate, b)).toMatchObject({ on: true, name: "acme-ci" });
    expect(await t.mutation(api.ciLeases.request, { ...b, sha: SHA, landing: "bo/fix" })).toMatchObject({ requested: true });
    const run = { api_token: as.pool, repository: REPO, sha: SHA, lane: "linux" as const, event: "pull_request" as const, host: "ci-1", run_id: "r1" };
    expect(await t.mutation(api.ciLeases.claim, run)).toMatchObject({ claimed: true });
    await pass(as.pool, { run_kind: "landing" });
    await t.mutation(api.ciLeases.finish, { ...run, conclusion: "success" });
    expect(await t.query(api.ciVerdicts.show, { ...b, sha: SHA })).toMatchObject({ requests: [{ status: "completed", conclusion: "success" }], runs: [{ run_kind: "landing", conclusion: "success" }] });
  });
});

describe("an admin's machines", () => {
  test("with the list off every one of them records, a token bound to no machine too, and the row keeps which", async () => {
    const { as, pass, rows, admin } = await world();
    for (const who of [as.pool, as.line, as.laptop, as.loose]) expect(await pass(who)).toMatchObject({ written: true });
    expect((await rows("commit_ci"))[0].recorded_by).toEqual({ user_id: admin });
    await pass(as.line);
    expect((await rows("commit_ci"))[0].recorded_by).toEqual({ user_id: admin, device_id: "line-1" });
  });

  test("with the list on only the reserved and the added machines do, whatever machine a request names", async () => {
    const { t, as, pass } = await world();
    expect(await t.mutation(api.ciRunners.set, { api_token: as.laptop, repository: REPO, on: true, add: ["line-1"] })).toMatchObject({ on: true, runners: 1 });
    for (const who of [as.pool, as.line]) expect(await pass(who)).toMatchObject({ written: true });
    await expect(pass(as.laptop)).rejects.toThrow("laptop is not one");
    for (const who of [as.loose, as.looseSayingPool]) await expect(pass(who)).rejects.toThrow("not bound to a machine");
    await expect(pass(as.member)).rejects.toThrow("admin of acme/app's team");
    await t.mutation(api.ciRunners.set, { api_token: as.laptop, repository: REPO, on: false });
    expect(await pass(as.laptop)).toMatchObject({ written: true });
  });

  test("the list does not turn on over a machine that lately ran the CI and would be refused", async () => {
    const { t, as, pass, rows } = await world();
    await pass(as.line, { host: "line-host" });
    const on = { api_token: as.laptop, repository: REPO, on: true };
    await expect(t.mutation(api.ciRunners.set, on)).rejects.toThrow("line-host (acme/app takes CI verdicts only from its CI machines, and line-1 is not one");
    expect((await rows("ci_pools"))[0].runners).toBeUndefined();
    expect((await t.query(api.ciRunners.list, { api_token: as.member, repository: REPO })).spoke).toMatchObject([{ host: "line-host", device_id: "line-1", counts: false }]);
    await expect(t.mutation(api.ciRunners.set, { ...on, add: ["bo-mac"] })).rejects.toThrow("not a machine of yours");
    expect(await t.mutation(api.ciRunners.set, { ...on, add: ["line-1"] })).toMatchObject({ on: true });
    await expect(t.mutation(api.ciRunners.set, { api_token: as.laptop, repository: REPO, remove: ["line-1"] })).rejects.toThrow("line-host");
  });
});

test("a reservation names one repository's CI", () => {
  expect(reservedForCiOf("ci: acme/app pool (pl-1)", "acme/app")).toBe(true);
  expect(reservedForCiOf("CI: Acme/App", "acme/app")).toBe(true);
  for (const r of ["ci: acme/application pool", "ci: other/app", "ci:", "Acme CI (acme/app)", null]) expect(reservedForCiOf(r, "acme/app")).toBe(false);
});
