// A team retires flows it does not use (ct-112198, `cast flow retire`): a library flow of its own or a built-in
// template, by slug. The pool read carries the list to members, who stop listing them; nothing is deleted, so a run
// already on a retired library flow keeps reading the versions it started on. Only an admin retires, the team's
// default flow cannot be retired, and `cast flow restore <flow>` brings one back. Through the real mutations.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

const api = anyApi as any;
setDefaultTimeout(120_000);


const NODES = [
  { id: "start", label: "Start", shape: "Mdiamond", type: "start" },
  { id: "review", label: "Review", shape: "box", type: "agent", prompt: "Read the diff." },
  { id: "exit", label: "Done", shape: "Msquare", type: "exit" },
];
const EDGES = [{ from: "start", to: "review" }, { from: "review", to: "exit" }];
const SRC = `digraph agentwatch {\n  graph [kind="line", label="Agentwatch"]\n  start [shape=Mdiamond]\n  review [prompt="Read the diff."]\n  exit [shape=Msquare]\n  start -> review -> exit\n}`;

async function seed() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Union", created_at: now, invite_code: "x", default_flow: "change" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", active_team_id: team } as any);
    const bo = await ctx.db.insert("users", { name: "Bo", active_team_id: team } as any);
    const cy = await ctx.db.insert("users", { name: "Cy" } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: now } as any);
    await ctx.db.insert("team_memberships", { user_id: bo, team_id: team, role: "member", joined_at: now } as any);
    for (const [u, tok] of [[ana, "tok-ana"], [bo, "tok-bo"], [cy, "tok-cy"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(tok), name: "cli", created_at: now, last_used_at: now } as any);
    }
    return { team, ana, bo, cy };
  });
  const retire = (slugs: string[], retired = true, token = "tok-ana") => t.mutation(api.workflows.setRetiredForCli, { api_token: token, team_id: ids.team, slugs, retired });
  const pool = (token: string) => t.query(api.workflows.poolForCli, { api_token: token, team_id: ids.team });
  return { t, ...ids, retire, pool };
}

describe("retiring a team's flows", () => {
  test("an admin retires a library flow and a built-in; members read the list, outsiders and the personal pool read none", async () => {
    const s = await seed();
    const r = await s.retire(["agentwatch", "prototype.cast"]);
    expect(r).toEqual({ team: "Union", changed: ["agentwatch", "prototype"], unchanged: [], retired_flows: ["agentwatch", "prototype"] });
    expect((await s.pool("tok-bo")).retired_flows).toEqual(["agentwatch", "prototype"]);
    expect((await s.pool("tok-cy")).retired_flows).toEqual([]);
    expect((await s.t.query(api.workflows.poolForCli, { api_token: "tok-bo" })).retired_flows).toEqual([]);
    // Retiring again changes nothing and says so.
    expect((await s.retire(["agentwatch"])).unchanged).toEqual(["agentwatch"]);
  });

  test("restore brings one back; restoring a flow that is not retired changes nothing", async () => {
    const s = await seed();
    await s.retire(["agentwatch", "climb"]);
    expect(await s.retire(["climb"], false)).toMatchObject({ changed: ["climb"], retired_flows: ["agentwatch"] });
    expect((await s.pool("tok-bo")).retired_flows).toEqual(["agentwatch"]);
    expect(await s.retire(["climb"], false)).toMatchObject({ changed: [], unchanged: ["climb"] });
  });

  test("only an admin retires, and never the team's default flow", async () => {
    const s = await seed();
    expect((await s.retire(["agentwatch"], true, "tok-bo")).error).toMatch(/team admin/);
    expect((await s.retire(["agentwatch"], true, "tok-cy")).error).toMatch(/not in that team/);
    expect((await s.retire(["check", "change"])).error).toMatch(/change is Union's default flow/);
    // With no default set, the default is the shipped change, which stays unretirable; another set default frees it.
    await s.t.run(async (ctx) => ctx.db.patch(s.team, { default_flow: undefined } as any));
    expect((await s.retire(["change"])).error).toMatch(/change is Union's default flow/);
    expect((await s.pool("tok-bo")).retired_flows).toEqual([]);
    await s.t.run(async (ctx) => ctx.db.patch(s.team, { default_flow: "ship-now" } as any));
    expect((await s.retire(["change"])).changed).toEqual(["change"]);
  });

  test("a run already on a retired library flow keeps running on the versions it started on", async () => {
    const s = await seed();
    const push = { api_token: "tok-ana", name: "agentwatch", slug: "agentwatch", label: "", source: SRC, nodes: NODES, edges: EDGES, publish: { workspace: "team", team_id: s.team } };
    await s.t.mutation(api.workflows.upsert, { ...push, save: true, library: true });
    const wf: any = await s.t.run(async (ctx) => (await ctx.db.query("workflows").collect()).find((w: any) => w.slug === "agentwatch"));
    const runId = await s.t.run(async (ctx) => {
      const { createRunCore } = await import("./workflow_runs");
      return (await createRunCore(ctx as any, s.ana, { workflow_name: wf.name, workflow_id: wf._id, project_path: "/repo" })).run_id;
    });
    const before = await s.t.mutation(api.workflow_runs.getForDaemon, { api_token: "tok-ana", run_id: runId });
    expect(before.workflow.library.versions).toHaveLength(1);

    await s.retire(["agentwatch"]);
    const after = await s.t.mutation(api.workflow_runs.getForDaemon, { api_token: "tok-ana", run_id: runId });
    expect(after.workflow.library.versions.map((v: any) => v.version_id)).toEqual(before.workflow.library.versions.map((v: any) => v.version_id));
    // The row stays in the pool read, so its versions, a restore and a teammate's segment index still find it.
    expect((await s.pool("tok-bo")).flows.map((f: any) => f.slug)).toEqual(["agentwatch"]);
  });
});
