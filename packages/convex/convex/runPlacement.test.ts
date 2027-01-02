import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { findLinePool, flowNeeds } from "./lib/linePlacement";
import { poolGapWords } from "./lib/poolGap";
import { flowNamed, flowToStart } from "./runPlacement";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const ORIGIN = "git@github.com:codecast-sh/codecast.git";

/** Two people; `over` is what the machine "box" of the first reports, or whose it is. */
async function world(over: Record<string, unknown> = {}, whose: "me" | "mate" = "me") {
  const t = convexTest(schema, allModules);
  const me = await t.run(async (ctx) => {
    const users = { me: await ctx.db.insert("users", { name: "Ada" } as any), mate: await ctx.db.insert("users", { name: "Mo" } as any) };
    await ctx.db.insert("api_tokens", { user_id: users.me, token_hash: await hashToken("t"), name: "cli", created_at: 1, last_used_at: 1 });
    await ctx.db.insert("devices", {
      user_id: users[whose], device_id: "box", label: "Linux B", platform: "linux", last_seen: Date.now(), cli_version: "1.1.657",
      git_plane: [{ root: "/src/codecast", origin: "https://github.com/codecast-sh/codecast", origin_ok: true }], ...over,
    } as any);
    return users.me;
  });
  const check = (ask: Record<string, unknown> = {}) =>
    t.query(api.runPlacement.check, { api_token: "t", place_device: "box", place_origin: ORIGIN, workflow_name: "change", nodes: [{ type: "agent", agent: "claude" }], ...ask });
  return { t, me, check };
}

describe("the placement a start asks for", () => {
  test("is the machine's checkout of the origin, or that it reports none", async () => {
    expect(await (await world()).check()).toEqual({ project_path: "/src/codecast" });
    expect(await (await world({ git_plane: [] })).check()).toEqual({ refusal: expect.stringContaining("no checkout of github.com/codecast-sh/codecast") });
  });

  test("is refused on a teammate's machine, and to a bad token", async () => {
    expect(await (await world({}, "mate")).check()).toEqual({ refusal: expect.stringContaining("not one of your machines") });
    await expect((await world()).check({ api_token: "wrong" })).rejects.toThrow("Unauthorized");
  });

  test("is refused where an agent the flow starts has no sign-in", async () => {
    const { check } = await world({ cc_accounts: { profiles: [] } });
    expect(await check()).toEqual({ refusal: expect.stringContaining("has no Claude sign-in, which change needs") });
    expect(await check({ nodes: [{ type: "command" }] })).toEqual({ project_path: "/src/codecast" });
  });

  test("is refused to a line run, and to no other, while an operator holds the machine", async () => {
    const { check } = await world({ line_hold: { why: "disk work", at: 1 } });
    const held = { refusal: expect.stringContaining("is held from line runs (disk work)") };
    expect(await check()).toEqual({ project_path: "/src/codecast" });
    expect(await check({ workflow_name: "line" })).toEqual(held);
    expect(await check({ serves: true })).toEqual(held);
  });

  test("is refused from a checkout of another repository than the library flow's own", async () => {
    const { t, me, check } = await world();
    const save = (repository: string) => t.run(async (ctx) => {
      for (const w of await ctx.db.query("workflows").collect()) await ctx.db.delete(w._id);
      await ctx.db.insert("workflows", { user_id: me, slug: "onefix", name: "onefix", source: "", nodes: [], edges: [], runs_from: "library", repository, created_at: 1, updated_at: 1 } as any);
    });
    const start = () => t.mutation(api.workflow_runs.createFromCli, { api_token: "t", workflow_name: "onefix", detach: true, run_on_device: "laptop", place_device: "box", place_origin: ORIGIN });
    await save("github.com/acme/product");
    const refusal = "onefix runs in github.com/acme/product, and it was asked for from a checkout of github.com/codecast-sh/codecast";
    expect(await check({ workflow_name: "onefix" })).toEqual({ refusal });
    await expect(start()).rejects.toThrow(`onefix did not start: ${refusal}`);
    await save("github.com/codecast-sh/codecast");
    expect(await check({ workflow_name: "onefix" })).toEqual({ project_path: "/src/codecast" });
  });

  test("is what createFromCli says", async () => {
    const { t, check } = await world({ git_plane: [] });
    const said = (await check()) as { refusal: string };
    await expect(t.mutation(api.workflow_runs.createFromCli, { api_token: "t", workflow_name: "change", detach: true, run_on_device: "laptop", place_device: "box", place_origin: ORIGIN })).rejects.toThrow(`change did not start: ${said.refusal}`);
  });
});

describe("a machine set to take no change runs", () => {
  const ROUND = [{ type: "parallel_fanout", machine_slot: "change_checks" }];
  const start = (t: Awaited<ReturnType<typeof world>>["t"], over: Record<string, unknown> = {}) =>
    t.mutation(api.workflow_runs.createFromCli, { api_token: "t", workflow_name: "change", detach: true, run_on_device: "box", project_path: "/src/codecast", ...over });
  const flow = (t: Awaited<ReturnType<typeof world>>["t"], me: any) => t.run((ctx) => ctx.db.insert("workflows", {
    user_id: me, name: "change", slug: "change", source: "", edges: [], created_at: 1, updated_at: 1,
    nodes: ROUND.map((n) => ({ id: "checks", label: "Checks", shape: "component", ...n })),
  } as any));
  const more = (t: Awaited<ReturnType<typeof world>>["t"], user_id: any, device_id: string, n: number | undefined, over: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("devices", {
    user_id, device_id, label: device_id, platform: "linux", last_seen: Date.now(), cli_version: "1.1.657",
    git_plane: [{ root: "/src/codecast", origin: "https://github.com/codecast-sh/codecast", origin_ok: true }], ...(n === undefined ? {} : { settings: { change_checks_per_machine: n } }), ...over,
  } as any));

  test("refuses one with the reason and the machines that take it, and no other run", async () => {
    const { t, me, check } = await world({ settings: { change_checks_per_machine: 0 } });
    expect(await check({ nodes: ROUND })).toEqual({ refusal: expect.stringContaining("Linux B is set to take no change runs (change_checks.per_machine is 0 there). None of your machines that are online takes them now") });
    await more(t, me, "Linux A", 2);
    await more(t, me, "asleep", 2, { last_seen: 1 });
    await more(t, me, "elsewhere", 2, { git_plane: [] });
    await more(t, me, "also none", 0);
    await more(t, me, "kept", 2, { reserved_for: "records, until released" });
    const { refusal } = (await check({ nodes: ROUND })) as { refusal: string };
    expect(refusal).toContain("Machines that take them: Linux A; name one with --device");
    expect(await check()).toEqual({ project_path: "/src/codecast" });
  });

  test("takes them when it says a number, or, on an older cast, nothing", async () => {
    for (const settings of [{ change_checks_per_machine: 1 }, {}, undefined]) {
      expect(await (await world(settings ? { settings } : {})).check({ nodes: ROUND })).toEqual({ project_path: "/src/codecast" });
    }
  });

  test("refuses the run as it starts, placed by name or on the asking machine", async () => {
    const { t, me } = await world({ settings: { change_checks_per_machine: 0 } });
    await flow(t, me);
    await expect(start(t)).rejects.toThrow("change did not start: Linux B is set to take no change runs");
    await expect(start(t, { run_on_device: "laptop", place_device: "box", place_origin: ORIGIN })).rejects.toThrow("change did not start: Linux B is set to take no change runs");
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
  });
});

describe("a machine that cannot push to the repository", () => {
  const at = (push_ok?: boolean, origin = "https://github.com/codecast-sh/codecast") => ({ git_plane: [{ root: "/src/codecast", origin, origin_ok: true, ...(push_ok === undefined ? {} : { push_ok }) }] });
  const more = (t: Awaited<ReturnType<typeof world>>["t"], user_id: any, device_id: string, over: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("devices", {
    user_id, device_id, label: device_id, platform: "linux", last_seen: Date.now(), cli_version: "1.1.900", ...over,
  } as any));
  const start = (t: Awaited<ReturnType<typeof world>>["t"], over: Record<string, unknown> = {}) =>
    t.mutation(api.workflow_runs.createFromCli, { api_token: "t", workflow_name: "change", detach: true, run_on_device: "box", project_path: "/src/codecast", lands: true, ...over });
  const NO = "Linux B cannot push to github.com/codecast-sh/codecast, so it could never land the change.";

  test("takes no run that lands a branch, and names the machines known to push", async () => {
    const { t, me, check } = await world(at(false));
    expect(await check({ lands: true })).toEqual({ refusal: expect.stringContaining(`${NO} None of your machines that are online is known to be able to`) });
    await more(t, me, "pushes", at(true));
    await more(t, me, "silent", at());
    await more(t, me, "asleep", { ...at(true), last_seen: 1 });
    await more(t, me, "kept", { ...at(true), reserved_for: "records, until released" });
    await more(t, me, "elsewhere", at(true, "https://github.com/acme/product"));
    expect(await check({ lands: true })).toEqual({ refusal: expect.stringContaining("Machines that can: pushes; name one with --device") });
    // A flow that lands nothing runs there, and so does one of a repository it may push to.
    expect(await check()).toEqual({ project_path: "/src/codecast" });
    await expect(start(t, { run_on_device: "laptop", place_device: "box", place_origin: ORIGIN })).rejects.toThrow(`change did not start: ${NO}`);
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
  });

  test("one repository's answer says nothing of another", async () => {
    const { check } = await world({ git_plane: [...at(false).git_plane, { root: "/src/product", origin: "https://github.com/acme/product", origin_ok: true, push_ok: true }] });
    expect(await check({ lands: true, place_origin: "https://github.com/acme/product" })).toEqual({ project_path: "/src/product" });
  });

  test("one that has not said takes the run, and the question says it is not known", async () => {
    const { t, check } = await world(at());
    expect(await check({ lands: true })).toEqual({ project_path: "/src/codecast", push_unknown: true });
    expect(await check({ lands: true, here: true })).toEqual({ push_unknown: true });
    expect((await start(t, { run_on_device: "laptop", place_device: "box", place_origin: ORIGIN })).run_id).toBeTruthy();
  });

  test("refuses one asked for from a clone it does not report, when a session there recorded the repository", async () => {
    const { t, me } = await world(at(false));
    const from = (project_path: string) => start(t, { project_path, spawner_session: undefined });
    await t.run((ctx) => ctx.db.insert("conversations", { user_id: me, session_id: "s-clone", agent_type: "claude_code", status: "active", message_count: 1, started_at: 1, updated_at: 1, project_path: "/work/codecast", git_root: "/work/codecast", git_remote_url: ORIGIN } as any));
    await expect(from("/work/codecast")).rejects.toThrow(`change did not start: ${NO}`);
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
  });

  test("refuses a run that would stay on it, whoever executes it", async () => {
    const { t, check } = await world(at(false));
    expect(await check({ lands: true, here: true })).toEqual({ refusal: expect.stringContaining(NO) });
    await expect(start(t)).rejects.toThrow(`change did not start: ${NO}`);
    await expect(start(t, { detach: undefined, project_path: "/src/codecast/.codecast/worktrees/x" })).rejects.toThrow(`change did not start: ${NO}`);
    expect(await t.run((ctx) => ctx.db.query("workflow_runs").collect())).toEqual([]);
    expect((await start(t, { lands: undefined })).run_id).toBeTruthy();
  });

  test("is passed over when codecast picks the machine", async () => {
    const { t, me, check } = await world({ ...at(false), is_remote: true, cli_version: "1.1.900" });
    expect(await check({ place_device: "any", lands: true })).toEqual({ refusal: "no machine can take the change right now" });
    await more(t, me, "pushes", { is_remote: true, git_plane: [{ ...at(true).git_plane[0], root: "/src/there" }] });
    expect(await check({ place_device: "any", lands: true })).toEqual({ project_path: "/src/there" });
  });
});

test("a run put first says so to its runner, with who did it; only its owner, signed in, may, and only while it lives", async () => {
  const { t, me } = await world();
  const run = (user_id: any, status = "running") => t.run((ctx) => ctx.db.insert("workflow_runs", { user_id, status, node_statuses: [], created_at: 1, updated_at: 1 } as any));
  const { mate, bot } = await t.run(async (ctx) => ({
    mate: (await ctx.db.query("users").collect()).find((u) => u._id !== me)!._id,
    bot: await ctx.db.insert("users", { name: "Helper", is_bot: true } as any),
  }));
  const mine = await run(me);
  const poll = () => t.mutation(api.workflow_runs.pollGateResponse, { api_token: "t", run_id: mine });
  const as = (user: any) => t.withIdentity({ subject: `${user}|session` });
  // A token is no person's word, whoever it belongs to: there is no way to pass one.
  await expect(t.mutation(api.runPlacement.putFirst, { run_id: mine })).rejects.toThrow("Only a person signed in to codecast puts a run first");
  await expect(t.mutation(api.runPlacement.putFirst, { api_token: "t", run_id: mine } as any)).rejects.toThrow();
  await expect(as(me).mutation(api.runPlacement.putFirst, { api_token: "t", run_id: mine } as any)).rejects.toThrow();
  const bots = await run(bot);
  await expect(as(bot).mutation(api.runPlacement.putFirst, { run_id: bots })).rejects.toThrow("Only a person signed in to codecast puts a run first");
  expect(await poll()).toEqual({ status: "running", gate_response: null });
  expect(await as(me).mutation(api.runPlacement.putFirst, { run_id: mine })).toMatchObject({ by: "Ada" });
  expect(await poll()).toMatchObject({ status: "running", round_first: { by: "Ada" } });
  await expect(as(me).mutation(api.runPlacement.putFirst, { run_id: await run(mate) })).rejects.toThrow("only a run's owner");
  await expect(as(me).mutation(api.runPlacement.putFirst, { run_id: await run(me, "completed") })).rejects.toThrow("already ended");
});

// A machine reports its main checkouts whether or not a session works there (ct-117714), so a role's folder can sit in a
// worktree only its main checkout answers for.
test("a line run for a folder in an unreported worktree goes to the same folder of the slot, not into its worktrees", async () => {
  const { t, me } = await world({ line_slots: [{ root: "/slot/codecast", origin: "github.com/codecast-sh/codecast", runs: 2 }] });
  const pool = (project_path: string) => t.run((ctx) => findLinePool(ctx, { runner: String(me), project_path, now: Date.now() }));
  expect(await pool("/src/codecast/.codecast/worktrees/w1/packages/web")).toMatchObject({ subpath: "packages/web", slots: [{ root: "/slot/codecast" }] });
  expect(await pool("/src/codecast/packages/web")).toMatchObject({ subpath: "packages/web" });
  // A flow of that same repository keeps the folder.
  const own = await t.run((ctx) => findLinePool(ctx, { runner: String(me), project_path: "/src/codecast/.codecast/worktrees/w1/packages/web", repository: "github.com/codecast-sh/codecast", now: Date.now() }));
  expect(own).toMatchObject({ subpath: "packages/web", slots: [{ root: "/slot/codecast" }] });
});

// ct-123524: a fix was built and approved on a machine whose GitHub sign-in had ended, and could not be landed from there.
test("a line run passes over a machine the repository refuses, and takes one that says yes or has not said", async () => {
  const plane = (push_ok?: boolean) => ({ git_plane: [{ root: "/src/codecast", origin: ORIGIN, origin_ok: true, ...(push_ok === undefined ? {} : { push_ok }) }] });
  const slot = { line_slots: [{ root: "/slot/codecast", origin: "github.com/codecast-sh/codecast", runs: 2 }] };
  const { t, me } = await world({ ...slot, ...plane(false) });
  const pool = (needs = flowNeeds([{ id: "ship", type: "command" }])) => t.run((ctx) => findLinePool(ctx, { runner: String(me), project_path: "/src/codecast", now: Date.now(), needs }));
  const alone = await pool();
  expect(alone).toMatchObject({ gap: "all_out", out: [{ missing: null, no_push: true }] });
  expect(poolGapWords(alone as any, "the fix")).toBe("no line machine can run the fix now: Linux B cannot push to the repository");
  // A flow that lands nothing needs no push.
  expect(await pool(flowNeeds([{ id: "look", type: "command" }]))).toMatchObject({ slots: [{ device: "box" }] });
  for (const said of [true, undefined]) {
    const id = await t.run((ctx) => ctx.db.insert("devices", { user_id: me, device_id: "two", label: "Linux C", platform: "linux", last_seen: Date.now(), cli_version: "1.1.657", ...slot, ...plane(said) } as any));
    expect(await pool()).toMatchObject({ slots: [{ device: "two" }], out: [{ no_push: true }] });
    await t.run((ctx) => ctx.db.delete(id));
  }
});

describe("the flow a start runs", () => {
  test("by name or by row, is one the person still holds: their own, not one filed under a team they have left", async () => {
    const { t, me } = await world();
    await t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Ops", invite_code: "x", created_at: 1 } as any);
      const flow = (workspace: string) => ctx.db.insert("workflows", { user_id: me, workspace, slug: "onefix", name: "onefix", source: "", nodes: [], edges: [], created_at: 1, updated_at: 1 } as any);
      const teams = await flow(`team:${team}`);
      expect(await flowNamed(ctx, me, "onefix")).toBeUndefined();
      await expect(flowToStart(ctx, me, teams, undefined)).rejects.toThrow("Workflow not found");
      const own = await flow(`user:${me}`);
      expect((await flowToStart(ctx, me, undefined, "onefix"))._id).toBe(own);
      await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 1 } as any);
      expect((await flowToStart(ctx, me, teams, undefined))._id).toBe(teams);
    });
  });
});
