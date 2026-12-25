// Slot accounting for repo-file flows pinned by graph_version_id (ct-118161):
// a run standing at a station marked `parks: true` (such as deploy__wait / Go live)
// must not hold a line pool slot, whether it is a library run (flow_versions) or
// a repo-file run (graph_version_id -> workflow_versions -> workflow_version_graphs).
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { deviceWorking, holdsSlot } from "./linePlacement";

function makeCtx(tables: Record<string, any[]>) {
  return { db: makeFakeDb(tables) };
}

describe("holdsSlot for parked stations on repo-file vs library flows", () => {
  test("repo-file flow pinned by graph_version_id (graph_id -> workflow_version_graphs) releases its slot at a parks=true station", async () => {
    const ctx = makeCtx({
      tasks: [{ _id: "task_1", short_id: "ct-1" }],
      workflow_version_graphs: [
        {
          _id: "wvg_1",
          workflow_id: "wf_change",
          key: "k1",
          snapshot: {
            name: "change",
            source: "digraph change {}",
            nodes: [
              { id: "drive__drive", type: "agent", label: "Drive the landing" },
              { id: "deploy__wait", type: "command", label: "Go live", parks: true },
            ],
            edges: [],
            file: ".codecast/flows/change.cast",
            files: [],
          },
        },
      ],
      workflow_versions: [
        {
          _id: "wv_repo_1",
          workflow_id: "wf_change",
          graph_hash: "h1",
          nodes: [],
          by: "u1",
          at: 1,
          graph_id: "wvg_1",
        },
      ],
      workflow_runs: [
        {
          _id: "run_parked",
          workflow_id: "wf_change",
          graph_version_id: "wv_repo_1",
          task_id: "task_1",
          runner_device: "dev_1",
          status: "running",
          current_node_id: "deploy__wait",
        },
        {
          _id: "run_active",
          workflow_id: "wf_change",
          graph_version_id: "wv_repo_1",
          task_id: "task_1",
          runner_device: "dev_1",
          status: "running",
          current_node_id: "drive__drive",
        },
      ],
    });

    const parked = await ctx.db.get("run_parked");
    const active = await ctx.db.get("run_active");
    expect(await holdsSlot(ctx, parked, new Set())).toBe(false);
    expect(await holdsSlot(ctx, active, new Set())).toBe(true);
    expect(await deviceWorking(ctx, "dev_1", new Set())).toBe(1);
  });

  test("library flow pinned by flow_versions continues to release its slot at a parks=true station", async () => {
    const ctx = makeCtx({
      tasks: [{ _id: "task_2", short_id: "ct-2" }],
      workflow_versions: [
        {
          _id: "wv_lib_1",
          workflow_id: "wf_lib",
          graph_hash: "h2",
          nodes: [],
          by: "u1",
          at: 1,
          snapshot: {
            name: "change",
            source: "digraph change {}",
            nodes: [{ id: "deploy__wait", type: "command", label: "Go live", parks: true }],
            edges: [],
            file: "change.cast",
            files: [],
          },
        },
      ],
    });
    const run = {
      _id: "run_lib",
      workflow_id: "wf_lib",
      flow_versions: [{ workflow_id: "wf_lib", version_id: "wv_lib_1" }],
      task_id: "task_2",
      status: "running",
      current_node_id: "deploy__wait",
    };
    expect(await holdsSlot(ctx, run, new Set())).toBe(false);
  });

  test("distinct workflow_versions sharing one workflow_version_graphs document read the graph document only once", async () => {
    const db = makeFakeDb({
      tasks: [{ _id: "task_3", short_id: "ct-3" }],
      workflow_version_graphs: [
        {
          _id: "wvg_shared",
          workflow_id: "wf_change",
          key: "k_shared",
          snapshot: {
            name: "change",
            source: "digraph change {}",
            nodes: [{ id: "deploy__wait", type: "command", label: "Go live", parks: true }],
            edges: [],
            file: ".codecast/flows/change.cast",
            files: [],
          },
        },
      ],
      workflow_versions: [
        { _id: "wv_shared_a", workflow_id: "wf_change", graph_hash: "hs", nodes: [], by: "u1", at: 1, graph_id: "wvg_shared" },
        { _id: "wv_shared_b", workflow_id: "wf_change", graph_hash: "hs", nodes: [], by: "u1", at: 2, graph_id: "wvg_shared" },
      ],
    });
    let graphReads = 0;
    const origGet = db.get.bind(db);
    db.get = async (id: any) => {
      if (String(id) === "wvg_shared") graphReads++;
      return origGet(id);
    };
    const ctx = { db };
    const runA = { _id: "run_a", workflow_id: "wf_change", graph_version_id: "wv_shared_a", task_id: "task_3", status: "running", current_node_id: "deploy__wait" };
    const runB = { _id: "run_b", workflow_id: "wf_change", graph_version_id: "wv_shared_b", task_id: "task_3", status: "running", current_node_id: "deploy__wait" };
    expect(await holdsSlot(ctx, runA, new Set())).toBe(false);
    expect(await holdsSlot(ctx, runB, new Set())).toBe(false);
    expect(graphReads).toBe(1);
  });
});
