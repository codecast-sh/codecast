import { beforeEach, describe, expect, test } from "bun:test";
import { HOST, MATE, NOW, ROLE, STANDING, fixtures, libraryFlow, takeNow } from "./orgLine.testkit";
import { hashToken } from "./apiTokens";
import { sweepCore } from "./orgLine";
import { createFromCli } from "./workflow_runs";

beforeEach(takeNow);

// ct-116369: a fix asked for on a Mac whose Claude is signed out, and what its refusal says.
describe("a run its asking machine cannot run", () => {
  const ORIGIN = "github.com/acme/growth";
  const noClaude = { cc_accounts: { profiles: [{ name: "pool-a", email: "a@example.com" }] } };
  const asker = () => ({ _id: "devices_asker", user_id: MATE, device_id: "dev-asker", label: "6962", last_seen: NOW, ...noClaude });
  const laptop = () => ({ _id: "devices_laptop", user_id: HOST, device_id: "dev-laptop", last_seen: NOW, git_plane: [{ root: "/srv", origin: "git@github.com:Acme/Growth.git", origin_ok: true }] });
  const machine = (id: string, runs: number, over: Record<string, any> = {}) => ({ _id: `devices_${id}`, user_id: HOST, device_id: id, label: id, last_seen: NOW, line_slots: [{ root: `/home/ubuntu/${id}`, origin: ORIGIN, runs }], ...over });
  const working = (device: string, count: number) => Array.from({ length: count }, (_, n) => ({ _id: `workflow_runs_${device}${n}`, user_id: HOST, status: "running", org_role_id: ROLE, task_id: `tasks_${device}${n}`, runner_device: device, node_statuses: [] }));
  const needsOne = " It needs a line machine because 6962 has no Claude sign-in, which onefix needs (`claude auth login` there).";

  const nodes = [{ id: "build", label: "Build", shape: "box", type: "agent" }];
  const published = libraryFlow("onefix", nodes);

  const ask = async (devices: any[], o: { task?: any; runs?: any[]; role?: any; standing?: any; extra?: Record<string, any[]> } = {}) => {
    const f = fixtures({ task: { short_id: "ct-1", ...o.task }, role: o.role, extra: {
      devices: [asker(), ...devices], workflow_runs: o.runs ?? [],
      workflows: [{ _id: "workflows_onefix", user_id: MATE, name: "onefix", slug: "onefix", nodes, edges: [] }, published.workflow],
      workflow_versions: [published.version],
      api_tokens: [{ _id: "api_tokens_1", user_id: MATE, token_hash: await hashToken("t") }],
      ...o.extra,
    } });
    Object.assign(f.tables.conversations.find((c) => c._id === STANDING)!, o.standing);
    const run = () => (createFromCli as any)._handler(f.ctx, { api_token: "t", workflow_name: "onefix", task_id: "ct-1", detach: true, run_on_device: "dev-asker" });
    return { ...f, run };
  };
  const refusal = async (...a: Parameters<typeof ask>): Promise<string> => {
    const { run, tables } = await ask(...a);
    const said = await run().then(() => "started", (e: Error) => e.message);
    expect(tables.daemon_commands).toHaveLength(0);
    return said;
  };

  test("a line machine runs the version the team keeps, never the copy the teammate brings", async () => {
    const own = { _id: "workflows_onefix", user_id: MATE, name: "onefix", slug: "onefix", nodes, edges: [] };
    const only = "a line machine runs only a flow the team keeps in its library, saved there by an admin.";
    const lent = await ask([laptop(), machine("h1", 4)]);
    const out = await lent.run();
    expect(lent.tables.workflow_runs.find((r) => r._id === out.run_id)).toMatchObject({ user_id: HOST, runner_device: "h1", workflow_id: published.workflow._id, flow_versions: [{ workflow_id: published.workflow._id, version_id: published.version._id }] });
    // The team keeps none: the copy is the teammate's to run on a machine of their own.
    expect(await refusal([laptop(), machine("h1", 4)], { extra: { workflows: [own], workflow_versions: [] } })).toBe(`ct-1 did not start: onefix is your own copy, and ${only}`);
    // Putting it in the library themself does not make it the team's word.
    const mine = libraryFlow("onefix", nodes, MATE);
    expect(await refusal([laptop(), machine("h1", 4)], { extra: { workflows: [mine.workflow], workflow_versions: [mine.version] } })).toBe(`ct-1 did not start: the current version of onefix was saved by someone who is not an admin, and ${only}`);
    // Nor does a segment of theirs that an admin's flow pins.
    const segment = libraryFlow("check", nodes, MATE);
    const pins = { ...published.version, segments: [{ slug: "check", workflow_id: segment.workflow._id, version_id: segment.version._id }] };
    expect(await refusal([laptop(), machine("h1", 4)], { extra: { workflows: [own, published.workflow, segment.workflow], workflow_versions: [pins, segment.version] } })).toContain("the current version of check was saved by someone who is not an admin");
  });

  test("in no project: the refusal says so and how to file it, though a machine has room", async () => {
    expect(await refusal([laptop(), machine("h1", 4)], { task: { project_id: undefined } })).toBe(
      "ct-1 did not start: ct-1 is in no project, and only a project's lead has line machines to offer (file it under one: `cast task update ct-1 --project <project>`)." + needsOne);
  });

  test("in a project no role leads: the refusal names the project", async () => {
    expect(await refusal([laptop(), machine("h1", 4)], { role: { status: "retired" } })).toBe(
      "ct-1 did not start: no role leads its project, Growth, and only a project's lead has line machines to offer (name a lead on the project's page)." + needsOne);
  });

  test("a project with no machines for its repository, or whose lead's repository nothing names", async () => {
    expect(await refusal([laptop()])).toBe("ct-1 did not start: its project, Growth, has no line machines: no machine offers github.com/acme/growth for line runs." + needsOne);
    expect(await refusal([machine("h1", 4)])).toBe(
      "ct-1 did not start: its project, Growth, has no line machines: nothing says which repository @growth, its lead, works in (no machine or session names one for /srv/growth)." + needsOne);
  });

  test("every machine full: the refusal gives the runs working and the room, a held machine counted apart", async () => {
    const devices = [laptop(), machine("h1", 2), machine("h2", 1), machine("h3", 6, { line_hold: { at: NOW, why: "Reserved for CI" } })];
    expect(await refusal(devices, { runs: [...working("h1", 3), ...working("h2", 1), ...working("h3", 2)] })).toBe(
      "ct-1 did not start: every line machine taking runs is full: 4 runs working on 2 machines with room for 3; not taking runs: 1 held by an operator." + needsOne);
    expect(await refusal([laptop(), devices[1]], { runs: working("h1", 2) })).toBe("ct-1 did not start: every line machine taking runs is full: 2 runs working on 1 machine with room for 2." + needsOne);
  });

  test("full or closed machines beside ones someone can bring back: each of those is named with what it needs", async () => {
    const signedOut = machine("h2", 4, noClaude);
    const offline = machine("h3", 4, { last_seen: NOW - 60 * 60_000 });
    expect(await refusal([laptop(), machine("h1", 1), signedOut, offline], { runs: working("h1", 1) })).toBe(
      "ct-1 did not start: every line machine taking runs is full: 1 run working on 1 machine with room for 1; not taking runs: h2 has no Claude sign-in (`claude auth login` there), h3 is offline." + needsOne);
    expect(await refusal([laptop(), machine("h1", 6, { line_hold: { at: NOW, why: "Reserved for CI" } }), signedOut])).toBe(
      "ct-1 did not start: no line machine for github.com/acme/growth takes runs now: 1 held by an operator, h2 has no Claude sign-in (`claude auth login` there)." + needsOne);
  });

  test("a held machine that is also signed out or offline is named as held: signing in alone would not start the run", async () => {
    const line_hold = { at: NOW, why: "Reserved for CI" };
    const held = [machine("h2", 4, { ...noClaude, line_hold }), machine("h3", 4, { last_seen: NOW - 60 * 60_000, line_hold })];
    const said = "h2 is held by an operator and has no Claude sign-in (`claude auth login` there), h3 is held by an operator and is offline.";
    expect(await refusal([laptop(), ...held])).toBe(`ct-1 did not start: no line machine can run onefix now: ${said}` + needsOne);
    expect(await refusal([laptop(), machine("h1", 1), ...held], { runs: working("h1", 1) })).toBe(
      `ct-1 did not start: every line machine taking runs is full: 1 run working on 1 machine with room for 1; not taking runs: ${said}` + needsOne);
  });

  test("a machine that offers 0 runs with no hold is only said to offer none: the server does not know why", async () => {
    expect(await refusal([laptop(), machine("h1", 0)])).toBe("ct-1 did not start: no line machine for github.com/acme/growth takes runs now: 1 offering no runs now." + needsOne);
  });

  test("machines that lack the sign-in or are offline are each named with what is wrong", async () => {
    expect(await refusal([laptop(), machine("h1", 4, noClaude), machine("h2", 4, { last_seen: NOW - 60 * 60_000 })])).toBe(
      "ct-1 did not start: no line machine can run onefix now: h1 has no Claude sign-in (`claude auth login` there), h2 is offline." + needsOne);
  });

  // Union's @agent-quality, Dec 20-21: its folder was on a Mac that had gone, so no machine reported a repository for it.
  describe("a lead in a folder no machine reports", () => {
    const gone = { project_path: "/Users/bot/work/outreach" };
    const remote = { git_remote_url: "git@github.com:Acme/Growth.git" };

    test("takes the machines of the repository its session recorded, at the checkout's root when its old root is elsewhere", async () => {
      const { run } = await ask([machine("h1", 4)], { standing: { ...gone, ...remote, git_root: "/home/ubuntu/work/growth" } });
      expect(await run()).toMatchObject({ runner_device: "h1" });
      const inside = await ask([machine("h1", 4)], { standing: { ...gone, ...remote, git_root: "/Users/bot/work" } });
      const out = await inside.run();
      expect(inside.tables.workflow_runs.find((r) => r._id === out.run_id)).toMatchObject({ runner_device: "h1", project_path: "/home/ubuntu/h1/outreach" });
    });

    test("takes the repository an earlier session in the folder recorded when its own recorded none", async () => {
      const f = await ask([machine("h1", 4)], { standing: gone });
      f.tables.conversations.push({ _id: "conversations_old", user_id: HOST, session_id: "old", ...gone, ...remote, git_root: gone.project_path, started_at: 1 });
      const out = await f.run();
      expect(f.tables.workflow_runs.find((r) => r._id === out.run_id)).toMatchObject({ runner_device: "h1", project_path: "/home/ubuntu/h1" });
    });

    test("the sweep starts its runs on those machines too, never in a folder no machine has", async () => {
      const f = await ask([machine("h1", 4)], { standing: { ...gone, ...remote } });
      const { started } = await sweepCore(f.ctx, NOW);
      expect(started.map((s) => s.place)).toEqual([{ device: "h1", user: HOST, project_path: "/home/ubuntu/h1" }]);
    });
  });
});
