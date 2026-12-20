import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow } from "./runner.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { captureConsole, makeTmpDir } from "../test-helpers/workflowRunner.js";
isolateCodecastDirEachTest("cast-wf-state-");

// A person's own words reach the run behind the server's lead (gateReply.ts): they pick no option, even when they open
// with a key's letter, and every reader past the match gets them without the lead.
describe("workflow/runner (own words at a gate)", () => {
  let tmpDir: string;
  let cap: ReturnType<typeof captureConsole>;
  let origFetch: typeof fetch;
  let gates: any[];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    cap = captureConsole();
    origFetch = globalThis.fetch;
    gates = [];
    const replies = ["(in their own words) A few concerns before this goes: who reads the log?", "R"];
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      if (route === "/cli/workflow-runs/gate") gates.push(JSON.parse(init?.body || "{}"));
      const body = route === "/cli/workflow-runs/poll-gate" ? { status: "running", gate_response: replies[Math.min(gates.length, replies.length) - 1] } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    cap.restore();
    fs.rmSync(tmpDir, { recursive: true });
  });

  test("words that open with a key's letter do not approve; the presenter hears them as written and the card asks again", async () => {
    const g = parseWorkflowSource(`digraph g {
      start  [shape=Mdiamond]
      plan   [shape=parallelogram, script="echo heard: $human.gate.question"]
      review [shape=hexagon, label="Review", asker=plan, prompt="Ship it?\n$plan.output"]
      fix    [shape=parallelogram, script="true"]
      exit   [shape=Msquare]
      start  -> plan -> review
      review -> exit [label="[A] Approve"]
      review -> fix  [label="[R] Revise"]
      fix    -> exit
    }`);
    const outcome = await runWorkflow(g, { cwd: tmpDir, runId: "run-1", apiToken: "tok", convexSiteUrl: "https://convex.test" });
    expect(outcome).toBe("completed");
    // The words went back to the presenter as its question, without the lead, and the card was asked again.
    expect(gates.length).toBe(2);
    expect(gates[1].prompt).toBe("Ship it?\nheard: A few concerns before this goes: who reads the log?");
  }, 20000);
});
