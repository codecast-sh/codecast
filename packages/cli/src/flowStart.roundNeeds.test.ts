import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { askAnywhere, checkFlowStart } from "./flowStartChecks";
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
  expect(asked[0].body.lands).toBe(true);
  expect(asked[0].body.nodes).toContainEqual({ type: "command", machine_slot: "change_checks", agent: undefined });
  expect(asked[0].body.nodes).toContainEqual({ type: "agent", agent: "codex" });
});

// ct-121959: a machine whose key only reads the repository found that out at Land, after the review.
test("a run that stays here asks whether this machine can push, only when its flow lands a branch", async () => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-push-here-")));
  try {
    execFileSync("git", ["init", "-q", top]);
    execFileSync("git", ["-C", top, "remote", "add", "origin", "git@github.com:acme/product.git"]);
    const graph = (attrs: string) => parseWorkflowSource(`digraph ship { graph [${attrs}] start [shape=Mdiamond] go [shape=parallelogram, command="true"] exit [shape=Msquare] start -> go -> exit }`, top);
    const ask = async (attrs: string, answer: object | Promise<never>, placedOn: { device_id: string; name: string } | null = null) => {
      const asked: any[] = [];
      const said = await checkFlowStart({ top, graph: graph(attrs), placedOn }, { cliPost: async (route, body) => { if (route.endsWith("/placement")) asked.push(body); return answer; } }).catch((e: Error) => e.message);
      return { asked, said };
    };
    const lands = 'kind="line", takes="branch"';
    const no = await ask(lands, { refusal: "Box cannot push to github.com/acme/product" });
    expect(no.said).toBe("✗ The run cannot start here: Box cannot push to github.com/acme/product");
    expect(no.asked).toMatchObject([{ here: true, lands: true, place_origin: "git@github.com:acme/product.git" }]);
    expect((await ask(lands, { push_unknown: true })).said).toMatchObject({ unchecked: expect.arrayContaining(["whether this machine can push to this repository: not known"]) });
    expect((await ask(lands, { project_path: "/x", push_unknown: true }, { device_id: "box", name: "Box" })).said).toMatchObject({ unchecked: expect.arrayContaining([expect.stringContaining("whether Box can push to this repository: not known")]) });
    expect((await ask(lands, Promise.reject(new Error("no route")))).said).toMatchObject({ unchecked: expect.arrayContaining(["whether this machine can push to this repository: not known"]) });
    expect((await ask('takes="branch"', { refusal: "never asked" })).asked).toEqual([]);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});
