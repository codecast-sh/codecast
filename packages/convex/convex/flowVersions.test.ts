// Flows live in the library (ct-70169): a flow in library mode runs its
// current version on every machine; only a save changes it; each run records
// the versions it executes, a variant's base at its current version; restore
// is one step; a flow with no mode resolves as before; a segment the library
// holds is pinned at the save and recorded by the run. Through the real
// mutations under convex-test.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
const TOKEN = "v".repeat(64);
const T0 = 1_790_000_000_000;

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./workflow_runs.ts": () => import("./workflow_runs"),
  "./workflows.ts": () => import("./workflows"),
  "./flowVersions.ts": () => import("./flowVersions"),
  "./flowLibrary.ts": () => import("./flowLibrary"),
};

const nodes = (text: string) => [
  { id: "start", label: "start", shape: "Mdiamond", type: "start" },
  { id: "fix", label: "Fix", shape: "box", type: "session", prompt: text },
  { id: "done", label: "done", shape: "Msquare", type: "exit" },
];
const edges = [{ from: "start", to: "fix" }, { from: "fix", to: "done" }];
const push = (slug: string, hash: string, text: string, extra: Record<string, any> = {}) => ({
  api_token: TOKEN, name: slug.replace(/-/g, "_"), slug, label: "", source: `digraph ${slug.replace(/-/g, "_")} {\n  fix [prompt="@${slug}/fix.md"]\n}\n`,
  nodes: nodes(text), edges,
  origin: { device_id: "laptop", root: "/repo", file: `outreach/line/${slug}.cast`, files: [{ node: "fix", prompt: `outreach/line/${slug}/fix.md` }], graph_hash: hash, nodes: [{ id: "fix", h: hash.slice(0, 8) }] },
  ...extra,
});

async function setup() {
  const t = convexTest(schema, modules);
  const owner = await t.run(async (ctx) => {
    const u = await ctx.db.insert("users", { name: "Founder" } as any);
    await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 } as any);
    return u;
  });
  const upsert = (body: Record<string, any>) => t.mutation(api.workflows.upsert, body);
  const row = (slug: string) => t.run(async (ctx) => (await ctx.db.query("workflows").collect()).find((w: any) => w.slug === slug) as any);
  const versions = (slug: string) => t.mutation(api.flowVersions.fromCli, { api_token: TOKEN, op: "versions", flow: slug });
  /** A run created the way the sweep creates one, and what its runner gets. */
  const run = async (slug: string) => {
    const wf = await row(slug);
    const runId = await t.run(async (ctx) => {
      const { createRunCore } = await import("./workflow_runs");
      return (await createRunCore(ctx as any, owner, { workflow_name: wf.name, workflow_id: wf._id, project_path: "/repo" })).run_id;
    });
    const got = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: runId });
    return { runId, got, recorded: (await t.run((ctx) => ctx.db.get(runId)) as any).flow_versions };
  };
  return { t, owner, upsert, row, versions, run };
}

describe("a flow with no mode", () => {
  test("resolves as before: pushes rewrite it, versions are not restorable, runs record no library versions and pin the newest", async () => {
    const { upsert, row, versions, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it."));
    await upsert(push("spine", "bbbbbbbbbbbbbbbb", "Fix it well."));
    expect((await row("spine")).nodes[1].prompt).toBe("Fix it well.");
    expect((await row("spine")).runs_from).toBeUndefined();
    const vs = await versions("spine");
    expect(vs.versions.map((x: any) => [x.n, x.restorable, x.current])).toEqual([[2, false, false], [1, false, false]]);
    const { recorded, got } = await run("spine");
    expect(recorded).toBeUndefined();
    expect(got.workflow.library).toBeUndefined();
    expect(got.run.graph_version_id).toBe(vs.versions[0].id);
  });
});

describe("a flow in the library", () => {
  test("save switches it, a run's own push leaves it, a later save is the next version, runs read what they started on", async () => {
    const { upsert, row, versions, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it."));
    // The switch-over: the file's graph, already the last version, now with its content.
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it.", { save: true, library: true }));
    expect((await row("spine")).runs_from).toBe("library");
    let vs = await versions("spine");
    expect(vs.versions.map((x: any) => [x.n, x.restorable, x.current])).toEqual([[1, true, true]]);

    const first = await run("spine");
    expect(first.got.workflow.library.versions).toHaveLength(1);
    expect(first.got.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fix it.");
    expect(first.got.workflow.library.versions[0].snapshot.files).toEqual([{ node: "fix", prompt: "outreach/line/spine/fix.md" }]);

    // `cast workflow run` of an edited file pushes without saying save: the library flow is unmoved.
    const held = await upsert(push("spine", "cccccccccccccccc", "Local experiment."));
    expect(held.held).toBe(true);
    expect((await row("spine")).nodes[1].prompt).toBe("Fix it.");
    expect((await versions("spine")).versions).toHaveLength(1);

    // A save (cast workflow push, the Flows page's step edit) is the next version.
    await upsert(push("spine", "dddddddddddddddd", "Fix it, then prove it.", { save: true }));
    vs = await versions("spine");
    expect(vs.versions.map((x: any) => [x.n, x.current])).toEqual([[2, true], [1, false]]);
    const second = await run("spine");
    expect(second.got.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fix it, then prove it.");
    expect(String(first.recorded[0].version_id)).not.toBe(String(second.recorded[0].version_id));
  });

  test("a run records its first run's versions for a resume", async () => {
    const { t, upsert, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it.", { save: true, library: true }));
    const first = await run("spine");
    await upsert(push("spine", "dddddddddddddddd", "Changed.", { save: true }));
    const resumed = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: first.runId });
    expect(resumed.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fix it.");
  });

  test("repinLiveRuns moves waiting runs onto the current version, unless their station is gone", async () => {
    const { t, upsert, run, row } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it.", { save: true, library: true }));
    const waiting = await run("spine");
    const lost = await run("spine");
    await upsert(push("spine", "dddddddddddddddd", "Fixed eval line.", { save: true }));
    const flow = await row("spine");
    await t.run(async (ctx) => {
      // A station the graph source declares but the version's node list leaves out still counts.
      await ctx.db.patch(waiting.runId, { status: "paused", current_node_id: "fix", workspace: flow.workspace } as any);
      await ctx.db.patch(lost.runId, { status: "paused", current_node_id: "gone_station", workspace: flow.workspace } as any);
    });
    const { internal } = await import("./_generated/api");
    const dry = await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, dry: true });
    expect(dry.moved).toHaveLength(1);
    expect(dry.kept).toEqual([{ run: String(lost.runId), why: "the current graph has no gone_station" }]);
    await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id });
    const resumed = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: waiting.runId });
    expect(resumed.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fixed eval line.");
    const unmoved = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: lost.runId });
    expect(unmoved.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fix it.");
    // A run that never recorded versions moves only when named.
    const unpinned = await run("spine");
    await t.run((ctx) => ctx.db.patch(unpinned.runId, { status: "paused", current_node_id: "fix", flow_versions: undefined } as any));
    expect((await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, dry: true })).moved).toHaveLength(0);
    expect((await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, run_id: unpinned.runId })).moved).toHaveLength(1);
    const named = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: unpinned.runId });
    expect(named.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Fixed eval line.");
  });

  test("a moved run is marked for its machine to restart its runner, and the new runner's first report clears the mark", async () => {
    // Oct 27: the runners of Union's 95 runs at a card held the graphs they loaded at start, so a re-pin alone left them on the old Eval.
    const { t, upsert, run, row } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it.", { save: true, library: true }));
    const waiting = await run("spine");
    await upsert(push("spine", "dddddddddddddddd", "Fixed eval line.", { save: true }));
    const flow = await row("spine");
    await t.run((ctx) => ctx.db.patch(waiting.runId, { status: "paused", current_node_id: "fix", workspace: flow.workspace, runner_device: "dev-host" } as any));
    const { internal } = await import("./_generated/api");
    await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, dry: true });
    const live = () => t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: TOKEN, device: "dev-host" });
    expect((await live()).runs[0].restart_at).toBeNull();
    await t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id });
    expect((await live()).runs[0]).toMatchObject({ status: "paused", current_node_id: "fix", restart_at: expect.any(Number) });
    await t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: waiting.runId, current_node_id: "fix", node_id: "fix", node_status: "running", graph_hash: "h-new" });
    expect((await live()).runs[0].restart_at).toBeNull();
  });

  test("a failed run resumed with --current-flow reads the current version; its check, or a station the version lacks, moves nothing", async () => {
    const { t, owner, upsert, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Fix it.", { save: true, library: true }));
    const failed = await run("spine");
    await upsert(push("spine", "dddddddddddddddd", "Fixed eval line.", { save: true }));
    await t.run((ctx) => ctx.db.patch(failed.runId, { status: "failed", current_node_id: "fix", runner_device: "laptop", fail_reason: "Eval failed" } as any));
    const { resumeFailedRunCore } = await import("./failedRunResume");
    const resume = (at: string, opts: Record<string, boolean>) => t.run((ctx) => resumeFailedRunCore(ctx as any, owner, failed.runId, at, opts));
    const prompt = async () => (await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: failed.runId })).workflow.library.versions[0].snapshot.nodes[1].prompt;
    await expect(resume("gone_station", { currentFlow: true, check: true })).rejects.toThrow("no station gone_station");
    await resume("fix", { currentFlow: true, check: true });
    expect(await prompt()).toBe("Fix it.");
    await resume("fix", { currentFlow: true });
    expect(await prompt()).toBe("Fixed eval line.");
    // A flow outside the library: the version its row stands at, when the same place pushed it.
    await upsert(push("plain", "eeeeeeeeeeeeeeee", "Fix it."));
    const outside = await run("plain");
    await t.run((ctx) => ctx.db.patch(outside.runId, { status: "failed", current_node_id: "fix", runner_device: "laptop" } as any));
    const pinned = async () => (await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: outside.runId })).workflow.nodes[1].prompt;
    await upsert(push("plain", "ffffffffffffffff", "Fix it, plainly."));
    await t.run((ctx) => resumeFailedRunCore(ctx as any, owner, outside.runId, "fix", { currentFlow: true, check: true }));
    expect(await pinned()).toBe("Fix it.");
    await t.run((ctx) => resumeFailedRunCore(ctx as any, owner, outside.runId, "fix", { currentFlow: true }));
    expect(await pinned()).toBe("Fix it, plainly.");
    // The row stands at another checkout's push, and the run's own checkout has pushed nothing newer: it is current.
    await t.run((ctx) => ctx.db.patch(outside.runId, { status: "failed" } as any));
    const ownPin = (await t.run((ctx) => ctx.db.get(outside.runId)) as any).graph_version_id;
    const other = push("plain", "abababababababab", "Another checkout's fix.");
    await upsert({ ...other, origin: { ...other.origin, root: "/elsewhere" } });
    await t.run((ctx) => resumeFailedRunCore(ctx as any, owner, outside.runId, "fix", { currentFlow: true }));
    expect(await pinned()).toBe("Fix it, plainly.");
    expect((await t.run((ctx) => ctx.db.get(outside.runId)) as any).graph_version_id).toBe(ownPin);
  });

  test("a run of a flow outside the library moves onto its own checkout's newest push, whichever version the row stands at", async () => {
    // Dec 15: Ashot's Union `change` row took 13 pushes from several checkouts in 40 minutes, and ct-110023's
    // resume --current-flow was refused because the row stood at another checkout's push.
    const { t, owner, upsert, run, row } = await setup();
    const elsewhere = (hash: string, text: string) => {
      const body = push("change", hash, text);
      return { ...body, origin: { ...body.origin, root: "/elsewhere" } };
    };
    await upsert(push("change", "aaaaaaaaaaaaaaaa", "Land it."));
    const failed = await run("change");
    await upsert(push("change", "bbbbbbbbbbbbbbbb", "Land it, first fix."));
    await upsert(push("change", "cccccccccccccccc", "Land it, second fix."));
    await upsert(elsewhere("dddddddddddddddd", "Another checkout's Land."));
    const flow = await row("change");
    expect(flow.nodes[1].prompt).toBe("Another checkout's Land.");
    await t.run((ctx) => ctx.db.patch(failed.runId, { status: "failed", current_node_id: "fix", workspace: flow.workspace, runner_device: "laptop" } as any));
    const prompt = async () => (await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: failed.runId })).workflow.nodes[1].prompt;
    const { resumeFailedRunCore } = await import("./failedRunResume");
    await expect(t.run((ctx) => resumeFailedRunCore(ctx as any, owner, failed.runId, "gone_station", { currentFlow: true }))).rejects.toThrow("no station gone_station");
    await t.run((ctx) => resumeFailedRunCore(ctx as any, owner, failed.runId, "fix", { currentFlow: true }));
    expect(await prompt()).toBe("Land it, second fix.");

    // repinLiveRuns with the run named goes by the same rule.
    const { internal } = await import("./_generated/api");
    const repin = (extra: Record<string, any>) => t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, ...extra });
    await t.run((ctx) => ctx.db.patch(failed.runId, { status: "paused", current_node_id: "fix", graph_version_id: failed.got.run.graph_version_id } as any));
    expect(await prompt()).toBe("Land it.");
    const moved = await repin({ run_id: failed.runId });
    expect(moved.moved).toEqual([`${String(failed.runId)}@fix`]);
    expect(await prompt()).toBe("Land it, second fix.");
    expect(moved.versions).not.toEqual([String(flow.version_id)]);
    // Already on its line's newest: nothing moves.
    expect(await repin({ run_id: failed.runId })).toEqual({ versions: moved.versions, moved: [], kept: [] });

    // A pin from no file keeps the rule the row's version decides: the row stands at a file's push, so the run stays.
    const noFile: Record<string, any> = push("change", "eeeeeeeeeeeeeeee", "Built-in Land.");
    delete noFile.origin;
    await upsert(noFile);
    const builtin = await run("change");
    await upsert(push("change", "ffffffffffffffff", "Land it, third fix."));
    await t.run((ctx) => ctx.db.patch(builtin.runId, { status: "failed", current_node_id: "fix", runner_device: "laptop" } as any));
    await expect(t.run((ctx) => resumeFailedRunCore(ctx as any, owner, builtin.runId, "fix", { currentFlow: true }))).rejects.toThrow("another place");
    await t.run((ctx) => ctx.db.patch(builtin.runId, { status: "paused" } as any));
    expect((await repin({ run_id: builtin.runId })).kept).toEqual([{ run: String(builtin.runId), why: expect.stringContaining("another place") }]);
  });

  test("a waiting run of a flow outside the library moves only when named, onto the version its row stands at, and is marked for a restart", async () => {
    // Dec 15: the Mac mini's onefix runs, pinned to a push from no file, kept Land's pull-request stations after Land
    // dropped them, and a restarted runner rebuilt the same graph from the pin.
    const { t, upsert, run, row } = await setup();
    const noFile = (hash: string, text: string) => {
      const body: Record<string, any> = push("spine", hash, text);
      delete body.origin;
      return body;
    };
    await upsert(noFile("aaaaaaaaaaaaaaaa", "Land with a pull request."));
    const waiting = await run("spine");
    await upsert(noFile("dddddddddddddddd", "Land without one."));
    const flow = await row("spine");
    await t.run((ctx) => ctx.db.patch(waiting.runId, { status: "paused", current_node_id: "fix", workspace: flow.workspace, runner_device: "dev-host" } as any));
    const { internal } = await import("./_generated/api");
    const repin = (extra: Record<string, any>) => t.mutation((internal as any).flowVersions.repinLiveRuns, { workflow_id: flow._id, ...extra });
    const prompt = async () => (await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: waiting.runId })).workflow.nodes[1].prompt;
    const live = () => t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: TOKEN, device: "dev-host" });
    await expect(repin({ dry: true })).rejects.toThrow("name one of its runs");
    const dry = await repin({ run_id: waiting.runId, dry: true });
    expect(dry.moved).toEqual([`${String(waiting.runId)}@fix`]);
    expect(dry.versions).toEqual([String(flow.version_id)]);
    expect(await prompt()).toBe("Land with a pull request.");
    expect((await live()).runs[0].restart_at).toBeNull();
    expect((await repin({ run_id: waiting.runId })).moved).toHaveLength(1);
    expect(await prompt()).toBe("Land without one.");
    expect((await live()).runs[0]).toMatchObject({ status: "paused", current_node_id: "fix", restart_at: expect.any(Number) });
    expect(await repin({ run_id: waiting.runId })).toEqual({ versions: [String(flow.version_id)], moved: [], kept: [] });
    // A station the row's version lacks keeps the run where it stands.
    await t.run((ctx) => ctx.db.patch(waiting.runId, { current_node_id: "gone_station", graph_version_id: waiting.got.run.graph_version_id } as any));
    expect((await repin({ run_id: waiting.runId })).kept).toEqual([{ run: String(waiting.runId), why: "the current graph has no gone_station" }]);
    expect(await prompt()).toBe("Land with a pull request.");
  });

  test("a variant runs on its base's current version, and an edit to the base reaches it", async () => {
    const { upsert, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Spine fix.", { save: true, library: true }));
    const variant = push("spine-system", "eeeeeeeeeeeeeeee", "System fix.", { save: true, library: true });
    variant.source = `digraph spine_system {\n  graph [extends="spine.cast"]\n}\n`;
    await upsert(variant);
    const before = await run("spine-system");
    expect(before.got.workflow.library.versions.map((x: any) => x.snapshot.name)).toEqual(["spine_system", "spine"]);
    await upsert(push("spine", "ffffffffffffffff", "Spine fix, better.", { save: true }));
    const after = await run("spine-system");
    expect(after.got.workflow.library.versions[1].snapshot.nodes[1].prompt).toBe("Spine fix, better.");
    expect(String(after.recorded[1].version_id)).not.toBe(String(before.recorded[1].version_id));
  });

  test("restore makes an earlier version current in one step; pin --repo sends runs back to the file", async () => {
    const { t, upsert, row, versions, run } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Good.", { save: true, library: true }));
    await upsert(push("spine", "bbbbbbbbbbbbbbbb", "Bad edit.", { save: true }));
    const r = await t.mutation(api.flowVersions.fromCli, { api_token: TOKEN, op: "restore", flow: "spine", version: "v1" });
    expect(r).toMatchObject({ slug: "spine", restored: 1, version: 3 });
    expect((await row("spine")).nodes[1].prompt).toBe("Good.");
    expect((await row("spine")).origin.graph_hash).toBe("aaaaaaaaaaaaaaaa");
    expect((await versions("spine")).versions.map((x: any) => [x.n, x.current])).toEqual([[3, true], [2, false], [1, false]]);
    expect((await run("spine")).got.workflow.library.versions[0].snapshot.nodes[1].prompt).toBe("Good.");

    await t.mutation(api.flowVersions.fromCli, { api_token: TOKEN, op: "pin", flow: "spine", to: "repo" });
    const pinned = await run("spine");
    expect(pinned.recorded).toBeUndefined();
    expect(pinned.got.workflow.library).toBeUndefined();
    // Pinned to its file, a push rewrites it as before the library.
    await upsert(push("spine", "cccccccccccccccc", "From the file."));
    expect((await row("spine")).nodes[1].prompt).toBe("From the file.");
  });

  test("a flow the web creates is in the library from birth, and the web's edit is a version", async () => {
    const { t, owner, row, versions } = await setup();
    const web = t.withIdentity({ subject: owner });
    const base = { name: "line_calls", slug: "line-calls", source: "digraph line_calls { fix [prompt=\"Fix.\"] }", nodes: nodes("Fix."), edges };
    await web.mutation(api.workflows.webUpsert, { ...base, create_only: true });
    expect((await row("line-calls")).runs_from).toBe("library");
    await web.mutation(api.workflows.webUpsert, { ...base, nodes: nodes("Fix carefully.") });
    const vs = await versions("line-calls");
    expect(vs.versions.map((x: any) => [x.n, x.restorable, x.current])).toEqual([[2, true, true], [1, true, false]]);
  });

  test("a variant that extends a library flow by slug records that flow's current version", async () => {
    const { upsert, run } = await setup();
    await upsert(push("backbone", "aaaaaaaaaaaaaaaa", "Backbone.", { save: true, library: true }));
    const variant = push("backbone-calls", "bbbbbbbbbbbbbbbb", "Calls.", { save: true, library: true });
    variant.source = `digraph backbone_calls {\n  graph [extends="backbone"]\n}\n`;
    await upsert(variant);
    const r = await run("backbone-calls");
    expect(r.got.workflow.library.versions.map((x: any) => x.slug)).toEqual(["backbone-calls", "backbone"]);
  });

  test("a restore names a version that holds content, else says why", async () => {
    const { t, upsert } = await setup();
    await upsert(push("spine", "aaaaaaaaaaaaaaaa", "Old."));
    await upsert(push("spine", "bbbbbbbbbbbbbbbb", "New.", { save: true, library: true }));
    await expect(t.mutation(api.flowVersions.fromCli, { api_token: TOKEN, op: "restore", flow: "spine", version: "v1" })).rejects.toThrow(/before versions held their content/);
    await expect(t.mutation(api.flowVersions.fromCli, { api_token: TOKEN, op: "restore", flow: "spine", version: "v9" })).rejects.toThrow(/no version v9/);
  });
});

describe("a library flow's segments", () => {
  const composing = (slug: string, hash: string, segment: string, extra: Record<string, any> = {}) => {
    const body = push(slug, hash, `${slug} fix.`, { save: true, library: true, ...extra });
    body.source = `digraph ${slug} {\n  fix [prompt="@${slug}/fix.md"]\n  ${segment} [flow="${segment}"]\n  fix -> ${segment}\n}\n`;
    return body;
  };
  const pinned = (t: any, id: string) => t.run(async (ctx: any) => ((await ctx.db.get(id)) as any)?.segments ?? null);

  test("a save pins each segment's current version; a run records it and its runner gets it, until a later save moves the pin", async () => {
    const { t, upsert, run, versions } = await setup();
    await upsert(push("land", "aaaaaaaaaaaaaaaa", "Land v1.", { save: true, library: true }));
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    const land1 = (await versions("land")).versions[0].id;
    const onefix1 = (await versions("onefix")).versions[0].id;
    expect((await pinned(t, onefix1)).map((p: any) => [p.slug, String(p.version_id)])).toEqual([["land", String(land1)]]);

    const first = await run("onefix");
    expect(first.recorded.map((x: any) => String(x.version_id))).toEqual([String(onefix1), String(land1)]);
    expect(first.got.workflow.library.versions.map((x: any) => [x.slug, x.snapshot.nodes[1].prompt])).toEqual([["onefix", "onefix fix."], ["land", "Land v1."]]);

    // A save of the segment reaches no version saved before it.
    await upsert(push("land", "cccccccccccccccc", "Land v2.", { save: true }));
    const land2 = (await versions("land")).versions[0].id;
    expect((await run("onefix")).got.workflow.library.versions[1].snapshot.nodes[1].prompt).toBe("Land v1.");
    // Saving the same graph again is a new version that pins the segment as it is now; the first keeps its pin.
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    const vs = (await versions("onefix")).versions;
    expect(vs).toHaveLength(2);
    expect((await pinned(t, vs[0].id)).map((p: any) => String(p.version_id))).toEqual([String(land2)]);
    expect((await pinned(t, onefix1)).map((p: any) => String(p.version_id))).toEqual([String(land1)]);
    expect((await run("onefix")).got.workflow.library.versions[1].snapshot.nodes[1].prompt).toBe("Land v2.");
    // The same graph with the same pins is the same version.
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    expect((await versions("onefix")).versions).toHaveLength(2);
    // A resume reads what the run started on.
    const resumed = await t.mutation(api.workflow_runs.getForDaemon, { api_token: TOKEN, run_id: first.runId });
    expect(resumed.workflow.library.versions[1].snapshot.nodes[1].prompt).toBe("Land v1.");
  });

  test("a segment that composes another pins it too, and a run records each once", async () => {
    const { run } = await setup().then(async (s) => {
      await s.upsert(push("gate", "aaaaaaaaaaaaaaaa", "Gate.", { save: true, library: true }));
      await s.upsert(composing("land", "bbbbbbbbbbbbbbbb", "gate"));
      const both = composing("onefix", "cccccccccccccccc", "land");
      both.source = both.source.replace("}\n", `  gate [flow="gate"]\n}\n`);
      await s.upsert(both);
      return s;
    });
    const r = await run("onefix");
    expect(r.got.workflow.library.versions.map((x: any) => x.slug)).toEqual(["onefix", "land", "gate"]);
  });

  test("a segment nobody published, and a version saved before pins, record only the flow: its runner resolves the segment as before", async () => {
    const { t, upsert, run, versions } = await setup();
    // Pushed from a file by a run, never published: its graph says no kind, so no pool lists it.
    await upsert(push("land", "aaaaaaaaaaaaaaaa", "Land from a file."));
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    expect(await pinned(t, (await versions("onefix")).versions[0].id)).toBeNull();
    expect((await run("onefix")).got.workflow.library.versions.map((x: any) => x.slug)).toEqual(["onefix"]);

    // land joins the library; onefix's version from before pins still records only itself.
    await upsert(push("land", "cccccccccccccccc", "Land, saved.", { save: true, library: true }));
    expect((await run("onefix")).got.workflow.library.versions.map((x: any) => x.slug)).toEqual(["onefix"]);
    // Published again, unchanged, it pins land.
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    expect((await run("onefix")).got.workflow.library.versions.map((x: any) => x.slug)).toEqual(["onefix", "land"]);
  });

  test("a segment published to the pool outside the library pins the version it stands at, and the runner gets its graph", async () => {
    const { t, upsert, run, versions } = await setup();
    const published = (hash: string, text: string) => {
      const body = push("land", hash, text);
      body.source = `digraph land {\n  graph [kind="segment", label="Land"]\n  fix [prompt="@land/fix.md"]\n}\n`;
      return body;
    };
    await upsert(published("aaaaaaaaaaaaaaaa", "Published land."));
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    const land1 = (await versions("land")).versions[0].id;
    expect((await pinned(t, (await versions("onefix")).versions[0].id)).map((p: any) => String(p.version_id))).toEqual([String(land1)]);
    const first = await run("onefix");
    expect(first.got.workflow.library.versions.map((x: any) => [x.slug, x.snapshot.nodes[1].prompt, x.snapshot.file])).toEqual([["onefix", "onefix fix.", "outreach/line/onefix.cast"], ["land", "Published land.", "outreach/line/land.cast"]]);
    // A later push of the segment moves its row, never the pin a saved version holds.
    await upsert(published("cccccccccccccccc", "Land, pushed again."));
    expect((await run("onefix")).got.workflow.library.versions[1].snapshot.nodes[1].prompt).toBe("Published land.");
  });

  test("a teammate's library segment in the flow's workspace is pinned when the owner has none", async () => {
    const { t, owner, upsert, run } = await setup();
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    const ws = (await t.run(async (ctx) => (await ctx.db.query("workflows").collect())[0] as any)).workspace;
    await t.run(async (ctx) => {
      const mate = await ctx.db.insert("users", { name: "Mate" } as any);
      const w = await ctx.db.insert("workflows", { user_id: mate, workspace: ws, name: "land", slug: "land", source: "digraph land {}", nodes: nodes("Mate's land."), edges, runs_from: "library", created_at: T0, updated_at: T0 } as any);
      await ctx.db.insert("workflow_versions", { workflow_id: w, graph_hash: "dddddddddddddddd", nodes: [], changed: [], by: mate, at: T0, line: "library", seq: 1, snapshot: { name: "land", source: "digraph land {}", nodes: nodes("Mate's land."), edges, file: "land.cast", files: [] } } as any);
      void owner;
    });
    await upsert(composing("onefix", "bbbbbbbbbbbbbbbb", "land"));
    expect((await run("onefix")).got.workflow.library.versions.map((x: any) => [x.slug, x.snapshot.nodes[1].prompt])).toEqual([["onefix", "onefix fix."], ["land", "Mate's land."]]);
  });
});
