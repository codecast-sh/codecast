// A step with a command-line backend starts its agent under a name of its own and ends with it.
import { afterEach, expect, spyOn, test } from "bun:test";
import * as os from "node:os";
import * as runtimes from "../agents/runtime";
import { parseWorkflowSource } from "./parser";
import { runWorkflow } from "./runner";

const spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); });

test("a claude and a codex step each start their agent, and two runs of one flow never share its name", async () => {
  const started: string[] = [];
  spies.push(spyOn(runtimes, "detectRuntime").mockReturnValue({
    name: "fake",
    available: () => true,
    spawn: (o) => { started.push(o.sessionName); return { id: o.sessionName, taskShortId: "", runtime: "fake", spawnedAt: Date.now() }; },
    isAlive: () => false,
    getOutput: () => ({ text: "status: done", markers: { status: null, detail: "" } }),
    kill: () => {},
  }));
  // The step looks at its agent every ten seconds.
  const wait = globalThis.setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => wait(fn, Math.min(ms ?? 0, 5))) as unknown as typeof setTimeout));

  const flow = `digraph f { start [shape=Mdiamond]; one [prompt="a", backend="claude"]; two [prompt="b", backend="codex"]; done [shape=Msquare]; start -> one -> two -> done; }`;
  for (let run = 0; run < 2; run++) expect(await runWorkflow(parseWorkflowSource(flow), { cwd: os.tmpdir() })).toBe("completed");

  expect(started.map((s) => s.replace(/[0-9a-f]{8}$/, "#"))).toEqual(["wf-one-#", "wf-two-#", "wf-one-#", "wf-two-#"]);
  expect(new Set(started).size).toBe(4);
});
