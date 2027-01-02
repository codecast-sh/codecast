import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { hashToken } from "./apiTokens";
import { liveFlowView } from "./liveFlows";
import { lineQueueFor, planSweep, startPlanned, sweepCore } from "./orgLine";
import { startLineCauseCore } from "./lineCause";
import { HOST, NOW, ROLE, STANDING, TEAM, fixtures, task } from "./orgLine.testkit";
import { resumeFailedRunCore } from "./failedRunResume";
import { createFromCli } from "./workflow_runs";
import { upsertWorkflowFor } from "./workflows";

// A run starts in the repository its flow belongs to, whatever folder its role's standing session sits in. On Dec 23
// two onefix runs (ct-117146, ct-117147) went to a machine offering codecast, because @head-of-growth's session works
// there, and failed at their first station: onefix's files are in union-mobile.
describe("a run starts in its flow's repository", () => {
  beforeEach(() => setSystemTime(new Date(NOW)));
  afterEach(() => setSystemTime());

  const TOOL = "git@github.com:Acme/Tool.git"; // the role's session sits here
  const PRODUCT = "git@github.com:Acme/Product.git"; // the flow belongs here
  const TOKEN = "flow-repo-token";
  // The role's folder (/srv/growth) is in the checkout at /srv.
  const laptop = { _id: "devices_laptop", user_id: HOST, device_id: "laptop", last_seen: NOW, git_plane: [{ root: "/srv", origin: TOOL, origin_ok: true }] };
  const host = (id: string, url: string) => ({ _id: `devices_${id}`, user_id: HOST, device_id: id, last_seen: NOW, line_slots: [{ root: `/code/${id}`, origin: normalizeGitOrigin(url)!, runs: 4 }] });
  // Saved from a deploy copy no machine reports as a checkout, as onefix was.
  const onefix = {
    _id: "workflows_onefix", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, slug: "onefix", name: "onefix", runs_from: "library",
    nodes: [{ id: "bind", type: "command", script: "node nodes.ts" }], edges: [], created_at: 1, updated_at: 1,
    origin: { device_id: "deployer", root: "/srv/deploy/repo/.git/codecast/line-flows", file: "line/onefix.cast", files: [], graph_hash: "h", nodes: [] },
    repository: normalizeGitOrigin(PRODUCT)!,
  };
  const seated = async (devices: any[], flow: Record<string, any> = onefix, extra: Record<string, any[]> = {}) => fixtures({
    extra: {
      tasks: [task({ assignee: undefined, source: "signal", readiness: "ready", goal_ref: "in-1", cause: { signal_count: 1, first_seen: 1, last_seen: 1, fingerprints: ["f"] } })],
      devices: [laptop, ...devices],
      workflows: [flow],
      live_flows: [{ _id: "live_flows_1", workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: onefix._id, on: true, changed_by: HOST, changed_at: 1, created_at: 1 }],
      api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }],
      ...extra,
    },
  });
  const byHand = (ctx: any) => (createFromCli as any)._handler(ctx, { api_token: TOKEN, workflow_name: "line", task_id: "ct-1", project_path: "/srv/growth", detach: true, run_on_device: "laptop" });
  const placed = (tables: Record<string, any[]>) => tables.workflow_runs.map((r) => [r.runner_device, r.project_path]);

  test("the live flow's sweep places it on the machine offering the flow's repository, at its root", async () => {
    const { ctx, tables } = await seated([host("tool", TOOL), host("product", PRODUCT)]);
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(1);
    expect(placed(tables)).toEqual([["product", "/code/product"]]);
    expect(tables.workflow_runs[0].org_role_id).toBe(ROLE);
  });

  test("a check round still respects its destination cap after routing by the flow's repository", async () => {
    const flow = { ...onefix, nodes: [{ id: "ci", type: "command", script: "true", machine_slot: "change_checks" }] };
    const closed = { ...host("no-rounds", PRODUCT), settings: { change_checks_per_machine: 0 } };
    const devices = [host("tool", TOOL), closed, host("product", PRODUCT)];
    const swept = await seated(devices, flow);
    await sweepCore(swept.ctx, NOW);
    expect(placed(swept.tables)).toEqual([["product", "/code/product"]]);
    const asked = await seated(devices, flow);
    await byHand(asked.ctx);
    expect(placed(asked.tables)).toEqual([["product", "/code/product"]]);
    const waiting = await seated([host("tool", TOOL), closed], flow);
    expect((await sweepCore(waiting.ctx, NOW)).started).toHaveLength(0);
    expect(placed(waiting.tables)).toEqual([]);
  });

  // ct-123524: a fix was built and approved on a machine whose GitHub sign-in had ended, and could not be landed from there.
  describe("a flow that lands its change", () => {
    const landing = { ...onefix, nodes: [{ id: "ship", type: "command", script: "true" }] };
    const says = (d: any, url: string, push_ok: boolean) => ({ ...d, git_plane: [...(d.git_plane ?? []).filter((g: any) => g.origin !== url), { root: d.line_slots?.[0].root ?? "/srv", origin: url, origin_ok: true, push_ok }] });
    const mine = { ...landing, repository: normalizeGitOrigin(TOOL)! };
    const { repository: _r, ...unnamed } = mine;

    test("goes to a machine that can push, and one that lands nothing still takes either", async () => {
      const no = says(host("no", PRODUCT), PRODUCT, false);
      const both = await seated([no, host("product", PRODUCT)], landing);
      await sweepCore(both.ctx, NOW);
      expect(placed(both.tables)).toEqual([["product", "/code/product"]]);
      const looks = await seated([no]);
      await sweepCore(looks.ctx, NOW);
      expect(placed(looks.tables)).toEqual([["no", "/code/no"]]);
    });

    test("never falls back to its runner's own machine when that one cannot push, and says so", async () => {
      const own = says(laptop, TOOL, false);
      const slot = { ...own, line_slots: [{ root: "/srv", origin: normalizeGitOrigin(TOOL)!, runs: 2 }] };
      for (const [device, flow] of [[own, mine], [own, unnamed], [slot, mine], [slot, unnamed]]) {
        const { ctx, tables } = await seated([], flow, { devices: [device] });
        expect((await sweepCore(ctx, NOW)).started).toEqual([]);
        expect((await liveFlowView(ctx, tables.live_flows[0], NOW)).waiting).toContain("laptop cannot push to the repository");
        expect(await byHand(ctx)).toMatchObject({ run_id: null, queued: expect.stringContaining("laptop cannot push to the repository") });
        expect(placed(tables)).toEqual([]);
      }
      const can = await seated([], mine, { devices: [says(laptop, TOOL, true)] });
      await sweepCore(can.ctx, NOW);
      expect(placed(can.tables)).toEqual([[undefined, "/srv/growth"]]);
    });

    // ct-123981: the role sat in a second clone, which its machine does not report (it names one checkout of a
    // repository), so nothing said which repository the folder holds and the machine's no was never asked.
    test("nor when its role's folder is a clone that machine does not report", async () => {
      const folder = { ...laptop, git_plane: [{ root: "/other/tool", origin: TOOL, origin_ok: true, push_ok: false }], local_project_roots: ["/srv/growth"] };
      const elsewhere = { _id: "devices_twin", user_id: HOST, device_id: "twin", last_seen: NOW, git_plane: [{ root: "/srv", origin: TOOL, origin_ok: true, push_ok: true }] };
      const refusedSlot = says(host("no", TOOL), TOOL, false);
      for (const devices of [[folder, elsewhere], [folder, elsewhere, refusedSlot]]) {
        const { ctx, tables } = await seated([], unnamed, { devices });
        tables.conversations.find((c) => c._id === STANDING)!.owner_device_id = "laptop";
        expect((await sweepCore(ctx, NOW)).started).toEqual([]);
        expect((await liveFlowView(ctx, tables.live_flows[0], NOW)).waiting).toContain("laptop cannot push to the repository");
        expect(await byHand(ctx)).toMatchObject({ run_id: null, queued: expect.stringContaining("laptop cannot push to the repository") });
        expect(await startPlanned(ctx, { role_id: ROLE, task_id: "tasks_1" }, NOW)).toBeNull();
        expect(placed(tables)).toEqual([]);
      }
      // With no machine to say it, the role's own sessions do.
      const alone = await seated([], unnamed, { devices: [folder] });
      Object.assign(alone.tables.conversations.find((c) => c._id === STANDING)!, { owner_device_id: "laptop", git_root: "/srv", git_remote_url: TOOL });
      expect((await sweepCore(alone.ctx, NOW)).started).toEqual([]);
      expect(placed(alone.tables)).toEqual([]);
      // One that never said takes the run, as before.
      const silent = await seated([], unnamed, { devices: [{ ...folder, git_plane: [{ root: "/other/tool", origin: TOOL, origin_ok: true }] }, elsewhere] });
      silent.tables.conversations.find((c) => c._id === STANDING)!.owner_device_id = "laptop";
      expect((await sweepCore(silent.ctx, NOW)).started).toHaveLength(1);
    });

    test("does not start where the repository began to refuse after the plan", async () => {
      for (const [devices, flow, url] of [[[host("product", PRODUCT)], landing, PRODUCT], [[], mine, TOOL]] as const) {
        const { ctx, tables } = await seated([...devices], flow);
        const [start] = (await planSweep(ctx, NOW)).started;
        const at = tables.devices.find((d) => d.device_id === (start.place?.device ?? "laptop"))!;
        Object.assign(at, says(at, url, false));
        expect(await startPlanned(ctx, start, NOW)).toBeNull();
        expect(placed(tables)).toEqual([]);
      }
    });
  });

  test("so does a detached run started by hand", async () => {
    const { ctx, tables } = await seated([host("tool", TOOL), host("product", PRODUCT)]);
    await byHand(ctx);
    expect(placed(tables)).toEqual([["product", "/code/product"]]);
  });

  test("with no machine offering the flow's repository nothing starts, on the role's pool or its own machine", async () => {
    for (const devices of [[host("tool", TOOL)], []]) {
      const { ctx, tables } = await seated(devices);
      expect((await sweepCore(ctx, NOW)).started).toEqual([]);
      expect(placed(tables)).toEqual([]);
    }
  });

  // The run stands on the product's machine, which is in no pool of the role's own folder.
  test("a run queued to resume goes on where it stands, though its role sits in another repository", async () => {
    const { ctx, tables } = await seated([host("tool", TOOL), host("product", PRODUCT)], onefix, {
      tasks: [task({ status: "in_progress", workflow_run_id: "workflow_runs_q" })],
      workflow_runs: [{ _id: "workflow_runs_q", user_id: HOST, workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: onefix._id, org_role_id: ROLE, task_id: "tasks_1", status: "failed", current_node_id: "stopped", node_statuses: [{ node_id: "build", status: "completed", completed_at: NOW }, { node_id: "stopped", status: "failed", completed_at: NOW }], runner_device: "product", project_path: "/code/product", resume_queued: { at: "build", by: HOST, since: NOW - 1000 }, created_at: 1, updated_at: 1 }],
    });
    expect((await sweepCore(ctx, NOW)).resumed).toEqual([{ run_id: "workflow_runs_q", device: "product" }]);
    expect(tables.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "build", runner_device: "product" });
  });

  test("a queued run that has yet to land waits while the repository refuses its machine, and one that has landed goes on", async () => {
    const stands = (at: string, landed: boolean) => ({ _id: "workflow_runs_q", user_id: HOST, workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: onefix._id, org_role_id: ROLE, task_id: "tasks_1", status: "failed", current_node_id: "stopped", node_statuses: [{ node_id: "build", status: "completed", completed_at: NOW }, ...(landed ? [{ node_id: "ship", status: "completed", outcome: "success", completed_at: NOW }] : []), { node_id: "stopped", status: "failed", completed_at: NOW }], runner_device: "product", project_path: "/code/product", resume_queued: { at, by: HOST, since: NOW - 1000 }, created_at: 1, updated_at: 1 });
    const flow = { ...onefix, nodes: [{ id: "build", type: "agent" }, { id: "ship", type: "command", script: "true" }, { id: "watch", type: "command", script: "true" }] };
    const product = (push_ok: boolean) => ({ ...host("product", PRODUCT), git_plane: [{ root: "/code/product", origin: PRODUCT, origin_ok: true, push_ok }] });
    for (const [at, landed, push_ok, goes] of [["build", false, false, false], ["ship", false, false, false], ["watch", true, false, true], ["build", false, true, true]] as const) {
      const { ctx, tables } = await seated([product(push_ok)], flow, { tasks: [task({ status: "in_progress", workflow_run_id: "workflow_runs_q" })], workflow_runs: [stands(at, landed)] });
      expect((await sweepCore(ctx, NOW)).resumed).toHaveLength(goes ? 1 : 0);
      expect(tables.workflow_runs[0].resume_queued === undefined).toBe(goes);
    }
    const { ctx } = await seated([product(false)], flow, { tasks: [task({ status: "in_progress", workflow_run_id: "workflow_runs_q" })], workflow_runs: [{ ...stands("build", false), resume_queued: undefined }] });
    await expect(resumeFailedRunCore(ctx, HOST as any, "workflow_runs_q" as any, "build", {}, NOW)).rejects.toThrow("cannot push to github.com/acme/product");
  });

  test("a flow that names no repository, or runs from no library, goes where its role sits, as before", async () => {
    const { repository: _r, ...unnamed } = onefix;
    for (const flow of [unnamed, { ...onefix, runs_from: undefined }]) {
      const swept = await seated([host("tool", TOOL), host("product", PRODUCT)], flow);
      await sweepCore(swept.ctx, NOW);
      const asked = await seated([host("tool", TOOL), host("product", PRODUCT)], flow);
      await byHand(asked.ctx);
      const alone = await seated([host("product", PRODUCT)], flow);
      await sweepCore(alone.ctx, NOW);
      expect([placed(swept.tables), placed(asked.tables), placed(alone.tables)]).toEqual([[["tool", "/code/tool/growth"]], [["tool", "/code/tool/growth"]], [[undefined, "/srv/growth"]]]);
    }
  });

  const NONE = `no machine offers ${normalizeGitOrigin(PRODUCT)} for line runs`;

  test("a problem no machine can take reads as waiting, with why, on the live flow and the role's queue", async () => {
    const { ctx, tables } = await seated([host("tool", TOOL)]);
    const view = await liveFlowView(ctx, tables.live_flows[0], NOW);
    expect(view.queue).toEqual([{ task_id: "tasks_1", waiting: NONE }]);
    expect(view).toMatchObject({ waiting: NONE, running: [], load: { working: 0, cap: 0 } });
    const queue = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect([queue.waiting, queue.items.map((i) => i.waiting)]).toEqual([NONE, [NONE]]);
    expect(tables.tasks[0]).toMatchObject({ status: "open" });

    const asleep = await seated([{ ...host("product", PRODUCT), last_seen: NOW - 3_600_000 }]);
    expect((await liveFlowView(asleep.ctx, asleep.tables.live_flows[0], NOW)).waiting).toBe("no line machine can run its flow now: product is offline");
  });

  test("started by hand, from a terminal or the web, it goes back to the queue with why, and no run exists", async () => {
    const asked = await seated([host("tool", TOOL)]);
    const web = await seated([host("tool", TOOL)]);
    const said = `${NONE}, so ct-1 is back in the line's queue; the live flow starts it in rank order once a machine can take it.`;
    expect(await byHand(asked.ctx)).toMatchObject({ run_id: null, queued: said });
    expect(await startLineCauseCore(web.ctx, HOST as any, "tasks_1" as any)).toMatchObject({ run_id: null, queued: said });
    for (const { tables } of [asked, web]) {
      expect(tables.workflow_runs).toEqual([]);
      expect(tables.daemon_commands).toEqual([]);
      expect(tables.tasks[0].status).toBe("open");
      expect(tables.tasks[0].workflow_run_id).toBeUndefined();
    }
  });

  test("the flow itself, asked for from a checkout of another repository, takes a machine offering its own, else is refused with why", async () => {
    const onefixFrom = (ctx: any, project_path: string) => (createFromCli as any)._handler(ctx, { api_token: TOKEN, workflow_name: "onefix", task_id: "ct-1", project_path, detach: true, run_on_device: "laptop" });
    const some = await seated([host("tool", TOOL), host("product", PRODUCT)]);
    await onefixFrom(some.ctx, "/srv/growth");
    expect(placed(some.tables)).toEqual([["product", "/code/product"]]);
    const none = await seated([host("tool", TOOL)]);
    await expect(onefixFrom(none.ctx, "/srv/growth")).rejects.toThrow(NONE);
    expect(none.tables.workflow_runs).toEqual([]);
    // Nor does a machine named outright take it in the asking checkout's repository.
    const named = await seated([{ ...host("box", TOOL), cli_version: "9.9.9" }]);
    await expect((createFromCli as any)._handler(named.ctx, { api_token: TOKEN, workflow_name: "onefix", task_id: "ct-1", project_path: "/srv/growth", detach: true, run_on_device: "laptop", place_device: "box", place_origin: TOOL })).rejects.toThrow("asked for from a checkout of github.com/acme/tool");
    expect(named.tables.workflow_runs).toEqual([]);
    // Asked for from a checkout of its own repository, it stays where it was asked for.
    const own = await seated([host("tool", TOOL)]);
    own.tables.devices[0].git_plane.push({ root: "/code/product", origin: PRODUCT, origin_ok: true });
    await onefixFrom(own.ctx, "/code/product");
    expect(own.tables.workflow_runs.map((r) => r.project_path)).toEqual(["/code/product"]);
  });

  test("a role in the flow's own repository keeps its subfolder there", async () => {
    const { ctx, tables } = await seated([host("tool", TOOL)], { ...onefix, repository: normalizeGitOrigin(TOOL)! });
    await sweepCore(ctx, NOW);
    expect(placed(tables)).toEqual([["tool", "/code/tool/growth"]]);
  });

  test("with no live flow, each problem goes to the repository of the flow that serves its source", async () => {
    const serving = { ...onefix, serves: ["judge"] };
    const { ctx, tables } = await seated([host("tool", TOOL), host("product", PRODUCT)], serving, {
      live_flows: [],
      signals: [{ _id: "signals_1", task_id: "tasks_1", source: "Judge", created_at: 1 }],
    });
    tables.tasks.push(task({ _id: "tasks_2", short_id: "ct-2" }));
    await sweepCore(ctx, NOW);
    expect(tables.workflow_runs.map((r) => [r.task_id, r.runner_device]).sort()).toEqual([["tasks_1", "product"], ["tasks_2", "tool"]]);
  });

  // The role's own line (no live flow) starts ct-1, whose judge finding onefix serves, ahead of ct-2, whose flow names no repository.
  const ownLine = async (devices: any[], role: Record<string, any> = {}) => {
    const line = { ...onefix, _id: "workflows_line", slug: "line", name: "line", repository: undefined, ...role };
    const at = await seated(devices, { ...onefix, serves: ["judge"] }, { live_flows: [], signals: [{ _id: "signals_1", task_id: "tasks_1", source: "Judge", created_at: 1 }] });
    at.tables.workflows.push(line);
    at.tables.tasks.push(task({ _id: "tasks_2", short_id: "ct-2", created_at: 2 }), task({ _id: "tasks_3", short_id: "ct-3", created_at: 3 }));
    return at;
  };
  const startedOn = (tables: Record<string, any[]>) => tables.workflow_runs.map((r) => [r.task_id, r.runner_device]);
  const waits = async (at: { ctx: any; tables: Record<string, any[]> }) => (await lineQueueFor(at.ctx, at.tables.org_roles[0], NOW)).items.map((i) => [i.short_id, i.waiting]);
  const slots = (h: any, runs: number) => ({ ...h, line_slots: [{ ...h.line_slots[0], runs }] });

  test("a problem no machine can take uses no place: the next one starts, and each says its own reason", async () => {
    const at = await ownLine([slots(host("tool", TOOL), 1)]);
    expect(await waits(at)).toEqual([["ct-1", NONE], ["ct-2", null], ["ct-3", "1 run working on its machines"]]);
    const swept = await sweepCore(at.ctx, NOW);
    expect(startedOn(at.tables)).toEqual([["tasks_2", "tool"]]);
    expect(swept.skipped_busy).toEqual([ROLE]);
  });

  test("a gap at the role's own repository holds only the problems that need it", async () => {
    const OTHER = normalizeGitOrigin("git@github.com:Acme/Other.git")!;
    const at = await ownLine([slots(host("product", PRODUCT), 1)], { repository: OTHER });
    const gap = `no machine offers ${OTHER} for line runs`;
    expect(await waits(at)).toEqual([["ct-1", null], ["ct-2", gap], ["ct-3", gap]]);
    await sweepCore(at.ctx, NOW);
    expect(startedOn(at.tables)).toEqual([["tasks_1", "product"]]);
  });

  test("a problem that waits for a machine spends none of the role's hands for the day", async () => {
    const at = await ownLine([host("tool", TOOL)]);
    at.tables.org_roles[0].caps = { ...at.tables.org_roles[0].caps, hands_per_day: 1 };
    expect(await waits(at)).toEqual([["ct-1", NONE], ["ct-2", null], ["ct-3", "hands cap reached"]]);
    expect((await sweepCore(at.ctx, NOW)).skipped_capped).toEqual([ROLE]);
    expect(startedOn(at.tables)).toEqual([["tasks_2", "tool"]]);
  });

  test("a shared flow saved in one repository still runs from another", async () => {
    const at = await seated([host("tool", TOOL), host("product", PRODUCT)]);
    for (const [slug, kind] of [["change", "line"], ["review", "segment"]]) {
      const flow = { name: slug, slug, source: `digraph ${slug} { graph [kind="${kind}", takes="task,branch"] }`, nodes: [], edges: [], repository: PRODUCT, library: "switch" as const, save: true };
      await upsertWorkflowFor(at.ctx, HOST as any, flow);
      await (createFromCli as any)._handler(at.ctx, { api_token: TOKEN, workflow_name: slug, task_id: "ct-1", project_path: "/srv/growth", detach: true, run_on_device: "laptop", force: true });
    }
    expect(at.tables.workflow_runs.map((r) => r.project_path)).toEqual(["/srv/growth", "/srv/growth"]);
  });

  test("with no line machine for it anywhere, a flow of the role's own repository runs on the runner's own machine, as before its save", async () => {
    const own = { ...onefix, slug: "line", name: "line", repository: normalizeGitOrigin(TOOL)! };
    const live = { live_flows: [{ _id: "live_flows_1", workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: own._id, on: true, changed_by: HOST, changed_at: 1, created_at: 1 }] };
    for (const extra of [live, { live_flows: [] }]) {
      const swept = await seated([], own, extra);
      expect((await lineQueueFor(swept.ctx, swept.tables.org_roles[0], NOW)).items.map((i) => i.waiting)).toEqual([null]);
      await sweepCore(swept.ctx, NOW);
      const asked = await seated([], own, extra);
      await byHand(asked.ctx);
      const web = await seated([], own, extra);
      await startLineCauseCore(web.ctx, HOST as any, "tasks_1" as any);
      expect([swept, asked, web].map((at) => placed(at.tables))).toEqual([[[undefined, "/srv/growth"]], [[undefined, "/srv/growth"]], [[undefined, "/srv/growth"]]]);
    }
  });

  test("with line machines that offer it but are out, it waits for them, by the sweep and by hand", async () => {
    const own = { ...onefix, repository: normalizeGitOrigin(TOOL)! };
    const asleep = { ...host("tool", TOOL), last_seen: NOW - 3_600_000 };
    const at = await seated([asleep], own);
    const why = "no line machine can run its flow now: tool is offline";
    expect((await liveFlowView(at.ctx, at.tables.live_flows[0], NOW)).waiting).toBe(why);
    expect((await sweepCore(at.ctx, NOW)).started).toEqual([]);
    expect(await byHand(at.ctx)).toMatchObject({ run_id: null, queued: expect.stringContaining(why) });
    expect(at.tables.workflow_runs).toEqual([]);
  });

  test("a run by hand from a folder whose repository only its sessions recorded is held to it too", async () => {
    const at = await seated([host("tool", TOOL)], onefix, { live_flows: [] });
    at.tables.conversations.push({ _id: "conversations_old", user_id: HOST, git_root: "/old/tool", project_path: "/old/tool", git_remote_url: TOOL, updated_at: 1 });
    await expect((createFromCli as any)._handler(at.ctx, { api_token: TOKEN, workflow_name: "onefix", task_id: "ct-1", project_path: "/old/tool", detach: true, run_on_device: "laptop" })).rejects.toThrow(NONE);
  });

  // Claude's sign-in on a machine whose accounts hold none (linePlacement.missingAgentOn).
  const signedOut = (h: any) => ({ ...h, cc_accounts: { profiles: [] } });
  const CLAUDE = [{ id: "build", type: "agent", agent: "claude" }];
  const NO_CLAUDE = "no line machine can run its flow now: product has no Claude sign-in (`claude auth login` there)";

  test("a detached run from a folder no machine or session names a repository for goes to a machine of its flow's, else is refused", async () => {
    const from = (ctx: any, over: Record<string, any> = {}) => (createFromCli as any)._handler(ctx, { api_token: TOKEN, workflow_name: "onefix", task_id: "ct-1", project_path: "/unreported/tool", detach: true, run_on_device: "laptop", ...over });
    // "ghost": the asking machine has no row of its own.
    for (const run_on_device of ["laptop", "ghost"]) {
      const some = await seated([host("tool", TOOL), host("product", PRODUCT)]);
      await from(some.ctx, { run_on_device });
      expect(placed(some.tables)).toEqual([["product", "/code/product"]]);
      const none = await seated([host("tool", TOOL)]);
      await expect(from(none.ctx, { run_on_device })).rejects.toThrow("nothing says which repository /unreported/tool is in");
      expect(none.tables.workflow_runs).toEqual([]);
    }
    // Named outright, the asking machine is held to the same.
    const here = await seated([host("tool", TOOL)]);
    await expect(from(here.ctx, { place_device: "laptop" })).rejects.toThrow("nothing says which repository /unreported/tool is in");
    await from(here.ctx, { place_device: "laptop", place_origin: PRODUCT });
    expect(placed(here.tables)).toEqual([["laptop", "/unreported/tool"]]);
    // A flow that names no repository starts where it was asked for, as before.
    const { repository: _r, ...unnamed } = onefix;
    const free = await seated([host("tool", TOOL)], unnamed);
    await from(free.ctx);
    expect(free.tables.workflow_runs.map((r) => r.project_path)).toEqual(["/unreported/tool"]);
  });

  test("a machine without the sign-in its flow's stations need takes no problem: from the web, the live flow, the role's sweep and its queue", async () => {
    const flow = { ...onefix, serves: ["judge"], nodes: CLAUDE };
    const own = { live_flows: [], signals: [{ _id: "signals_1", task_id: "tasks_1", source: "Judge", created_at: 1 }] };
    for (const extra of [{}, own]) {
      const web = await seated([signedOut(host("product", PRODUCT))], flow, extra);
      expect(await startLineCauseCore(web.ctx, HOST as any, "tasks_1" as any)).toMatchObject({ run_id: null, queued: expect.stringContaining(NO_CLAUDE) });
      const swept = await seated([signedOut(host("product", PRODUCT))], flow, extra);
      expect((await lineQueueFor(swept.ctx, swept.tables.org_roles[0], NOW)).items.map((i) => i.waiting)).toEqual([NO_CLAUDE]);
      expect((await sweepCore(swept.ctx, NOW)).started).toEqual([]);
      expect([...web.tables.workflow_runs, ...swept.tables.workflow_runs]).toEqual([]);
    }
  });

  test("two flows of one repository each take a machine that can start their own agents", async () => {
    // ct-1's flow starts Claude, ct-2's and ct-3's (the role's line) only commands; both are in the product's repository.
    const at = await ownLine([signedOut(host("product", PRODUCT))], { repository: normalizeGitOrigin(PRODUCT)! });
    at.tables.workflows[0].nodes = CLAUDE;
    expect(await waits(at)).toEqual([["ct-1", NO_CLAUDE], ["ct-2", null], ["ct-3", null]]);
    await sweepCore(at.ctx, NOW);
    expect(startedOn(at.tables)).toEqual([["tasks_2", "product"], ["tasks_3", "product"]]);
  });

  test("under a live flow, a member's own stations decide its machine, never the spine's", async () => {
    const member = { ...onefix, _id: "workflows_member", slug: "member", name: "member", serves: ["judge"], source: 'digraph member { graph [extends="onefix"] }' };
    const signals = [{ _id: "signals_1", task_id: "tasks_1", source: "Judge", created_at: 1 }];
    const pass = async (spineNodes: any[], memberNodes: any[]) => {
      const at = await seated([signedOut(host("product", PRODUCT))], { ...onefix, nodes: spineNodes }, { signals });
      at.tables.workflows.push({ ...member, nodes: memberNodes });
      return (await sweepCore(at.ctx, NOW)).started.map((s) => s.place?.device);
    };
    expect(await pass(onefix.nodes, CLAUDE)).toEqual([]);
    expect(await pass(CLAUDE, onefix.nodes)).toEqual(["product"]);
    // The stations are the version's a start pins, not the row's as last pushed.
    const pinned = await seated([signedOut(host("product", PRODUCT))], onefix, { workflow_versions: [{ _id: "workflow_versions_1", workflow_id: onefix._id, at: 1, snapshot: { ...onefix, nodes: CLAUDE } }] });
    expect((await sweepCore(pinned.ctx, NOW)).started).toEqual([]);
  });

  test("a queued run resumes where it was placed, whatever repository its flow names by then", async () => {
    const queuedAt = { status: "failed", current_node_id: "stopped", node_statuses: [{ node_id: "build", status: "completed", completed_at: NOW }, { node_id: "stopped", status: "failed", completed_at: NOW }], resume_queued: { at: "build", by: HOST, since: NOW - 1000 } };
    const recorded = async () => {
      const at = await seated([host("tool", TOOL), host("product", PRODUCT)], { ...onefix });
      await sweepCore(at.ctx, NOW);
      expect(at.tables.workflow_runs[0].flow_repository).toBe(normalizeGitOrigin(PRODUCT)!);
      Object.assign(at.tables.workflow_runs[0], queuedAt);
      return at;
    };
    // A run from before the record: its machine's own checkout says where it stands.
    const before = async () => {
      const at = await recorded();
      delete at.tables.workflow_runs[0].flow_repository;
      return at;
    };
    for (const [start, now] of [[recorded, normalizeGitOrigin(TOOL)], [recorded, undefined], [before, normalizeGitOrigin(TOOL)]] as const) {
      const at = await start();
      at.tables.workflows[0].repository = now;
      expect((await sweepCore(at.ctx, NOW)).resumed).toEqual([{ run_id: at.tables.workflow_runs[0]._id, device: "product" }]);
      expect(at.tables.workflow_runs[0]).toMatchObject({ status: "running", runner_device: "product", project_path: "/code/product" });
    }
    // Its own machine full, it waits, though the machines of the flow's new repository are free.
    const full = await recorded();
    full.tables.workflows[0].repository = normalizeGitOrigin(TOOL)!;
    full.tables.devices.find((d) => d.device_id === "product").line_slots[0].runs = 0;
    expect((await sweepCore(full.ctx, NOW)).resumed).toEqual([]);
  });
});
