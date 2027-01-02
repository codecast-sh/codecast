// An approved change that Ship does not land, in the two flows that ask a person first (line.cast, prototype.cast).
// ct-116606: a person answered Ship, the ship command refused, and the run read as completed: nobody was told and
// `cast workflow resume` refused it. Each flow's own graph runs here from Ship with a project's ship command.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { resumeStation } from "./resumeFailed.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-wf-unlanded-");

const REFUSAL = "not merged: the worktree has uncommitted changes; ship lands commits, so commit or drop them first";

describe.each(["line", "prototype"] as const)("%s: an approved change Ship does not land", (flow) => {
  let tmpDir: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let calls: Array<{ route: string; body: any }>;
  let runId: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-unlanded-"));
    runId = `run-unlanded-${Math.random().toString(36).slice(2, 10)}`;
    spawnSync("git", ["init", "-q", tmpDir]);
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/work/get") return reply({ short_id: "ct-7", title: "Add the thing", status: "in_review" });
      if (route === "/cli/work/list") return reply([]);
      if (route === "/cli/work/create") return reply({ short_id: "ct-90" });
      return reply({ ok: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** The flow's own graph entered at Ship, whose command exits codes[i] on its i-th call and lands after the list. No command: Ship's pull request is still open after the wait. */
  const fromShip = (codes: number[] | null) => {
    const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES[flow]);
    for (const e of graph.edges) if (e.from === "start") e.to = "ship";
    const cast = path.join(tmpDir, "cast-stub");
    fs.writeFileSync(cast, `#!/bin/bash\ncase "$1 $2" in\n"ws path") echo "${tmpDir}";;\n"flow landed") ${codes ? "exit 0" : 'echo "The pull request https://github.com/o/r/pull/7 has not merged after 60m"; exit 2'};;\nesac\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(tmpDir, ".codecast"), { recursive: true });
    const n = path.join(tmpDir, "ship-n");
    fs.writeFileSync(path.join(tmpDir, "ship-cmd.sh"), `n=$(( $(cat "${n}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${n}"\ncodes=(${(codes ?? []).join(" ")})\nc=\${codes[$((n-1))]:-0}\n[ "$c" -eq 0 ] && echo "merged as abc123" || echo "${REFUSAL}"\nexit "$c"\n`);
    fs.writeFileSync(path.join(tmpDir, ".codecast", "line.toml"), codes ? `[line.commands]\nship = "bash ${path.join(tmpDir, "ship-cmd.sh")}"\n` : "");
    for (const id of ["ship", "watch"]) graph.nodes.get(id)!.script = graph.nodes.get(id)!.script!.replaceAll("cast ", `${cast} `);
    return graph;
  };
  const options = (more: Partial<RunOptions> = {}): RunOptions => ({ cwd: tmpDir, runId, taskId: "ct-7", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...more } as RunOptions);
  const progress = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress").map((c) => c.body);
  const end = () => progress().find((b) => b.run_status === "failed" || b.run_status === "completed");
  const shipRuns = () => progress().filter((b) => b.node_id === "ship" && (b.node_status === "failed" || b.node_status === "completed")).length;

  /** A machine stop with no role behind it: its owner alone is told, no task or blocker is filed, and the problem stays in review. */
  const expectOwnerTold = (words: string) => {
    const notes = calls.filter((c) => c.route === "/cli/work/comment").map((c) => c.body);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ short_id: "ct-7", comment_type: "note", to_owner: true });
    expect(notes[0].text).toContain(words);
    expect(calls.filter((c) => ["/cli/work/create", "/cli/work/dep", "/cli/decide"].includes(c.route))).toEqual([]);
    expect(calls.filter((c) => c.route === "/cli/work/update").map((c) => c.body.status)).toEqual(["in_review"]);
    expect(JSON.stringify(calls)).not.toContain("@release");
  };

  test("a refused ship fails the run and tells its owner, and the problem stays in review", async () => {
    expect(await runWorkflow(fromShip([1]), options())).toBe("failed");
    expect(end()).toMatchObject({ node_id: "unshipped", run_status: "failed" });
    expect(end().fail_reason).toContain(REFUSAL);
    expect(end().fail_reason).toContain("cast workflow resume ct-7 --at ship");
    expectOwnerTold(REFUSAL);
  }, 30_000);

  test("the failed run resumes at ship and lands", async () => {
    const graph = fromShip([1]);
    expect(await runWorkflow(graph, options())).toBe("failed");
    expect(resumeStation(graph, "ship", { runId, projectPath: tmpDir, here: true }).at).toBe("ship");
    calls = [];
    const resume = { status: "running", current_node_id: "ship", node_statuses: [{ node_id: "start", status: "completed", outcome: "success" }], visits_reset_at: Date.now() + 1 } as RunOptions["resume"];
    expect(await runWorkflow(graph, options({ resume }))).toBe("completed");
    expect(progress().filter((b) => b.node_status === "completed").map((b) => b.node_id)).toEqual(["ship", "watch", "exit"]);
  }, 30_000);

  test("still in line for the lease (exit 4): it asks again in its place and lands", async () => {
    expect(await runWorkflow(fromShip([4, 4]), options())).toBe("completed");
    expect(shipRuns()).toBe(3);
    expect(calls.some((c) => c.route === "/cli/work/create")).toBe(false);
  }, 30_000);

  test("a line still long after a day of asks fails the run at Still in line, and its owner hears", async () => {
    expect(await runWorkflow(fromShip(Array(38).fill(4)), options())).toBe("failed");
    expect(shipRuns()).toBe(37);
    expect(end()).toMatchObject({ node_id: "in_line", run_status: "failed" });
    expectOwnerTold("the line is still long");
  }, 120_000);

  test("a pull request still open after the wait raises no alarm", async () => {
    expect(await runWorkflow(fromShip(null), options())).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/work/create" || c.route === "/cli/work/comment")).toBe(false);
  }, 30_000);

  test("a project's own exit 5 is a refusal, never an open pull request", async () => {
    expect(await runWorkflow(fromShip([5]), options())).toBe("failed");
    expect(end()).toMatchObject({ node_id: "unshipped" });
  }, 30_000);
});
