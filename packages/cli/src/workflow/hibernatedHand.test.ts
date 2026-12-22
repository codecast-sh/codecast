// ct-116130: a change flow's driver pinned dormant on a person's approval card and ended its turn. Fifteen minutes on,
// the daemon parked its Agent SDK host (hibernation.ts DEFAULT_SDK_IDLE_PARK_MS), the row read not live, and the
// runner closed the station on that read with no outcome: the run went to "Not merged" while the card was still open
// (ct-114963 and ct-115904, 2026-12-21). A parked hand is asleep, not finished: the wake it named resumes it.
import { describe, test, expect, beforeEach, afterEach, setSystemTime, spyOn } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import nodeOs from "node:os";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-wf-hib-");

// The shape of Union's drive segment: one session station routed on the outcome it pins.
const graph = parseWorkflowSource(`digraph drive {
  start [shape=Mdiamond]
  drive [label="Drive the landing", backend=session, agent=claude, timeout=172800, prompt="land it"]
  merged [shape=Msquare, label="Merged"]
  stopped [shape=Msquare, label="Not merged", stop="$drive.json.why $last_error"]
  start -> drive
  drive -> merged [condition="drive.json.outcome = merged"]
  drive -> stopped
}`);

describe("workflow/runner (a hand the daemon parks while it waits on its wake)", () => {
  let tmpDir: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let calls: Array<{ route: string; body: any }>;
  let reads: number;
  let awakeShift: number;
  let awakeSpy: { mockRestore(): void };
  let loadSpy: { mockRestore(): void };
  // The row the hand shows on each inbox read, and its pin.
  let rowAt: (n: number) => Record<string, unknown>;
  let pinAt: (n: number) => Record<string, unknown>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-hib-"));
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    reads = 0;
    awakeShift = 0;
    const realAwake = performance.now.bind(performance);
    awakeSpy = spyOn(performance, "now").mockImplementation(() => realAwake() + awakeShift);
    loadSpy = spyOn(nodeOs, "loadavg").mockReturnValue([0, 0, 0]);
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/spawn") return reply({ conversation_id: "conv_hand", short_id: "jx7hand" });
      if (route === "/cli/inbox") {
        reads++;
        // The card waits more than 20 minutes: the machine is awake through it.
        if (reads === 5) { setSystemTime(new Date(Date.now() + 25 * 60_000)); awakeShift += 25 * 60_000; }
        return reply({ sessions: [{ id: "conv_hand", message_count: reads < 9 ? 90 : 120, ...rowAt(reads) }] });
      }
      if (route === "/cli/sessions/state/get") return reply(pinAt(reads));
      if (route === "/cli/work/get") return reply({ short_id: "ct-9", status: "in_progress" });
      return reply({ ok: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    loadSpy.mockRestore();
    setSystemTime();
    awakeSpy.mockRestore();
    globalThis.fetch = origFetch;
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true });
  });

  const run = () => runWorkflow(graph, { cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 } as RunOptions);
  const reached = (id: string) => calls.some((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === id);
  const dormant = { state: "ct-9 waits on Ashot's answer to approval card sd-1\nNext: the card's answer wakes this run", status: "dormant", at: 1 };
  const merged = { state: "Merged ct-9", status: "done", at: 2, result: JSON.stringify({ outcome: "merged" }) };

  // Every work state the server reports for a parked row (cliSessionClassifier): its heartbeat still beats as hibernated.
  test.each(["needs_input", "done", "idle", "dormant"])("a dormant hand parked as hibernated (work_state %s) waits for its wake, then routes on its answer", async (ws) => {
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 5 ? { work_state: "dormant", is_live: true, agent_status: "idle" }
      : n < 9 ? { work_state: ws, agent_status: "hibernated", hibernated_at: 1 }
      : { work_state: "done", is_live: true, agent_status: "idle" };
    pinAt = (n) => n < 9 ? dormant : merged;
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(reached("stopped")).toBe(false);
  }, 30000);

  // A person's answer to the card clears the hand's pin at once (pendingMessages.ts), while its row still reads parked
  // until the daemon has a new host up: the station waits for the hand to wake and answer.
  test.each(["working", "needs_input"])("a parked hand whose pin an answer cleared waits to wake (work_state %s), then routes on its answer", async (ws) => {
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 7 ? { work_state: "done", agent_status: "hibernated", hibernated_at: 1 }
      : n < 9 ? { work_state: ws, agent_status: "hibernated", hibernated_at: 1 }
      : n < 11 ? { work_state: "working", is_live: true, agent_status: "working" }
      : { work_state: "done", is_live: true, agent_status: "idle" };
    pinAt = (n) => n < 7 ? dormant : n < 11 ? { state: null, status: null, at: null } : merged;
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(reached("stopped")).toBe(false);
  }, 30000);

  // A runner restarted during the same wait finds the hand it left asleep: it waits on that hand, never kills it and
  // starts a second driver beside its open card.
  test.each(["needs_input", "done", "dormant"])("a resumed run reattaches to its dormant hand parked as hibernated (work_state %s)", async (ws) => {
    rowAt = (n) => n < 9 ? { work_state: ws, agent_status: "hibernated", hibernated_at: 1, thread_state_status: "dormant" }
      : { work_state: "done", is_live: true, agent_status: "idle", thread_state_status: "done" };
    pinAt = (n) => n < 9 ? dormant : merged;
    const resumed = await runWorkflow(graph, { cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, reviveGraceMs: 50, resumed: { node_id: "drive", hands: { drive: "conv_hand" } } } as unknown as RunOptions);
    expect(resumed).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(calls.some((c) => c.route === "/cli/sessions/kill")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/spawn")).toBe(false);
  }, 30000);
});
