import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { hashToken } from "./apiTokens";
import { sweepCore } from "./orgLine";
import { HOST, NOW, ROLE, TEAM, fixtures, task } from "./orgLine.testkit";
import { createFromCli } from "./workflow_runs";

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
  const seated = async (devices: any[]) => fixtures({
    extra: {
      tasks: [task({ assignee: undefined, source: "signal", readiness: "ready", goal_ref: "in-1", cause: { signal_count: 1, first_seen: 1, last_seen: 1, fingerprints: ["f"] } })],
      devices: [laptop, ...devices],
      workflows: [onefix],
      live_flows: [{ _id: "live_flows_1", workspace: `team:${TEAM}`, team_id: TEAM, workflow_id: onefix._id, on: true, changed_by: HOST, changed_at: 1, created_at: 1 }],
      api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }],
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
});
