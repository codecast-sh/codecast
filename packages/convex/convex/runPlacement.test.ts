import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { findLinePool } from "./lib/linePlacement";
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
