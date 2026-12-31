// A machine whose owner set it to take no change runs (change_checks.per_machine 0), where a line's runs are placed: a
// run with a check round would wait there for a place that never comes, so the sweep and a start by hand pass it over.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { sweepCore } from "./orgLine";
import { HOST, NOW, TEAM, fixtures, task } from "./orgLine.testkit";

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

const ORIGIN = normalizeGitOrigin("git@github.com:Acme/Growth.git")!;
const laptop = { _id: "devices_laptop", user_id: HOST, device_id: "dev-laptop", last_seen: NOW, git_plane: [{ root: "/srv", origin: "git@github.com:Acme/Growth.git", origin_ok: true }] };
const host = (id: string, runs: number, over: Record<string, any> = {}) => ({ _id: `devices_${id}`, user_id: HOST, device_id: id, last_seen: NOW, line_slots: [{ root: `/home/ubuntu/${id}`, origin: ORIGIN, runs }], ...over });
const caps = (over: Record<string, any> = {}) => ({ caps: { hands_per_day: 10, wakes_per_day: 10, tokens_per_day: 1_000_000, line_on: true, ...over } });
const initiatives = [{ _id: "initiatives_p0", short_id: "in-1", title: "Retention", priority: "p0", status: "active", workspace: `team:${TEAM}`, team_id: TEAM, project_ids: [] }];
const cause = (over: Record<string, any>) => task({ assignee: undefined, source: "signal", readiness: "ready", goal_ref: "in-1:retention", cause: { signal_count: 1, first_seen: 1, last_seen: 1, fingerprints: ["f"] }, ...over });
const causes = (count: number) => Array.from({ length: count }, (_, n) => cause({ _id: `tasks_c${n}`, short_id: `ct-c${n}`, created_at: NOW - 10_000 + n }));

describe("a machine set to take no change runs, for a flow with a check round", () => {
  const nodes = [{ id: "ci", label: "CI", shape: "parallelogram", type: "command", script: "true", machine_slot: "change_checks" }];
  const line = { _id: "workflows_line", user_id: HOST, name: "line", slug: "line", nodes, edges: [] };
  const none = { settings: { change_checks_per_machine: 0 } };
  const sweep = async (devices: any[], workflows: any[] = [line]) => {
    const f = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: causes(3), devices, workflows } });
    const { started } = await sweepCore(f.ctx, NOW);
    return started.map((s) => s.place?.device);
  };

  test("takes none of them from the sweep, which fills the machines that do; with none left they wait", async () => {
    // The one with the most free slots is the one that takes none.
    expect(await sweep([laptop, host("h1", 4, none), host("h2", 2)])).toEqual(["h2", "h2"]);
    expect(await sweep([laptop, host("h1", 4, none)])).toEqual([]);
    // Nor from the runner's own machine where there is no pool.
    expect(await sweep([{ ...laptop, ...none }])).toEqual([]);
    expect(await sweep([laptop])).toEqual([undefined, undefined, undefined]);
    // A flow with no such round goes there as before.
    expect(await sweep([laptop, host("h1", 4, none)], [{ ...line, nodes: [] }])).toEqual(["h1", "h1", "h1"]);
  });

  test("is judged where a run started by hand goes, never by the machine that asked", async () => {
    const { hashToken } = await import("./apiTokens");
    const { createFromCli } = await import("./workflow_runs");
    const start = async (devices: any[]) => {
      const f = fixtures({ role: caps({ hands_per_day: 100 }), extra: { initiatives, tasks: [cause({ _id: "tasks_c0", short_id: "ct-c0" })], devices, workflows: [line], api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken("tok") }] } });
      return (createFromCli as any)._handler(f.ctx, { api_token: "tok", workflow_name: "line", task_id: "ct-c0", detach: true, run_on_device: "dev-laptop" });
    };
    expect(await start([laptop, host("h1", 4, none), host("h2", 1)])).toMatchObject({ runner_device: "h2" });
    expect(await start([laptop, host("h1", 4, none)])).toMatchObject({ run_id: null, queued: expect.stringContaining("ct-c0 is back in the line's queue") });
    expect(await start([{ ...laptop, ...none }, host("h1", 1)])).toMatchObject({ runner_device: "h1" });
    await expect(start([{ ...laptop, ...none }])).rejects.toThrow("is set to take no change runs");
  });
});
