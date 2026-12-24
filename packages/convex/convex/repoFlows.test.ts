// A checkout's own flows as a person's machines report them (repoFlows.ts): one row per checkout, read for a session's
// own checkout first and its repository's newest report second, only by the reporter; an unchanged report keeps its
// row alive, an empty one removes it, and a checkout silent for two weeks goes when its repository reports again.
import { describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
setDefaultTimeout(120_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./repoFlows.ts": () => import("./repoFlows"),
};

const REPO = "union-ai/union-mobile";
const flow = (label: string) => ({
  slug: "change", name: "change", kind: "line" as const, label, description: null, takes: ["task", "branch"],
  nodes: [{ id: "start", label: "start", type: "start" }, { id: "pr", label: "PR", type: "command", timeout: 600 }],
  edges: [{ from: "start", to: "pr" }],
});

async function seed() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" } as any);
    const bo = await ctx.db.insert("users", { name: "Bo", email: "bo@example.com" } as any);
    for (const [u, tok] of [[ana, "tok-ana"], [bo, "tok-bo"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(tok), name: "cli", created_at: now, last_used_at: now } as any);
    }
    return { ana, bo };
  });
  const report = (root: string, hash: string, flows: any[], token = "tok-ana") =>
    t.mutation(api.repoFlows.report, { api_token: token, root, repository: REPO, hash, flows });
  const read = (u: string, root: string | null, repository: string | null = REPO) =>
    t.withIdentity({ subject: `${u}|test` }).query(api.repoFlows.forCheckout, { root, repository });
  const labels = (rows: any[]) => rows.map((r) => r.flows[0]?.label);
  return { t, ...ids, report, read, labels };
}

describe("a checkout's own flows", () => {
  test("each checkout keeps its own report, and a session reads its own checkout's", async () => {
    const s = await seed();
    await s.report("/repo", "h1", [flow("Main")]);
    await s.report("/repo-wt", "h2", [flow("Old branch")]);
    expect(s.labels(await s.read(s.ana, "/repo"))).toEqual(["Main"]);
    expect(s.labels(await s.read(s.ana, "/repo-wt"))).toEqual(["Old branch"]);
    // A node keeps fields the parser added that this table does not name.
    expect((await s.read(s.ana, "/repo"))[0].flows[0].nodes[1].timeout).toBe(600);
    expect(await s.read(s.bo, "/repo")).toEqual([]);
  });

  test("a shipped flow reported with its start decided there keeps its mark and the facts that cut it", async () => {
    const s = await seed();
    await s.report("/sit", "h1", [{ ...flow("Ship"), decided_from: "change", facts: { ship_mode: "direct" } }]);
    expect((await s.read(s.ana, "/sit"))[0].flows[0]).toMatchObject({ decided_from: "change", facts: { ship_mode: "direct" } });
  });

  test("a checkout that never reported reads its repository's newest report", async () => {
    const s = await seed();
    await s.report("/repo", "h1", [flow("Main")]);
    setSystemTime(new Date(Date.now() + 60_000));
    await s.report("/repo-wt", "h2", [flow("Newer")]);
    setSystemTime();
    expect(s.labels(await s.read(s.ana, "/never-reported"))).toEqual(["Newer"]);
    expect(await s.read(s.ana, "/never-reported", "other/repo")).toEqual([]);
  });

  test("an unchanged report keeps the row alive", async () => {
    const s = await seed();
    await s.report("/repo", "h1", [flow("Main")]);
    const at = (await s.read(s.ana, "/repo"))[0].updated_at;
    setSystemTime(new Date(Date.now() + 60_000));
    expect(await s.report("/repo", "h1", [flow("Main")])).toEqual({ ok: true, unchanged: true });
    setSystemTime();
    expect((await s.read(s.ana, "/repo"))[0].updated_at).toBeGreaterThan(at);
  });

  test("a checkout with no flows reads none, not another worktree's", async () => {
    const s = await seed();
    await s.report("/repo", "h1", [flow("Main")]);
    await s.report("/repo-wt", "h0", []);
    const rows = await s.read(s.ana, "/repo-wt");
    expect(rows.map((r: any) => [r.root, r.flows.length])).toEqual([["/repo-wt", 0]]);
    // Flows removed from a checkout that had them leave it with none.
    await s.report("/repo", "h2", []);
    expect((await s.read(s.ana, "/repo"))[0].flows).toEqual([]);
  });

  test("a checkout silent for two weeks goes when its repository reports again", async () => {
    const s = await seed();
    await s.report("/gone-wt", "h1", [flow("Gone")]);
    setSystemTime(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000));
    await s.report("/repo", "h2", [flow("Main")]);
    expect(s.labels(await s.read(s.ana, "/gone-wt"))).toEqual(["Main"]);
    setSystemTime();
  });

  test("a bad token writes nothing", async () => {
    const s = await seed();
    expect(await s.report("/repo", "h1", [flow("Main")], "nope")).toEqual({ error: "Unauthorized" });
    expect(await s.read(s.ana, "/repo")).toEqual([]);
  });
});

describe("what a repository's default branch holds", () => {
  /** Ana and Bo in one team; Ana's rule files the repository there, shared unless `shared` is false. */
  async function team({ shared = true } = {}) {
    const s = await seed();
    const team = await s.t.run(async (ctx) => {
      const id = await ctx.db.insert("teams", { name: "Union", invite_code: "x", created_at: Date.now() } as any);
      for (const u of [s.ana, s.bo]) await ctx.db.insert("team_memberships", { user_id: u, team_id: id, role: "member", joined_at: Date.now() } as any);
      for (const u of [s.ana, s.bo]) await ctx.db.insert("directory_team_mappings", { user_id: u, path_prefix: "/um", repository: REPO, team_id: id, auto_share: shared, created_at: Date.now() } as any);
      return id;
    });
    const now = Date.now();
    const main = (label: string, ago: number, over: Record<string, unknown> = {}) =>
      s.t.mutation(api.repoFlows.reportDefaultBranch, { api_token: "tok-ana", root: "/um", repository: REPO, hash: label, flows: label ? [flow(label)] : [], committed_at: now - ago, position: 1, ...over });
    const space = (u: string, team_id?: string) => s.t.withIdentity({ subject: `${u}|test` }).query(api.repoFlows.forWorkspace, team_id ? { team_id } : {});
    const share = (u: string, on: boolean) => s.t.run(async (ctx) => {
      for (const m of await ctx.db.query("directory_team_mappings").collect()) if (m.user_id === u) await ctx.db.patch(m._id, { auto_share: on } as any);
    });
    return { ...s, team, main, space, share };
  }

  test("the newest commit stands, whoever reports it and in whatever order", async () => {
    const s = await team();
    await s.main("Old", 9_000);
    await s.main("Drive", 1_000, { api_token: "tok-bo", root: "/um-bo" });
    // A clone that has not fetched since never puts the old flow back.
    expect(await s.main("Old", 9_000)).toEqual({ ok: true, older: true });
    const rows = await s.space(s.ana, s.team);
    expect(rows.map((r: any) => [r.repository, r.space, r.flows[0].label])).toEqual([[REPO, `team:${s.team}`, "Drive"]]);
  });

  test("an older report takes a silent row's place before the repository would leave the page", async () => {
    const s = await team();
    await s.main("Drive", 1_000, { api_token: "tok-bo", root: "/um-bo" });
    const silent = (days: number) => s.t.run(async (ctx) => { for (const r of await ctx.db.query("repository_flows").collect()) await ctx.db.patch(r._id, { updated_at: Date.now() - days * 24 * 60 * 60 * 1000 }); });
    await silent(11);
    expect(await s.main("Old", 9_000)).toEqual({ ok: true, older: true });
    await silent(13);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Drive"]);
    expect(await s.main("Old", 9_000)).toEqual({ ok: true });
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Old"]);
  });

  test("a stale checkout's own report never shows for the workspace, and its own session still reads it", async () => {
    const s = await team();
    await s.main("Drive", 1_000);
    await s.report("/um-old", "h1", [flow("Stock")]);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Drive"]);
    expect(s.labels(await s.read(s.ana, "/um-old"))).toEqual(["Stock"]);
    expect(s.labels(await s.read(s.ana, "/um-unreported"))).toEqual(["Drive"]);
  });

  test("a teammate reads a shared repository's; nobody outside the team does", async () => {
    const s = await team();
    await s.main("Drive", 1_000);
    expect(s.labels(await s.space(s.bo, s.team))).toEqual(["Drive"]);
    const cy = await s.t.run((ctx) => ctx.db.insert("users", { name: "Cy", email: "cy@example.com" } as any));
    expect(await s.space(cy, s.team)).toEqual([]);
    // It is the team's, not in the reporter's personal workspace too.
    expect(await s.space(s.ana)).toEqual([]);
  });

  test("a repository its rule keeps private shows in the team's workspace to its owner alone", async () => {
    const s = await team({ shared: false });
    await s.main("Mine", 1_000);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Mine"]);
    expect(await s.space(s.bo, s.team)).toEqual([]);
  });

  test("a repository whose default branch has no flows shows none, whatever a branch holds", async () => {
    const s = await team();
    await s.report("/um-branch", "h1", [flow("Trying")]);
    await s.main("", 1_000);
    expect((await s.space(s.ana, s.team)).map((r: any) => r.flows)).toEqual([[]]);
  });

  test("until a machine reports the default branch, the newest checkout with flows stands in, marked so", async () => {
    const s = await team();
    await s.report("/um", "h1", [flow("Drive"), { ...flow("Ship"), slug: "personal", decided_from: "personal" }]);
    setSystemTime(new Date(Date.now() + 60_000));
    await s.report("/um-empty", "h2", []);
    setSystemTime();
    expect((await s.space(s.ana, s.team)).map((r: any) => [r.stand_in, r.flows.map((f: any) => f.label)])).toEqual([[true, ["Drive", "Ship"]]]);
    expect(await s.space(s.ana)).toEqual([]);
  });

  test("each repository of a workspace has its row; one filed nowhere is personal", async () => {
    const s = await team();
    await s.main("Drive", 1_000);
    await s.main("Mine", 1_000, { root: "/mine", repository: "ana/notes" });
    await s.report("/other", "h3", [flow("Side")]);
    expect((await s.space(s.ana)).map((r: any) => [r.repository, r.flows[0].label])).toEqual([["ana/notes", "Mine"]]);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Drive"]);
  });

  test("a session's repository and its workspace answer one row with one content, cuts included", async () => {
    const s = await team();
    await s.main("Drive", 1_000, { flows: [flow("Drive"), { ...flow("Ship"), slug: "personal", decided_from: "personal" }] });
    expect(await s.read(s.ana, "/um-unreported")).toEqual(await s.space(s.ana, s.team));
  });

  test("a second clone its person keeps private leaves the team its row, and both stand for their readers", async () => {
    const s = await team();
    await s.t.run((ctx) => ctx.db.insert("directory_team_mappings", { user_id: s.ana, path_prefix: "/um-private", team_id: s.team, auto_share: false, created_at: Date.now() } as any));
    await s.main("Drive", 5_000);
    await s.main("Private", 1_000, { root: "/um-private" });
    expect(s.labels(await s.space(s.bo, s.team))).toEqual(["Drive"]);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Private"]);
  });

  test("of two commits made in one second, the one further along the branch stands", async () => {
    const s = await team();
    await s.main("Drive", 1_000, { position: 8 });
    expect(await s.main("Old", 1_000, { position: 7 })).toEqual({ ok: true, older: true });
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Drive"]);
  });

  test("a repository its person stops sharing leaves the team at once, and keeps no place against one who shares it", async () => {
    const s = await team();
    await s.main("Drive", 1_000);
    await s.share(s.ana, false);
    // Before Ana's machine reports again, and after.
    expect(await s.space(s.bo, s.team)).toEqual([]);
    expect(await s.read(s.bo, "/um-bo")).toEqual([]);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Drive"]);
    // Bo shares it: an older commit of his stands, since Ana's is no longer the team's.
    await s.main("Bo's", 5_000, { api_token: "tok-bo", root: "/um-bo" });
    expect(s.labels(await s.space(s.bo, s.team))).toEqual(["Bo's"]);
    await s.main("Private", 500);
    expect(s.labels(await s.space(s.bo, s.team))).toEqual(["Bo's"]);
    expect(s.labels(await s.space(s.ana, s.team))).toEqual(["Private"]);
  });

  test("a person with many repositories and only cuts reported stays inside what one query may read", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true } as any);
    const ana = await t.run((ctx) => ctx.db.insert("users", { name: "Ana" } as any));
    const cut = { ...flow("Ship"), decided_from: "change", description: "x".repeat(48 * 1024) };
    for (let i = 0; i < 12; i++) await t.run(async (ctx) => {
      const repository = `acme/r${String(i).padStart(2, "0")}`;
      await ctx.db.insert("repository_flows", { user_id: ana, workspace: `user:${ana}`, root: `/r${i}`, repository, hash: "h", flows: [], committed_at: 1, position: 1, updated_at: Date.now() } as any);
      for (let j = 0; j < 30; j++) await ctx.db.insert("checkout_flows", { user_id: ana, root: `/r${i}/${j}`, repository: `${repository}-${j}`, hash: "h", flows: [cut], updated_at: Date.now() } as any);
    });
    expect(await t.withIdentity({ subject: `${ana}|test` }).query(api.repoFlows.forWorkspace, {})).toHaveLength(12);
  });
});
