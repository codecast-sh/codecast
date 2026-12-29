import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { CAUSE_WINDOW, LINE_CARD_GATE_NODE, MAX_STARTS_PER_SWEEP, lineCandidates, lineQueueFor, planSweep, startPlanned, sweepCore } from "./orgLine";
import { LINE_RUNS_PER_RUNNER, claimSlot, lineLoadFor } from "./lib/lineLoad";
import { HEAD_OF_PEOPLE_HANDLE } from "@codecast/shared/contracts/orgLead";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { HOST, MATE, ROLE, STANDING, NOW, TODAY, TEAM, task, fixtures, libraryFlow } from "./orgLine.testkit";

// the-line.md LE6: which causes the line admits, in what order, and on which runner.

describe("orgLine admission (LE6)", () => {
  // A cause the signal door opened and ground marked ready (LE4, LE5).
  const cause = (over: Record<string, any> = {}) =>
    task({ assignee: undefined, source: "signal", readiness: "ready", goal_ref: "in-1:retention", cause: { signal_count: 1, first_seen: 1, last_seen: 1, fingerprints: ["f"] }, ...over });
  const initiatives = [
    { _id: "initiatives_p0", short_id: "in-1", title: "Retention", priority: "p0", status: "active", workspace: `team:${TEAM}`, team_id: TEAM, project_ids: [] },
    { _id: "initiatives_p3", short_id: "in-2", title: "Polish", priority: "p3", status: "active", workspace: `team:${TEAM}`, team_id: TEAM, project_ids: [] },
    // Same short id shape in another workspace: never read for this team.
    { _id: "initiatives_other", short_id: "in-9", title: "Elsewhere", priority: "p0", status: "active", workspace: "team:teams_other", team_id: "teams_other", project_ids: [] },
  ];
  const caps = (over: Record<string, any> = {}) => ({ caps: { hands_per_day: 10, wakes_per_day: 10, tokens_per_day: 1_000_000, line_on: true, ...over } });
  // A pending card at the card gate of a run the role started.
  const card = (n: number, over: Record<string, any> = {}) => ({
    _id: `session_decisions_${n}`, conversation_id: STANDING, session_id: "standing", user_id: HOST, question: "Ship it?", options: [], blocking: true, status: "pending",
    workflow_run_id: `workflow_runs_card${n}`, gate_node_id: LINE_CARD_GATE_NODE, created_at: NOW, ...over,
  });
  const cardRun = (n: number, over: Record<string, any> = {}) => ({ _id: `workflow_runs_card${n}`, user_id: HOST, status: "paused", org_role_id: ROLE, spawner_conversation_id: STANDING, task_id: `tasks_card${n}`, node_statuses: [], ...over });
  // A line run working now on the runner's machine.
  const workRun = (n: number, over: Record<string, any> = {}) => ({ _id: `workflow_runs_w${n}`, user_id: HOST, status: "running", org_role_id: ROLE, task_id: `tasks_w${n}`, node_statuses: [], ...over });
  const working = (count: number, over: Record<string, any> = {}) => Array.from({ length: count }, (_, n) => workRun(n, over));
  const causes = (count: number) => Array.from({ length: count }, (_, n) => cause({ _id: `tasks_c${n}`, short_id: `ct-c${n}`, created_at: NOW - 10_000 + n }));
  const busy = `${LINE_RUNS_PER_RUNNER} runs working on its machine`;

  test("candidates rank by scored value, then findings, then age; an unscored problem ranks as 50; unready, ungrounded, goal-less and someone else's causes stay out", async () => {
    const scored = (score: number, signal_count = 1) => ({ signal_count, first_seen: 1, last_seen: 1, fingerprints: ["f"], scored: { score, harm: 3, reach: 3, fixability: 3, reason: "r", root_cause: "c", at: 1, version: "1" } });
    const { ctx, tables } = fixtures({
      role: caps(),
      extra: {
        initiatives,
        tasks: [
          task({ _id: "tasks_assigned", short_id: "ct-1", created_at: NOW - 9000 }),
          cause({ _id: "tasks_90", short_id: "ct-2", cause: scored(90) }),
          cause({ _id: "tasks_70_loud", short_id: "ct-3", goal_ref: "in-2", cause: scored(70, 9), created_at: NOW - 100 }),
          cause({ _id: "tasks_70_old", short_id: "ct-4", cause: scored(70, 2), created_at: NOW - 8000 }),
          cause({ _id: "tasks_70_new", short_id: "ct-5", cause: scored(70, 2), created_at: NOW - 50 }),
          cause({ _id: "tasks_20_urgent", short_id: "ct-6", priority: "urgent", cause: scored(20, 30) }),
          cause({ _id: "tasks_unscored", short_id: "ct-7", cause: { signal_count: 3, first_seen: 1, last_seen: 1, fingerprints: ["f"] } }),
          cause({ _id: "tasks_not_ready", short_id: "ct-8", readiness: "needs_context", cause: scored(99) }),
          cause({ _id: "tasks_ungrounded", short_id: "ct-9", goal_ref: undefined, cause: scored(99) }),
          cause({ _id: "tasks_persons", short_id: "ct-10", assignee: MATE, cause: scored(99) }),
          cause({ _id: "tasks_running", short_id: "ct-11", workflow_run_id: "workflow_runs_x", cause: scored(99) }),
          // Ground parks a cause that serves no goal, so admitting it would only park it again (ct-57552: six parks).
          cause({ _id: "tasks_no_goal", short_id: "ct-12", goal_ref: "none", cause: scored(99, 40) }),
        ],
      },
    });
    // The goal and the task's own priority do not weigh: an urgent problem on
    // the p0 goal scored 20 starts after an unscored one (50), one on the p3
    // goal with more findings starts before its p0 peers, and the
    // assigned task with no cause ranks as unscored, behind it on findings.
    const order = ["tasks_90", "tasks_70_loud", "tasks_70_old", "tasks_70_new", "tasks_unscored", "tasks_assigned", "tasks_20_urgent"];
    expect((await lineCandidates(ctx, tables.org_roles[0])).map((t) => t._id)).toEqual(order);
    const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(q.items.map((i) => i.priority)).toEqual([90, 70, 70, 70, 50, 50, 20]);
    const res = await sweepCore(ctx, NOW);
    expect(res.started.map((s) => s.task_id)).toEqual(order.slice(0, LINE_RUNS_PER_RUNNER));
  });

  test("a cause grounding held on a fact is its lead role's ask, never a candidate; one parked for more findings asks nobody", async () => {
    const { ctx, tables } = fixtures({
      extra: {
        initiatives,
        tasks: [
          cause({ _id: "tasks_ready" }),
          cause({ _id: "tasks_q", short_id: "ct-7", title: "Rep left?", readiness: "needs_context", readiness_note: "Has Quinn left, or is Riley wrong?", cause: { signal_count: 3, first_seen: 1, last_seen: 1, fingerprints: ["f"] }, created_at: NOW - 5000 }),
          cause({ _id: "tasks_wait", readiness: "needs_context", readiness_note: "One case so far, so it waits for more findings." }),
          cause({ _id: "tasks_running", readiness: "needs_context", readiness_note: "Which?", workflow_run_id: "workflow_runs_x" }),
          cause({ _id: "tasks_other", readiness: "needs_context", readiness_note: "Which?", project_id: "projects_elsewhere" }),
        ],
      },
    });
    const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(q.items.map((i) => i.task_id)).toEqual(["tasks_ready"]);
    expect(q.asks).toEqual([{ task_id: "tasks_q", short_id: "ct-7", title: "Rep left?", note: "Has Quinn left, or is Riley wrong?", findings: 3 }]);
  });

  test("decisions waiting for an answer hold nothing: a line with many open cards starts its next cause", async () => {
    const open = [1, 2, 3, 4, 5, 6, 7].map((n) => card(n));
    const { ctx, tables } = fixtures({
      role: caps({ cards: 2 }),
      extra: { initiatives, tasks: [cause({ _id: "tasks_p0" })], workflow_runs: [1, 2, 3, 4, 5, 6, 7].map((n) => cardRun(n)), session_decisions: open },
    });
    const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(q).toMatchObject({ working: 0, runs_cap: LINE_RUNS_PER_RUNNER, waiting: null });
    expect(q.items.map((i) => i.waiting)).toEqual([null]);
    const res = await sweepCore(ctx, NOW);
    expect(res.started.map((s) => s.task_id)).toEqual(["tasks_p0"]);
    expect(res.skipped_busy).toEqual([]);
  });

  test("runs working on the runner's machine hold at the cap, a role's taskless run among them; paused, waiting on a person, finished or another workflow's runs do not count", async () => {
    const { ctx, tables } = fixtures({
      role: caps({ hands_per_day: 50 }),
      extra: {
        initiatives,
        tasks: [cause({ _id: "tasks_p0" })],
        workflow_runs: [
          ...working(LINE_RUNS_PER_RUNNER - 2),
          workRun(90, { status: "pending" }),
          // A judge diagnosis the role started: no task, still a session on the machine.
          workRun(95, { task_id: undefined }),
          cardRun(1),
          workRun(91, { status: "running" }),
          workRun(92, { status: "completed" }),
          workRun(93, { status: "failed" }),
          // The standing session ran some other workflow with no task.
          workRun(94, { task_id: undefined, org_role_id: undefined, spawner_conversation_id: STANDING }),
        ],
        // Run 91 is running but blocked on a person's answer at a gate other than the card.
        session_decisions: [card(1), card(91, { workflow_run_id: "workflow_runs_w91", gate_node_id: "plan" })],
      },
    });
    const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(q).toMatchObject({ working: LINE_RUNS_PER_RUNNER, runs_cap: LINE_RUNS_PER_RUNNER, waiting: busy });
    expect(q.items.map((i) => i.waiting)).toEqual([busy]);
    const res = await sweepCore(ctx, NOW);
    expect(res.started).toHaveLength(0);
    expect(res.skipped_busy).toEqual([ROLE]);
    expect(tables.tasks.find((t) => t._id === "tasks_p0")!.status).toBe("open");

    // A run reaching its card pauses there and frees its slot.
    tables.workflow_runs.find((r) => r._id === "workflow_runs_w0")!.status = "paused";
    const next = await sweepCore(ctx, NOW + 120_000);
    expect(next.started.map((s) => s.task_id)).toEqual(["tasks_p0"]);
  });

  test("the cap is per runner: every line role on the same machine shares it, another person's machine does not", async () => {
    const OTHER = "org_roles_ops";
    const OTHER_STANDING = "conversations_ops";
    const mateRole = "org_roles_mate";
    const base = fixtures();
    const growth = base.tables.org_roles[0];
    const role = (id: string, handle: string, anchor: string) => ({ ...growth, _id: id, short_id: `or-${handle}`, handle, name: handle, anchor_id: anchor, scope: { project_ids: [], plan_ids: [] } });
    const { ctx, tables } = fixtures({
      role: caps({ hands_per_day: 50 }),
      extra: {
        initiatives,
        tasks: [cause({ _id: "tasks_p0" })],
        org_roles: [{ ...growth, ...caps({ hands_per_day: 50 }) }, role(OTHER, "ops", "anchors_ops"), role(mateRole, "mate", "anchors_mate")],
        anchors: [
          ...base.tables.anchors,
          { _id: "anchors_ops", team_id: TEAM, bot_user_id: "users_bot", host_user_id: HOST, conversation_id: OTHER_STANDING },
          { _id: "anchors_mate", team_id: TEAM, bot_user_id: "users_bot", host_user_id: HOST, conversation_id: "conversations_mate" },
        ],
        conversations: [
          ...base.tables.conversations,
          { ...base.tables.conversations[0], _id: OTHER_STANDING, session_id: "ops", standing_role_id: OTHER, anchor_id: "anchors_ops" },
          // Seated by HOST, pulled onto MATE's machine.
          { ...base.tables.conversations[0], _id: "conversations_mate", session_id: "mate", user_id: MATE, standing_role_id: mateRole, anchor_id: "anchors_mate" },
        ],
        workflow_runs: [...working(2), ...working(LINE_RUNS_PER_RUNNER, { org_role_id: mateRole, user_id: MATE }).map((r, n) => ({ ...r, _id: `workflow_runs_m${n}` }))],
      },
    });
    expect((await lineQueueFor(ctx, tables.org_roles[0], NOW)).working).toBe(2);
    // The ops role, on the same machine, fills the rest.
    tables.workflow_runs.push(...working(LINE_RUNS_PER_RUNNER - 2, { org_role_id: OTHER }).map((r, n) => ({ ...r, _id: `workflow_runs_o${n}` })));
    expect((await lineQueueFor(ctx, tables.org_roles[0], NOW)).waiting).toBe(busy);
    expect((await sweepCore(ctx, NOW)).skipped_busy).toEqual([ROLE]);
  });

  test("a started run holds its slot: a sweep starts at most MAX_STARTS_PER_SWEEP, the next fills the cap, then nothing until one finishes", async () => {
    const { ctx, tables } = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: causes(LINE_RUNS_PER_RUNNER + 3) } });
    const before = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(before.items.map((i) => i.waiting)).toEqual([...Array(LINE_RUNS_PER_RUNNER).fill(null), busy, busy, busy]);
    const first = Math.min(MAX_STARTS_PER_SWEEP, LINE_RUNS_PER_RUNNER);
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(first);
    expect((await sweepCore(ctx, NOW + 120_000)).started).toHaveLength(LINE_RUNS_PER_RUNNER - first);
    const third = await sweepCore(ctx, NOW + 240_000);
    expect(third.started).toHaveLength(0);
    expect(third.skipped_busy).toEqual([ROLE]);
    expect(await lineQueueFor(ctx, tables.org_roles[0], NOW)).toMatchObject({ working: LINE_RUNS_PER_RUNNER, waiting: busy });
    tables.workflow_runs[0].status = "completed";
    expect((await sweepCore(ctx, NOW + 360_000)).started).toHaveLength(1);
  });

  test("a dry pass decides like a real one and starts nothing", async () => {
    const { ctx, tables } = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: causes(MAX_STARTS_PER_SWEEP + 2) } });
    const dry = await sweepCore(ctx, NOW, { dry: true });
    expect(tables.workflow_runs).toHaveLength(0);
    expect(tables.tasks.every((t) => t.status === "open")).toBe(true);
    const real = await sweepCore(ctx, NOW);
    expect(real.started.map((s) => s.task_id)).toEqual(dry.started.map((s) => s.task_id));
  });

  test("a pass reads a window of the backlog, oldest first, and a limit stops the reads at the limit", async () => {
    const { ctx, tables } = fixtures({ role: caps({ hands_per_day: 1000 }), extra: { initiatives, tasks: causes(CAUSE_WINDOW + 30) } });
    const role = tables.org_roles[0];
    expect((await lineCandidates(ctx, role)).length).toBe(CAUSE_WINDOW);
    expect((await lineCandidates(ctx, role, 3)).map((t) => t._id)).toEqual(["tasks_c0", "tasks_c1", "tasks_c2"]);
    // The newest causes come into the window as the oldest start.
    for (const t of tables.tasks.slice(0, 30)) t.status = "in_progress";
    expect((await lineCandidates(ctx, role)).map((t) => t._id)).toContain(`tasks_c${CAUSE_WINDOW + 29}`);
  });

  test("a role at its limit reads one candidate to say why it waits, and starts none", async () => {
    const { ctx } = fixtures({ role: caps({ hands_per_day: 50 }), extra: { initiatives, tasks: causes(3), workflow_runs: working(LINE_RUNS_PER_RUNNER) } });
    const res = await sweepCore(ctx, NOW);
    expect(res).toMatchObject({ started: [], skipped_busy: [ROLE], skipped_capped: [] });
    // With nothing queued, a full machine reports nothing.
    const idle = fixtures({ role: caps({ hands_per_day: 50 }), extra: { initiatives, tasks: [], workflow_runs: working(LINE_RUNS_PER_RUNNER) } });
    expect(await sweepCore(idle.ctx, NOW)).toMatchObject({ started: [], skipped_busy: [] });
  });

  describe("a pool of machines that offer the role's checkout", () => {
    // The starts here read the real clock, and the fixtures' NOW was taken when
    // orgLine.testkit first loaded, which in one bun process over the whole
    // suite can be minutes earlier: past the 2 minute window the hosts'
    // last_seen: NOW would read as offline. Run them at NOW.
    beforeEach(() => setSystemTime(new Date(NOW)));
    afterEach(() => setSystemTime());
    const ORIGIN = normalizeGitOrigin("git@github.com:Acme/Growth.git")!;
    // The laptop holds the role's folder (/srv/growth) inside the repository at /srv.
    const laptop = { _id: "devices_laptop", user_id: HOST, device_id: "dev-laptop", last_seen: NOW, git_plane: [{ root: "/srv", origin: "git@github.com:Acme/Growth.git", origin_ok: true }] };
    const host = (id: string, runs: number, over: Record<string, any> = {}) => ({ _id: `devices_${id}`, user_id: HOST, device_id: id, last_seen: NOW, line_slots: [{ root: `/home/ubuntu/${id}`, origin: ORIGIN, runs }], ...over });

    test("a pass reads each pool machine's runs once for every key that names it, and counts its claims without reading again", async () => {
      // Nov 21: `cast flow show` built a load per role folder and per flow agents, each reading every run on the
      // same five machines and their tasks, and hit the 100 MB read cap at ~200 running runs.
      const { ctx, tables } = fixtures({
        role: caps(),
        extra: { devices: [laptop, host("h1", 4), host("h2", 4)], workflow_runs: working(3, { runner_device: "h1", project_path: "/home/ubuntu/h1/growth" }) },
      });
      const role = tables.org_roles[0];
      let runReads = 0;
      const query = ctx.db.query.bind(ctx.db);
      (ctx.db as any).query = (table: string) => (table === "workflow_runs" && runReads++, query(table));
      const loads = new Map();
      const first = await lineLoadFor(ctx, role, NOW, loads);
      expect(first.pool?.slots.map((sl) => [sl.device, sl.working])).toEqual([["h1", 3], ["h2", 0]]);
      const afterFirst = runReads;
      const second = await lineLoadFor(ctx, role, NOW, loads, undefined, { needs: ["claude"] });
      expect(second).not.toBe(first);
      expect(second.pool?.slots.map((sl) => [sl.device, sl.working])).toEqual([["h1", 3], ["h2", 0]]);
      expect(runReads).toBe(afterFirst);
      // A claim lands on h2. The pass inserts no run while it plans, so the next key sees the claim through the
      // shared count, reading neither machine again (a re-read per claim put `cast flow show` over the cap).
      expect(claimSlot(second)?.device).toBe("h2");
      const third = await lineLoadFor(ctx, role, NOW, loads, undefined, ["codex"]);
      expect(third.pool?.slots.map((sl) => [sl.device, sl.working])).toEqual([["h1", 3], ["h2", 1]]);
      expect(runReads).toBe(afterFirst);
    });

    test("each run goes to the host with the most free slots, in that host's checkout, until the pool is full", async () => {
      const { ctx, tables } = fixtures({
        role: caps({ hands_per_day: 100 }),
        extra: {
          initiatives,
          tasks: causes(8),
          devices: [laptop, host("h1", 2), host("h2", 3), host("h3", 5, { last_seen: NOW - 3_600_000 })],
          // The laptop's own runs fill its cap, and hold nothing on the pool.
          workflow_runs: working(LINE_RUNS_PER_RUNNER, { runner_device: "dev-laptop" }),
        },
      });
      const res = await sweepCore(ctx, NOW);
      expect(res.started).toHaveLength(5);
      expect(res.skipped_busy).toEqual([ROLE]);
      const placed = tables.workflow_runs.filter((r) => r.runner_device && r.runner_device !== "dev-laptop");
      expect(placed.map((r) => r.runner_device).sort()).toEqual(["h1", "h1", "h2", "h2", "h2"]);
      expect(placed.find((r) => r.runner_device === "h2")!.project_path).toBe("/home/ubuntu/h2/growth");
      expect(tables.daemon_commands.map((c) => c.target_device_id).sort()).toEqual(["h1", "h1", "h2", "h2", "h2"]);
      expect(await lineQueueFor(ctx, tables.org_roles[0], NOW)).toMatchObject({ working: 5, runs_cap: 5, waiting: "5 runs working on its machines" });
      // A run that pauses at its card frees its host's slot.
      placed.find((r) => r.runner_device === "h1")!.status = "paused";
      // Within the hosts' heartbeat window.
      const next = await sweepCore(ctx, NOW + 60_000);
      expect(next.started).toHaveLength(1);
      expect(tables.daemon_commands.at(-1)!.target_device_id).toBe("h1");
    });

    test("a host an operator holds out of the line takes no new run and no queued resume, whatever its slots say, until the hold is released", async () => {
      // Oct 27: Cam's union-shared box had no Codex for the Review hand, so every run that reached Review there failed.
      const held = { why: "no Codex for Review (ct-74380)", at: NOW - 1_000 };
      const queuedThere = { _id: "workflow_runs_q1", user_id: HOST, status: "failed", org_role_id: ROLE, task_id: "tasks_q1", runner_device: "h1", project_path: "/home/ubuntu/h1/growth", current_node_id: "review", fail_reason: "hand could not start", node_statuses: [{ node_id: "review", status: "failed" }], resume_queued: { at: "review", by: HOST, since: NOW - 2_000 } };
      const { ctx, tables } = fixtures({
        role: caps({ hands_per_day: 100 }),
        extra: { initiatives, tasks: [...causes(4), cause({ _id: "tasks_q1", short_id: "ct-q1", status: "in_review" })], devices: [laptop, host("h1", 3, { line_hold: held }), host("h2", 2)], workflow_runs: [queuedThere] },
      });
      const res = await sweepCore(ctx, NOW);
      expect(res.resumed ?? []).toEqual([]);
      expect(res.started.map((s) => s.place?.device)).toEqual(["h2", "h2"]);
      expect(tables.workflow_runs.find((r) => r._id === "workflow_runs_q1")!.status).toBe("failed");
      // Released: the queued run goes back on its own host ahead of new starts there.
      delete (tables.devices.find((d) => d.device_id === "h1") as any).line_hold;
      const next = await sweepCore(ctx, NOW + 60_000);
      expect(next.resumed).toEqual([{ run_id: "workflow_runs_q1", device: "h1" }]);
    });

    test("a held live flow still resumes a queued run, since a hold is for the flow's new runs; a flow switched off resumes nothing", async () => {
      // Oct 29: a Prove hand held Union's flow for two days on a spent eval wallet, and the approved work queued to
      // resume waited behind it along with every new problem.
      const queuedRun = { _id: "workflow_runs_q1", user_id: HOST, status: "failed", org_role_id: ROLE, task_id: "tasks_q1", runner_device: "h1", project_path: "/home/ubuntu/h1/growth", current_node_id: "card_write", fail_reason: "card_write is waiting on a person", node_statuses: [{ node_id: "card_write", status: "failed" }], resume_queued: { at: "eval", by: HOST, since: NOW - 2_000 } };
      const flow = (over: Record<string, any>) => ({ _id: "live_flows_1", workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: "workflows_spine", on: true, changed_by: HOST, changed_at: 1, created_at: 1, ...over });
      const setup = (over: Record<string, any>) =>
        fixtures({
          role: caps({ hands_per_day: 100 }),
          extra: { initiatives, tasks: [...causes(2), cause({ _id: "tasks_q1", short_id: "ct-q1", status: "in_review" })], devices: [laptop, host("h1", 2)], workflow_runs: [{ ...queuedRun }], live_flows: [flow(over)] },
        });
      const held = setup({ hold: { why: "eval_proofs spent", until: NOW + 3_600_000, by: "jx7hand", at: NOW - 60_000 } });
      const res = await sweepCore(held.ctx, NOW);
      expect(res.resumed).toEqual([{ run_id: "workflow_runs_q1", device: "h1" }]);
      expect(res.started).toEqual([]);
      expect(held.tables.workflow_runs.find((r) => r._id === "workflow_runs_q1")).toMatchObject({ status: "running", current_node_id: "eval" });
      const off = setup({ on: false });
      expect((await sweepCore(off.ctx, NOW)).resumed ?? []).toEqual([]);
      expect(off.tables.workflow_runs.find((r) => r._id === "workflow_runs_q1")!.status).toBe("failed");
    });

    test("a failed run queued to resume goes back on its own host once that host has a slot, ahead of new starts", async () => {
      const queued = (id: string, device: string, since: number) => ({
        _id: `workflow_runs_${id}`, user_id: HOST, status: "failed", org_role_id: ROLE, task_id: `tasks_${id}`, runner_device: device,
        project_path: `/home/ubuntu/${device}/growth`, current_node_id: "build", fail_reason: "max_visits=3 exceeded on build", node_statuses: [{ node_id: "build", status: "failed" }],
        resume_queued: { at: "build", by: HOST, since },
      });
      const { ctx, tables } = fixtures({
        role: caps({ hands_per_day: 100 }),
        extra: {
          initiatives,
          tasks: [...causes(3), cause({ _id: "tasks_q1", short_id: "ct-q1", status: "in_review", execution_status: "blocked" }), cause({ _id: "tasks_q2", short_id: "ct-q2", status: "in_review" })],
          devices: [laptop, host("h1", 2), host("h2", 1)],
          workflow_runs: [queued("q2", "h2", NOW - 1_000), queued("q1", "h1", NOW - 2_000), ...working(1, { runner_device: "h2", project_path: "/home/ubuntu/h2/growth" })],
        },
      });
      const res = await sweepCore(ctx, NOW);
      // h2 is full, so its queued run waits; h1 resumes its own first and starts one new problem with the slot left.
      expect(res.resumed).toEqual([{ run_id: "workflow_runs_q1", device: "h1" }]);
      expect(res.started.map((s) => s.place?.device)).toEqual(["h1"]);
      const q1 = tables.workflow_runs.find((r) => r._id === "workflow_runs_q1")!;
      expect(q1).toMatchObject({ status: "running", current_node_id: "build", visits_reset_at: NOW });
      expect(q1.resume_queued).toBeUndefined();
      expect(tables.tasks.find((t) => t._id === "tasks_q1")!.execution_status).toBeUndefined();
      expect(tables.workflow_runs.find((r) => r._id === "workflow_runs_q2")!.status).toBe("failed");
      // h2's run finishes: its queued run resumes there before anything new starts on it.
      tables.workflow_runs.find((r) => r._id === "workflow_runs_w0")!.status = "completed";
      const next = await sweepCore(ctx, NOW + 60_000);
      expect(next.resumed).toEqual([{ run_id: "workflow_runs_q2", device: "h2" }]);
      expect(next.started.filter((s) => s.place?.device === "h2")).toEqual([]);
      expect(tables.daemon_commands.filter((c) => c.target_device_id === "h2")).toHaveLength(1);
    });

    test("a run a person started by hand, outside the role's line, queued to resume, goes back on its own host once that host has a slot", async () => {
      // Nov 13: ct-57876's run, started by hand for the Calling lead, was queued to resume on its host; the sweep
      // passed it over every time for want of a role, and it waited with nothing to say why.
      const byHand = {
        _id: "workflow_runs_hand", user_id: HOST, status: "failed", task_id: "tasks_hand", runner_device: "h2", project_path: "/home/ubuntu/h2/growth",
        workspace: `team:${TEAM}`, team_id: TEAM, current_node_id: "queue", fail_reason: "Stopped: the problem was closed by a person",
        node_statuses: [{ node_id: "triage", status: "completed" }, { node_id: "queue", status: "running" }], resume_queued: { at: "queue", by: HOST, since: NOW - 1_000 },
      };
      const { ctx, tables } = fixtures({
        role: caps({ hands_per_day: 100 }),
        extra: {
          initiatives,
          tasks: [...causes(2), cause({ _id: "tasks_hand", short_id: "ct-hand", status: "open" })],
          devices: [laptop, host("h1", 2), host("h2", 1)],
          workflow_runs: [{ ...byHand }, ...working(1, { runner_device: "h2", project_path: "/home/ubuntu/h2/growth" })],
        },
      });
      // h2 is full: the run waits for its own host, and new problems go to h1.
      const res = await sweepCore(ctx, NOW);
      expect(res.resumed ?? []).toEqual([]);
      expect(res.started.map((s) => s.place?.device)).toEqual(["h1", "h1"]);
      expect(tables.workflow_runs.find((r) => r._id === "workflow_runs_hand")!.status).toBe("failed");
      // h2's run finishes: the run started by hand resumes there, at the station it was queued for.
      tables.workflow_runs.find((r) => r._id === "workflow_runs_w0")!.status = "completed";
      const next = await sweepCore(ctx, NOW + 60_000);
      expect(next.resumed).toEqual([{ run_id: "workflow_runs_hand", device: "h2" }]);
      expect(tables.workflow_runs.find((r) => r._id === "workflow_runs_hand")).toMatchObject({ status: "running", current_node_id: "queue" });
      expect(tables.daemon_commands.filter((c) => c.target_device_id === "h2")).toHaveLength(1);
    });

    test("a planned start checks again what moved since the plan: the task, the role's hands, the host's slot", async () => {
      const { ctx, tables } = fixtures({
        role: caps({ hands_per_day: 100 }),
        extra: { initiatives, tasks: causes(4), devices: [laptop, host("h1", 2)] },
      });
      // A role whose line names a retired flow (Quick) is never planned, so it takes no start from the roles after it.
      tables.org_roles[0].line_workflow_slug = "quick-change";
      expect((await planSweep(ctx, NOW)).started).toEqual([]);
      delete tables.org_roles[0].line_workflow_slug;
      const plan = await planSweep(ctx, NOW);
      expect(plan.started.map((s) => s.place?.device)).toEqual(["h1", "h1"]);
      expect(tables.workflow_runs).toHaveLength(0);
      // The first cause started some other way since the plan: its start is dropped.
      tables.tasks.find((t) => t._id === plan.started[0].task_id)!.status = "in_progress";
      expect(await startPlanned(ctx, plan.started[0], NOW)).toBeNull();
      // Another start took the host's last slots meanwhile.
      tables.workflow_runs.push(...working(2, { runner_device: "h1" }).map((r, n) => ({ ...r, _id: `workflow_runs_h${n}` })));
      expect(await startPlanned(ctx, plan.started[1], NOW)).toBeNull();
      tables.workflow_runs.length = 0;
      // A role whose line names a retired flow (Quick) starts nothing.
      tables.org_roles[0].line_workflow_slug = "quick-change";
      expect(await startPlanned(ctx, plan.started[1], NOW)).toBeNull();
      delete tables.org_roles[0].line_workflow_slug;
      expect(await startPlanned(ctx, plan.started[1], NOW)).toBeTruthy();
      expect(tables.workflow_runs[0]).toMatchObject({ runner_device: "h1", project_path: "/home/ubuntu/h1/growth" });
      // A role out of hands starts nothing, whatever the plan said.
      tables.org_roles[0].caps = { ...tables.org_roles[0].caps, hands_per_day: 1 };
      const next = { role_id: plan.started[1].role_id, task_id: "tasks_c2" };
      expect(await startPlanned(ctx, next, NOW)).toBeNull();
    });

    // A failed problem started again by hand (cast workflow run --task --detach, Start a fix): the sweep's admission, never the asking machine.
    const failed = (n: number) => cause({ _id: `tasks_c${n}`, short_id: `ct-c${n}`, status: "in_progress", execution_status: "blocked", execution_concerns: "Dissolve killed it", workflow_run_id: `workflow_runs_dead${n}`, created_at: NOW - 10_000 + n });
    const dead = (n: number) => ({ _id: `workflow_runs_dead${n}`, user_id: HOST, status: "failed", org_role_id: ROLE, task_id: `tasks_c${n}`, runner_device: "dev-laptop", node_statuses: [] });
    const TOKEN = "pool-token";
    const handStart = async (devices: any[], runs: any[] = []) => {
      const { hashToken } = await import("./apiTokens");
      const f = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: [failed(0), failed(1)], devices, workflow_runs: [dead(0), dead(1), ...runs], api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }] } });
      const { createFromCli } = await import("./workflow_runs");
      const run = (short: string) => (createFromCli as any)._handler(f.ctx, { api_token: TOKEN, workflow_name: "line", task_id: short, project_path: "/Users/me/growth", detach: true, run_on_device: "dev-laptop" });
      return { ...f, run };
    };

    test("a detached run started by hand goes to the pool host with the most free slots, in its checkout", async () => {
      const { tables, run } = await handStart([laptop, host("h1", 1), host("h2", 2)]);
      const out = await run("ct-c0");
      expect(out).toMatchObject({ runner_device: "h2" });
      const started = tables.workflow_runs.find((r) => r._id === out.run_id)!;
      expect(started).toMatchObject({ runner_device: "h2", project_path: "/home/ubuntu/h2/growth", org_role_id: ROLE, task_id: "tasks_c0" });
      expect(tables.daemon_commands.at(-1)!.target_device_id).toBe("h2");
      expect(tables.tasks.find((t) => t._id === "tasks_c0")).toMatchObject({ status: "in_progress", workflow_run_id: out.run_id });
    });

    test("with the pool full, a run started by hand starts nothing and the problem waits in the queue for the sweep", async () => {
      const { ctx, tables, run } = await handStart([laptop, host("h1", 1)], working(1, { runner_device: "h1" }));
      const out = await run("ct-c0");
      expect(out.run_id).toBeNull();
      expect(out.queued).toBe("1 run is working on @growth's machines, so ct-c0 is back in the line's queue; @growth's sweep starts it in rank order when a run finishes.");
      expect(tables.workflow_runs.filter((r) => r.task_id === "tasks_c0")).toHaveLength(1);
      expect(tables.daemon_commands).toHaveLength(0);
      const t = tables.tasks.find((r) => r._id === "tasks_c0")!;
      expect([t.status, t.workflow_run_id, t.execution_status, t.execution_concerns]).toEqual(["open", undefined, undefined, undefined]);
      // The pool frees up: the sweep starts it on the host.
      tables.workflow_runs.find((r) => r._id === "workflow_runs_w0")!.status = "completed";
      const next = await sweepCore(ctx, NOW);
      expect(next.started).toEqual([expect.objectContaining({ task_id: "tasks_c0", place: { device: "h1", user: HOST, project_path: "/home/ubuntu/h1/growth" } })]);
    });

    // cast flow run --device (ct-98920): a machine named outright takes the whole run, in its checkout, past the pool.
    test("a run placed on a named machine goes there with its change, never to the pool; an offline one is refused", async () => {
      const { tables, ctx } = await handStart([laptop, host("h1", 1), host("box", 0, { cli_version: "1.1.255", git_plane: [{ root: "/home/me/growth", origin: "https://github.com/acme/growth", origin_ok: true }], line_slots: [] })]);
      const { createFromCli } = await import("./workflow_runs");
      const change = { source: "session", branch: "codecast/line-ct-c0", worktree: "line-ct-c0", tip: "abc", base: "abc", paths: ["a.ts"], shared: [], held: [], pushed: true };
      const placed = (device: string) => (createFromCli as any)._handler(ctx, { api_token: TOKEN, workflow_name: "line", task_id: "ct-c0", project_path: "/Users/me/growth", detach: true, run_on_device: "dev-laptop", place_device: device, place_origin: "git@github.com:Acme/Growth.git", placed_change: change });
      const out = await placed("box");
      expect(out).toMatchObject({ runner_device: "box", project_path: "/home/me/growth" });
      expect(tables.workflow_runs.find((r) => r._id === out.run_id)).toMatchObject({ runner_device: "box", project_path: "/home/me/growth", placed_change: change });
      expect(tables.daemon_commands.at(-1)!.target_device_id).toBe("box");
      tables.devices.find((d: any) => d.device_id === "box")!.last_seen = NOW - 60 * 60_000;
      await expect(placed("box")).rejects.toThrow(/ct-c1|ct-c0 did not start: .* is offline/);
      await expect(placed("someone-elses")).rejects.toThrow(/not one of your machines/);
    });

    test("Start a fix on the web takes the same admission", async () => {
      const { startLineCauseCore } = await import("./lineCause");
      const free = await handStart([laptop, host("h1", 1)]);
      expect(await startLineCauseCore(free.ctx, HOST as any, "tasks_c0" as any)).toMatchObject({ role_handle: "growth" });
      expect(free.tables.workflow_runs.find((r) => r.task_id === "tasks_c0" && r.status === "pending")).toMatchObject({ runner_device: "h1", project_path: "/home/ubuntu/h1/growth" });
      const full = await handStart([laptop, host("h1", 1)], working(1, { runner_device: "h1" }));
      const out = await startLineCauseCore(full.ctx, HOST as any, "tasks_c1" as any);
      expect(out).toMatchObject({ run_id: null, queued: expect.stringContaining("ct-c1 is back in the line's queue") });
      expect(full.tables.tasks.find((t) => t._id === "tasks_c1")!.status).toBe("open");
    });

    test("cast line requeue puts a failed problem back for the sweep; a live, closed or trial problem is refused", async () => {
      const { requeueCore } = await import("./orgLine");
      const { ctx, tables } = await handStart([laptop, host("h1", 2)]);
      expect(await requeueCore(ctx, HOST as any, "ct-c0", NOW)).toEqual({ task: "ct-c0", queued: "ct-c0 is back in the line's queue; @growth's sweep starts it in rank order." });
      const t = tables.tasks.find((r) => r._id === "tasks_c0")!;
      expect([t.status, t.workflow_run_id, t.execution_status]).toEqual(["open", undefined, undefined]);
      // The dead run stays on its task's run list.
      expect(tables.workflow_runs.find((r) => r._id === "workflow_runs_dead0")!.task_id).toBe("tasks_c0");
      tables.workflow_runs.find((r) => r._id === "workflow_runs_dead1")!.status = "running";
      await expect(requeueCore(ctx, HOST as any, "ct-c1", NOW)).rejects.toThrow(/is running: cancel it/);
      tables.tasks.find((r) => r._id === "tasks_c1")!.status = "done";
      await expect(requeueCore(ctx, HOST as any, "ct-c1", NOW)).rejects.toThrow(/is done/);
      await expect(requeueCore(ctx, MATE as any, "ct-nope", NOW)).rejects.toThrow(/no such problem/);
      expect((await sweepCore(ctx, NOW)).started.map((s) => s.task_id)).toEqual(["tasks_c0"]);
    });

    test("a pool whose hosts offer no runs right now makes the run wait, never the runner's own machine", async () => {
      const { ctx, tables } = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: causes(3), devices: [laptop, host("h1", 0), host("h2", 0)] } });
      expect((await sweepCore(ctx, NOW)).started).toHaveLength(0);
      expect(tables.workflow_runs).toHaveLength(0);
    });

    // Nov 6: two onefix runs landed on Cam's box, whose Codex had no sign-in, and died at the codex critic with a 401.
    describe("a machine that cannot start an agent the run's flow needs", () => {
      const signedOut = { cloud_agent_blocks: [{ provider: "codex", kind: "key_missing", cli_signed_out: true }] };
      const flow = { _id: "workflows_line", user_id: HOST, name: "line", slug: "line", nodes: [
        { id: "build", label: "Build", shape: "box", type: "agent", backend: "session" },
        { id: "critic", label: "Critic", shape: "box", type: "agent", backend: "session", agent: "codex" },
        { id: "check", label: "Check", shape: "parallelogram", type: "tool", script: "true" },
      ], edges: [] };
      const mateHost = (id: string, runs: number, over: Record<string, any> = {}) => ({ ...host(id, runs, over), _id: `devices_${id}`, user_id: MATE });
      const MATE_TOKEN = "mate-token";
      const onefix = { ...flow, _id: "workflows_onefix", name: "onefix", slug: "onefix" };
      const start = async (devices: any[], o: { as?: "host" | "mate"; flow?: string } = {}) => {
        // What a teammate borrows a line machine for: the flows the team keeps in its library.
        const library = [libraryFlow("line", flow.nodes), libraryFlow("onefix", onefix.nodes)];
        const { hashToken } = await import("./apiTokens");
        const f = fixtures({ role: caps({ hands_per_day: 100 }), extra: {
          initiatives, tasks: [failed(0)], devices, workflow_runs: [dead(0)], workflows: [flow, { ...flow, _id: "workflows_line_mate", user_id: MATE }, onefix, { ...onefix, _id: "workflows_onefix_mate", user_id: MATE }, ...library.map((f) => f.workflow)],
          workflow_versions: library.map((f) => f.version),
          api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }, { _id: "api_tokens_2", user_id: MATE, token_hash: await hashToken(MATE_TOKEN) }],
        } });
        const { createFromCli } = await import("./workflow_runs");
        const mate = o.as === "mate";
        const run = () => (createFromCli as any)._handler(f.ctx, { api_token: mate ? MATE_TOKEN : TOKEN, workflow_name: o.flow ?? "line", task_id: "ct-c0", detach: true, run_on_device: mate ? "dev-mate" : "dev-laptop" });
        return { ...f, run };
      };

      test("the flow's agents are every agent station's own, with Claude for one that names none", async () => {
        const { flowAgents, missingAgentOn } = await import("./lib/linePlacement");
        expect(flowAgents(flow.nodes)).toEqual(["claude", "codex"]);
        expect(missingAgentOn(signedOut, ["claude", "codex"])).toEqual({ agent: "codex", login: "codex login" });
        expect(missingAgentOn(signedOut, ["claude"])).toBeNull();
        // Codex Cloud refusing an API-key login says nothing about local Codex, which runs on the key.
        expect(missingAgentOn({ cloud_agent_blocks: [{ provider: "codex", kind: "key_missing", reason: "Codex there uses an API key" }] }, ["codex"])).toBeNull();
      });

      test("is no slot of the pool: the runner's own hosts all lacking it, the run takes the team's", async () => {
        const { tables, run } = await start([laptop, host("h1", 2, signedOut), mateHost("m1", 1)]);
        const out = await run();
        expect(out).toMatchObject({ runner_device: "m1" });
        expect(tables.workflow_runs.find((r) => r._id === out.run_id)).toMatchObject({ runner_device: "m1", user_id: MATE, project_path: "/home/ubuntu/m1/growth" });
        // A host that can start it keeps the run on the runner's own pool.
        const ok = await start([laptop, host("h1", 2), mateHost("m1", 1)]);
        expect(await ok.run()).toMatchObject({ runner_device: "h1" });
      });

      test("a teammate's hand start from a machine without it goes to the pool, or is refused naming the machine and the sign-in", async () => {
        const mateBox = { _id: "devices_mate_box", user_id: MATE, device_id: "dev-mate", label: "union-shared", last_seen: NOW, ...signedOut };
        const pooled = await start([laptop, host("h1", 1), mateBox], { as: "mate" });
        const out = await pooled.run();
        expect(out).toMatchObject({ runner_device: "h1" });
        expect(pooled.tables.daemon_commands.at(-1)!.target_device_id).toBe("h1");
        // A box that can run every agent keeps a teammate's own start, as before.
        const fit = await start([laptop, host("h1", 1), { ...mateBox, cloud_agent_blocks: [] }], { as: "mate" });
        const kept = await fit.run();
        expect(kept.runner_device).toBeUndefined();
        expect(fit.tables.daemon_commands.at(-1)!.target_device_id).toBe("dev-mate");
        // A box an operator holds from line runs takes no line run started on it either.
        const held = await start([laptop, host("h1", 1), { ...mateBox, cloud_agent_blocks: [], line_hold: { why: "no Codex for the Review hand", at: NOW - 1_000 } }], { as: "mate" });
        expect(await held.run()).toMatchObject({ runner_device: "h1" });
        // No line machine can take it: nothing starts, and the error says where and what is missing.
        const none = await start([laptop, host("h1", 1, signedOut), mateBox], { as: "mate" });
        await expect(none.run()).rejects.toThrow("ct-c0 did not start: no line machine can run line now: h1 has no Codex sign-in (`codex login` there). It needs a line machine because union-shared has no Codex sign-in, which line needs (`codex login` there).");
        expect(none.tables.daemon_commands).toHaveLength(0);
      });
      // Dec 19-20: Union's starter on the MacStadium Mac "6962" kept handing onefix runs to its own daemon after its
      // Claude was signed out (accounts saved, none it could launch on), and each died at Triage on an auth error.
      describe("whose Claude is signed out", () => {
        const profiles = [{ name: "pool-a", email: "a@example.com" }];
        const noClaude = { cloud_agent_blocks: [], cc_accounts: { profiles } };
        const signedIn = { cloud_agent_blocks: [], cc_accounts: { active_email: "a@example.com", profiles } };
        const box = (over: Record<string, any>) => ({ _id: "devices_mate_box", user_id: MATE, device_id: "dev-mate", label: "6962", last_seen: NOW, ...over });

        test("counts as missing Claude only when it reports accounts and none it can launch on", async () => {
          const { missingAgentOn } = await import("./lib/linePlacement");
          expect(missingAgentOn(noClaude, ["claude"], NOW)).toEqual({ agent: "claude", login: "claude auth login" });
          expect(missingAgentOn(noClaude, ["codex"], NOW)).toBeNull();
          expect(missingAgentOn(signedIn, ["claude"], NOW)).toBeNull();
          expect(missingAgentOn({ cc_accounts: { fleet_store: true, launch_profile: "pool-a", profiles } }, ["claude"], NOW)).toBeNull();
          // A launch profile whose minted token ran out carries nothing.
          expect(missingAgentOn({ cc_accounts: { launch_profile: "pool-a", profiles: [{ ...profiles[0], setup_token: { stored_at: 1, expires_at: NOW - 1 } }] } }, ["claude"], NOW)).toMatchObject({ agent: "claude" });
          // A daemon that reports no accounts says nothing about Claude.
          expect(missingAgentOn({}, ["claude"], NOW)).toBeNull();
        });

        test("a run of any flow it asks for goes to the line's pool, and stays on it again once it is signed back in", async () => {
          const out = await (await start([laptop, host("h1", 1), box(noClaude)], { as: "mate", flow: "onefix" })).run();
          expect(out).toMatchObject({ runner_device: "h1" });
          const back = await start([laptop, host("h1", 1), box(signedIn)], { as: "mate", flow: "onefix" });
          expect((await back.run()).runner_device).toBeUndefined();
          expect(back.tables.daemon_commands.at(-1)!.target_device_id).toBe("dev-mate");
        });

        test("is no slot of the pool, and with no machine left the start is refused naming the sign-in", async () => {
          expect(await (await start([laptop, host("h1", 2, noClaude), mateHost("m1", 1)])).run()).toMatchObject({ runner_device: "m1" });
          const none = await start([laptop, host("h1", 1, noClaude), box(noClaude)], { as: "mate", flow: "onefix" });
          await expect(none.run()).rejects.toThrow("ct-c0 did not start: no line machine can run onefix now: h1 has no Claude sign-in (`claude auth login` there). It needs a line machine because 6962 has no Claude sign-in, which onefix needs (`claude auth login` there).");
          expect(none.tables.daemon_commands).toHaveLength(0);
        });
      });
    });

    // A role seated on an account with no line machine (Union's @agent-quality on Jason's laptop, sd-2541): its runs
    // take the team's pool and run as the host's account, while the seat's person keeps their cards.
    describe("a seat whose account offers no machine for the checkout", () => {
      const seatLaptop = { ...laptop, _id: "devices_mate_laptop", user_id: MATE, device_id: "dev-mate" };
      const seated = (devices: any[]) => {
        const f = fixtures({ role: { ...caps({ hands_per_day: 100 }), reports_to: { kind: "user", user_id: MATE } }, extra: { initiatives, tasks: causes(3), devices, session_owners: [] } });
        f.tables.conversations.find((c) => c._id === STANDING)!.user_id = MATE;
        return f;
      };
      const ownersOf = (tables: Record<string, any[]>, conv: string) => tables.session_owners.filter((o) => o.conversation_id === conv).map((o) => o.user_id);
      const scheduler = { runAfter: async () => null, runAt: async () => null };
      const as = (db: any, user: string) => ({ db, scheduler, auth: { getUserIdentity: async () => ({ subject: `${user}|session` }) } }) as any;

      test("takes free slots in the team's pool, runs as the host's account, and the seat's person owns the run", async () => {
        const { ctx, tables } = seated([seatLaptop, host("h1", 2)]);
        const res = await sweepCore(ctx, NOW);
        expect(res.started.map((s) => s.place)).toEqual([
          { device: "h1", user: HOST, project_path: "/home/ubuntu/h1/growth" },
          { device: "h1", user: HOST, project_path: "/home/ubuntu/h1/growth" },
        ]);
        expect(res.skipped_busy).toEqual([ROLE]);
        for (const run of tables.workflow_runs) {
          expect(run).toMatchObject({ user_id: HOST, runner_device: "h1", org_role_id: ROLE, spawner_conversation_id: STANDING });
          expect(ownersOf(tables, run.primary_conversation_id)).toEqual([MATE]);
        }
        // The host's daemon takes the commands: they are queued for its account and machine.
        expect(tables.daemon_commands.map((c) => [c.user_id, c.target_device_id])).toEqual([[HOST, "h1"], [HOST, "h1"]]);
        expect(await lineQueueFor(ctx, tables.org_roles[0], NOW)).toMatchObject({ working: 2, runs_cap: 2, waiting: "2 runs working on its machines" });
        // The pool's runs hold nothing on the seat's own machine.
        const { runnerLoad } = await import("./lib/lineLoad");
        expect((await runnerLoad(ctx, MATE)).working).toBe(0);
      });

      test("under session_owners the run is the role's start, and no person owns it", async () => {
        const { ctx, tables } = seated([seatLaptop, host("h1", 2)]);
        tables.teams[0].features = { ...tables.teams[0].features, session_owners: true };
        await sweepCore(ctx, NOW);
        expect(tables.workflow_runs.length).toBeGreaterThan(0);
        for (const run of tables.workflow_runs) {
          expect(ownersOf(tables, run.primary_conversation_id)).toEqual([]);
          expect(tables.conversations.find((c) => c._id === run.primary_conversation_id)).toMatchObject({ org_role_id: ROLE, role_started: true });
        }
      });

      test("keeps its own pool when its account offers one, and waits there rather than spilling onto the team's", async () => {
        const { ctx, tables } = seated([seatLaptop, host("m1", 1, { user_id: MATE }), host("h1", 4)]);
        const res = await sweepCore(ctx, NOW);
        expect(res.started.map((s) => s.place)).toEqual([{ device: "m1", user: MATE, project_path: "/home/ubuntu/m1/growth" }]);
        expect(tables.workflow_runs[0]).toMatchObject({ user_id: MATE, runner_device: "m1" });
        expect(ownersOf(tables, tables.workflow_runs[0].primary_conversation_id)).toEqual([]);
        expect(tables.daemon_commands.map((c) => [c.user_id, c.target_device_id])).toEqual([[MATE, "m1"]]);
      });

      test("runs on the seat's own machine when the team has no pool for the checkout", async () => {
        const otherRepo = host("h1", 4, { line_slots: [{ root: "/home/ubuntu/h1", origin: normalizeGitOrigin("git@github.com:Acme/Other.git"), runs: 4 }] });
        for (const devices of [[seatLaptop], [seatLaptop, otherRepo], [seatLaptop, host("h2", 4, { last_seen: NOW - 3_600_000 })]]) {
          const { ctx, tables } = seated(devices);
          expect((await sweepCore(ctx, NOW)).started).toHaveLength(3);
          expect(tables.workflow_runs.every((r) => r.user_id === MATE && !r.runner_device && r.project_path === "/srv/growth")).toBe(true);
          expect(tables.session_owners).toEqual([]);
        }
      });

      test("the run's cards reach the same people as on the seat's own machine, never the host's account", async () => {
        const { createSessionFromCli } = await import("./spawn");
        const { askCore, routeFor } = await import("./sessionDecisions");
        // The host's runner spawns a station (runner.ts spawnHand): nested under the run's session, naming the role's
        // standing session, on its own machine. Then the decisions a run asks: the station's, and the run's own
        // failure decision through the standing session (runner.ts queueTaskDecision).
        const cardsOf = async (devices: any[], runner: string, device: string | undefined) => {
          const { db, tables } = seated(devices);
          await sweepCore({ db } as any, NOW);
          const run = tables.workflow_runs[0];
          expect(run.user_id).toBe(runner);
          const spawned = await (createSessionFromCli as any)._handler(as(db, runner), { agent_type: "claude_code", parent_session: run.primary_conversation_id, spawner_session: STANDING, prompt: "build", ...(device ? { device } : {}) });
          const station = await db.get(spawned.conversation_id);
          expect(station).toMatchObject({ user_id: runner, org_role_id: ROLE });
          const routed = await routeFor({ db } as any, station, NOW);
          const options = [{ label: "Reopen" }, { label: "Drop" }];
          const fromStation = await askCore({ db, scheduler } as any, { userId: runner as any }, { session_id: station.session_id, question: "Ship it?", options, blocking: true, workflow_run_id: run._id });
          const fromRun = await askCore({ db, scheduler } as any, { userId: runner as any }, { session_id: "standing", question: "Reopen it?", options, blocking: true, workflow_run_id: run._id });
          const asked = (id: string) => tables.session_decisions.find((d) => d._id === id)!.asked_user_ids.map(String).sort();
          return { people: routed.people.map(String).sort(), ladder: routed.ladder.hops.map((h) => String(h.role_id)), station: asked(fromStation.id), run: asked(fromRun.id) };
        };
        const own = await cardsOf([seatLaptop], MATE, undefined);
        const pooled = await cardsOf([seatLaptop, host("h1", 2)], HOST, "h1");
        expect(own).toEqual({ people: [MATE], ladder: [ROLE], station: [MATE], run: [MATE] });
        expect(pooled).toEqual(own);
      });

      test("only the host account driving that run may ask through the role's standing session", async () => {
        const { askCore } = await import("./sessionDecisions");
        const { db, tables } = seated([seatLaptop, host("h1", 2)]);
        await sweepCore({ db } as any, NOW);
        const ask = (userId: string, workflow_run_id?: string) => askCore({ db, scheduler } as any, { userId: userId as any }, { session_id: "standing", question: "Q?", options: [{ label: "A" }, { label: "B" }], ...(workflow_run_id ? { workflow_run_id: workflow_run_id as any } : {}) });
        expect(await ask(HOST)).toEqual({ error: "Unauthorized: not your session" });
        tables.workflow_runs.push({ _id: "workflow_runs_other", user_id: HOST, status: "running", spawner_conversation_id: "conversations_other", node_statuses: [] });
        expect(await ask(HOST, "workflow_runs_other")).toEqual({ error: "Unauthorized: not your session" });
        expect(await ask("users_stranger", tables.workflow_runs[0]._id)).toEqual({ error: "Unauthorized: not your session" });
        expect((await ask(HOST, tables.workflow_runs[0]._id)).id).toBeTruthy();
      });

      test("the seat's person and the host account both answer for the run: cancel, resume, ask again", async () => {
        const { ownsRun } = await import("./workflow_runs");
        const { ctx, tables } = seated([seatLaptop, host("h1", 2)]);
        await sweepCore(ctx, NOW);
        const run = tables.workflow_runs[0];
        expect([await ownsRun(ctx, HOST as any, run), await ownsRun(ctx, MATE as any, run), await ownsRun(ctx, "users_stranger" as any, run)]).toEqual([true, true, false]);
      });

      test("a resume the seat's person asks for is queued for the host's daemon, on the run's machine", async () => {
        const { resumeRunAt } = await import("./workflow_runs");
        const { ctx, tables } = seated([seatLaptop, host("h1", 2)]);
        await sweepCore(ctx, NOW);
        const run = tables.workflow_runs[0];
        run.status = "failed";
        tables.daemon_commands.length = 0;
        await resumeRunAt(ctx, MATE as any, run, "build", NOW);
        expect(tables.daemon_commands.map((c) => [c.user_id, c.target_device_id])).toEqual([[HOST, "h1"]]);
      });
    });

    test("with no online host offering the checkout, the run stays on the runner's own machine and cap", async () => {
      for (const devices of [[laptop], [laptop, host("h1", 4, { line_slots: [] })], [laptop, host("h1", 4, { last_seen: NOW - 3_600_000 })], [{ ...laptop, git_plane: [] }, host("h1", 4)]]) {
        const { ctx, tables } = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: causes(3), devices } });
        expect((await sweepCore(ctx, NOW)).started).toHaveLength(3);
        expect(tables.workflow_runs.every((r) => !r.runner_device && r.project_path === "/srv/growth")).toBe(true);
      }
    });
  });

  test("a whole workspace role reads every open cause, however many other open tasks the workspace holds", async () => {
    const filler = Array.from({ length: 600 }, (_, n) => task({ _id: `tasks_f${n}`, short_id: `ct-f${n}`, assignee: MATE, created_at: NOW - 100_000 + n }));
    const { ctx, tables } = fixtures({
      role: { ...caps(), handle: HEAD_OF_PEOPLE_HANDLE, scope: undefined },
      extra: { initiatives, tasks: [...filler, cause({ _id: "tasks_late", short_id: "ct-late", project_id: undefined })] },
    });
    const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(q.items.map((i) => i.task_id)).toEqual(["tasks_late"]);
  });

  test("the hands cap holds causes and the queue says so", async () => {
    const { ctx, tables } = fixtures({
      role: { ...caps({ hands_per_day: 2 }), counters: { day: TODAY, hands: 1, wakes: 0, tokens: 0 } },
      extra: { initiatives, tasks: [cause({ _id: "tasks_a" }), cause({ _id: "tasks_b", short_id: "ct-2", goal_ref: "in-2:polish" })] },
    });
    const before = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(before.waiting).toBeNull();
    expect(before.items.map((i) => i.waiting)).toEqual([null, "hands cap reached"]);
    const res = await sweepCore(ctx, NOW);
    expect(res.started.map((s) => s.task_id)).toEqual(["tasks_a"]);
    expect(res.skipped_capped).toEqual([ROLE]);
    const after = await lineQueueFor(ctx, tables.org_roles[0], NOW);
    expect(after.waiting).toBe("hands cap reached");
    expect(after.items.map((i) => i.task_id)).toEqual(["tasks_b"]);
  });

  // LL5: the line's start switch, caps.line_on under the role's own switch.
  test("a line whose start switch is off starts nothing, whatever the role's own switch says", async () => {
    for (const role of [caps({ line_on: false }), { caps: { hands_per_day: 10, wakes_per_day: 10, tokens_per_day: 1_000_000 } }]) {
      const { ctx, tables } = fixtures({ role, extra: { initiatives, tasks: [cause(), cause({ _id: "tasks_b", short_id: "ct-2" })] } });
      expect(tables.org_roles[0].trust).toBe("direct");
      const res = await sweepCore(ctx, NOW);
      expect(res.started).toHaveLength(0);
      expect(tables.workflow_runs).toHaveLength(0);
      expect(tables.daemon_commands ?? []).toHaveLength(0);
      expect(tables.tasks.every((t) => t.status === "open")).toBe(true);
      const q = await lineQueueFor(ctx, tables.org_roles[0], NOW);
      expect(q.waiting).toBe("line is off");
      expect(q.items.every((i) => i.waiting === "line is off")).toBe(true);
    }
  });

  test("slots hold for a role with no standing session, and across a restart onto a new one", async () => {
    const seatless = fixtures({ role: { ...caps({ hands_per_day: 50 }), anchor_id: undefined }, extra: { initiatives, tasks: [cause()], workflow_runs: working(LINE_RUNS_PER_RUNNER) } });
    expect((await sweepCore(seatless.ctx, NOW)).skipped_busy).toEqual([ROLE]);

    const restarted = fixtures({ role: caps({ hands_per_day: 50 }), extra: { initiatives, tasks: [cause()], workflow_runs: working(LINE_RUNS_PER_RUNNER, { spawner_conversation_id: STANDING }) } });
    restarted.tables.anchors[0].conversation_id = "conversations_standing2";
    restarted.tables.conversations.push({ ...restarted.tables.conversations[0], _id: "conversations_standing2", session_id: "standing2" });
    expect((await sweepCore(restarted.ctx, NOW)).skipped_busy).toEqual([ROLE]);
  });

  test("a role whose switch is off reads as off in the queue", async () => {
    const { ctx, tables } = fixtures({ role: { trust: "understand" }, extra: { initiatives, tasks: [cause()] } });
    expect((await lineQueueFor(ctx, tables.org_roles[0], NOW)).waiting).toBe("line is off");
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(0);
  });

  test("idempotent: a started cause never starts twice", async () => {
    const { ctx, tables } = fixtures({ extra: { initiatives, tasks: [cause({ _id: "tasks_p0" })] } });
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(1);
    const again = await sweepCore(ctx, NOW + 120_000);
    expect(again.started).toHaveLength(0);
    expect(tables.workflow_runs).toHaveLength(1);
    expect(tables.daemon_commands).toHaveLength(1);
    expect(tables.workflow_runs[0].task_id).toBe("tasks_p0");
  });
});
