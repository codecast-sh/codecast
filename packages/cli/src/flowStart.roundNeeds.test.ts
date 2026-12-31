import { expect, test } from "bun:test";
import { askAnywhere } from "./flowStartChecks";
import { parseWorkflowSource } from "./workflow/parser";

// Exercise the real graph projection without starting a run, creating a checkout or calling a server.
test("automatic placement hears the check-round slot as well as the flow's agents", async () => {
  const graph = parseWorkflowSource(`digraph ship {
    graph [kind="line", takes="branch"]
    start [shape=Mdiamond]
    verify [shape=parallelogram, command="true", machine_slot="change_checks"]
    review [agent="codex", prompt="Read the change."]
    exit [shape=Msquare]
    start -> verify -> review -> exit
  }`, process.cwd());
  const asked: Array<{ route: string; body: any }> = [];
  expect(await askAnywhere(graph, process.cwd(), "github.com/codecast-sh/codecast", {
    cliPost: async (route, body) => { asked.push({ route, body }); return { project_path: "/src/chosen" }; },
  })).toEqual({ project_path: "/src/chosen" });
  expect(asked).toHaveLength(1);
  expect(asked[0].route).toBe("/cli/workflow-runs/placement");
  expect(asked[0].body.place_device).toBe("any");
  expect(asked[0].body.nodes).toContainEqual({ type: "command", machine_slot: "change_checks", agent: undefined });
  expect(asked[0].body.nodes).toContainEqual({ type: "agent", agent: "codex" });
});
