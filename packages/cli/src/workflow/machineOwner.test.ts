// A run's own machinery failing reaches the role that answers for it as a task its problem waits on, and no stop of a
// run posts a decision card: a reject, a run out of rounds or one parked by hand leaves a blocker comment only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileMachineStop, machineStopLabel } from "./machineOwner.js";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-wf-machine-");

describe("fileMachineStop", () => {
  const stop = { owner: "@release", flow: "land", flowLabel: "Land", stopId: "unread", stopLabel: "Panel unread", why: "The panel record could not be read.", taskId: "ct-7", projectPath: "/repo" };

  test("files a task for the role, labelled for the stop, and blocks the problem on it", async () => {
    const calls: Array<[string, any]> = [];
    const owned = await fileMachineStop(async (route, body) => {
      calls.push([route, body]);
      return route === "/cli/work/list" ? [] : route === "/cli/work/create" ? { short_id: "ct-90" } : { ok: true };
    }, stop);
    expect(owned).toBe("ct-90");
    const made = calls.find(([r]) => r === "/cli/work/create")![1];
    expect(made).toMatchObject({ title: "Land: Panel unread", assignee: "@release", labels: [machineStopLabel("land", "unread")], project_path: "/repo" });
    expect(calls.at(-1)).toEqual(["/cli/work/dep", { short_id: "ct-7", blocked_by: "ct-90" }]);
  });

  test("a later stop the same way comments on the open task instead of filing another", async () => {
    const calls: Array<[string, any]> = [];
    const owned = await fileMachineStop(async (route, body) => {
      calls.push([route, body]);
      return route === "/cli/work/list" ? [{ short_id: "ct-80", status: "done", labels: [machineStopLabel("land", "unread")] }, { short_id: "ct-90", status: "open", labels: [machineStopLabel("land", "unread")] }] : { ok: true };
    }, stop);
    expect(owned).toBe("ct-90");
    expect(calls.some(([r]) => r === "/cli/work/create")).toBe(false);
    expect(calls.find(([r]) => r === "/cli/work/comment")![1]).toMatchObject({ short_id: "ct-90", comment_type: "note" });
    expect(calls.at(-1)).toEqual(["/cli/work/dep", { short_id: "ct-7", blocked_by: "ct-90" }]);
  });
  test("finds the open task whatever the case of the flow's name, as the server's label filter does", async () => {
    const calls: Array<[string, any]> = [];
    const owned = await fileMachineStop(async (route, body) => {
      calls.push([route, body]);
      return route === "/cli/work/list" ? [{ short_id: "ct-91", status: "open", labels: [machineStopLabel("land", "unread")] }] : { ok: true };
    }, { ...stop, flow: "Land" });
    expect(owned).toBe("ct-91");
    expect(calls.some(([r]) => r === "/cli/work/create")).toBe(false);
  });

  test("a lookup with no answer writes nothing, so no duplicate task is filed", async () => {
    const calls: Array<[string, any]> = [];
    const owned = await fileMachineStop(async (route, body) => {
      calls.push([route, body]);
      return route === "/cli/work/list" ? null : { short_id: "ct-92" };
    }, stop);
    expect(owned).toBeNull();
    expect(calls.map(([r]) => r)).toEqual(["/cli/work/list"]);
  });
});

describe("a run that stops", () => {
  let tmpDir: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let calls: Array<{ route: string; body: any }>;
  let task: Record<string, any>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-machine-"));
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    task = { short_id: "ct-7", status: "in_progress" };
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/work/get") return reply(task);
      if (route === "/cli/work/list") return reply([]);
      // As the server answers on an account that never mapped the folder: no team, so no such role (seen Dec 23).
      if (route === "/cli/work/create" && body.team_id !== "team1") return new Response(JSON.stringify({ error: "Uncaught Error: Nobody answers to @release in your personal workspace: only you and your own roles answer there.\n    at resolveAssigneeStr (../../convex/tasks.ts:367:18)" }), { status: 500 });
      if (route === "/cli/work/create") return reply({ short_id: "ct-90" });
      return reply({ ok: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const options = (): RunOptions => ({ cwd: tmpDir, runId: `run-${Date.now()}`, taskId: "ct-7", spawnerSession: "conv_spawner", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 } as RunOptions);

  const LAND = `digraph land {
      graph [label="Land", machine_owner="@release"]
      start [shape=Mdiamond]
      check [shape=parallelogram, script="exit 1"]
      unread [shape=Msquare, label="Panel unread", machine=true, stop="The panel record could not be read."]
      exit [shape=Msquare]
      start -> check
      check -> exit [condition="outcome = success"]
      check -> unread [condition="outcome = failure"]
    }`;

  test("at a machine stop, files the flow's machine owner a task in the stopped task's team and posts no card", async () => {
    task.workspace = "team:team1";
    const g = parseWorkflowSource(LAND);
    expect(g.machine_owner).toBe("@release");
    await runWorkflow(g, options());
    expect(calls.find((c) => c.route === "/cli/work/create")?.body).toMatchObject({ assignee: "@release", title: "Land: Panel unread", workspace: "team", team_id: "team1" });
    expect(calls.find((c) => c.route === "/cli/work/list")?.body).toMatchObject({ workspace: "team", team_id: "team1" });
    expect(calls.find((c) => c.route === "/cli/work/dep")?.body).toEqual({ api_token: "tok", short_id: "ct-7", blocked_by: "ct-90" });
    expect(calls.filter((c) => c.route === "/cli/decide")).toHaveLength(0);
  });

  test("a filing the server refuses says why on the task", async () => {
    task.workspace = "user:u1";
    await runWorkflow(parseWorkflowSource(LAND), options());
    const said = calls.find((c) => c.route === "/cli/work/comment")!.body.text;
    expect(said).toContain("could not be found or filed (");
    expect(said).toContain("Nobody answers to @release in your personal workspace");
    // Said outright: a private task's folder may be mapped to a team, which would read the stop.
    expect(calls.find((c) => c.route === "/cli/work/create")?.body).toMatchObject({ workspace: "personal" });
    expect(calls.some((c) => c.route === "/cli/work/dep")).toBe(false);
  });

  test("a flow that names no machine owner files nothing: the task stays in review and the run's owner is told", async () => {
    await runWorkflow(parseWorkflowSource(LAND.replace(`, machine_owner="@release"`, "")), options());
    expect(calls.filter((c) => c.route === "/cli/work/create" || c.route === "/cli/work/dep" || c.route === "/cli/decide")).toHaveLength(0);
    expect(calls.filter((c) => c.route === "/cli/work/update").at(-1)?.body).toMatchObject({ short_id: "ct-7", status: "in_review" });
    const note = calls.find((c) => c.route === "/cli/work/comment")!.body;
    expect(note).toMatchObject({ comment_type: "note", to_owner: true });
    expect(note.text).toContain("The panel record could not be read.");
  });

  test("a run out of rounds leaves a blocker and posts no card", async () => {
    const g = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [shape=parallelogram, script="true", max_visits=2]
      check [shape=parallelogram, script="exit 1"]
      exit [shape=Msquare]
      start -> build -> check
      check -> exit [condition="outcome = success"]
      check -> build [condition="outcome = failure", label="still red"]
    }`);
    await runWorkflow(g, options());
    expect(calls.filter((c) => c.route === "/cli/decide")).toHaveLength(0);
    expect(calls.filter((c) => c.route === "/cli/work/create")).toHaveLength(0);
    expect(calls.some((c) => c.route === "/cli/work/comment" && c.body.comment_type === "blocker")).toBe(true);
  });
});
