// A run this machine cannot resume fails with why. Left live, the daemon's
// resume sweep launched a runner for it every few minutes that refused and
// exited (two runs on 2026-12-05, one standing at a node its flow had dropped).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseWorkflowSource } from "./parser";
import { resumeRefused } from "./runFailure";
import { runWorkflow } from "./runner";

describe("a resume this machine refuses", () => {
  let repo = "";
  const fetched = globalThis.fetch;
  const errorLog = console.error;
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "resume-refused-"));
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
    posts.length = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      posts.push({ url: String(url), body: structuredClone(JSON.parse(String(init?.body ?? "{}"))) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    console.error = () => {};
  });

  afterEach(() => {
    globalThis.fetch = fetched;
    console.error = errorLog;
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test("a run standing at a node its graph no longer has is reported failed, with why", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      decide [label="Decide", shape=hexagon]
      exit [shape=Msquare]
      start -> decide
      decide -> exit [label="[S] Ship"]
    }`);
    const outcome = await runWorkflow(graph, {
      cwd: repo, runId: "run-1", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1,
      resume: { status: "paused", current_node_id: "card__decide", node_statuses: [{ node_id: "start", status: "completed", completed_at: 1 }] },
    } as any);
    expect(outcome).toBe("invalid");
    const failed = posts.find((p) => p.url.endsWith("/cli/workflow-runs/progress") && p.body.run_status === "failed");
    expect(failed?.body).toMatchObject({
      run_id: "run-1",
      current_node_id: "card__decide",
      fail_reason: "cannot resume on this machine: the run stands at card__decide, which this graph does not have",
    });
  });

  test("the failure names no station when the run stood at none", () => {
    expect(resumeRefused(undefined, "its checkout /tmp/wt-1 is gone")).toEqual({
      current_node_id: "start",
      run_status: "failed",
      fail_reason: "cannot resume on this machine: its checkout /tmp/wt-1 is gone",
    });
  });
});
