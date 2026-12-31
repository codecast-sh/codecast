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
const drive = (timeoutSec: number) => parseWorkflowSource(`digraph drive {
  start [shape=Mdiamond]
  drive [label="Drive the landing", backend=session, agent=claude, timeout=${timeoutSec}, prompt="land it"]
  merged [shape=Msquare, label="Merged"]
  stopped [shape=Msquare, label="Not merged", stop="$drive.json.why $last_error"]
  start -> drive
  drive -> merged [condition="drive.json.outcome = merged"]
  drive -> stopped
}`);
const graph = drive(172800);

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
  // Minutes the machine is awake through before each inbox read, and the tasks the run reads.
  let minutesAt: (n: number) => number;
  let tasks: Record<string, Record<string, unknown>>;
  // What the nth status read says of the wake; null when the read fails. And whether the nth send to the hand goes through.
  let wakeStatus: (n: number) => string | null;
  let sendOk: (n: number) => boolean;
  // The end of the hand's transcript at the nth inbox read; null when the read of it fails.
  let tailAt: (n: number) => Array<Record<string, unknown>> | null;

  const sentToHand = () => calls.filter((c) => c.route === "/cli/messages/send" && c.body.to === "conv_hand");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-hib-"));
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    reads = 0;
    awakeShift = 0;
    wakeStatus = () => "delivered";
    sendOk = () => true;
    tailAt = () => [];
    // A card waits more than 20 minutes.
    minutesAt = (n) => n === 5 ? 25 : 0;
    tasks = { "ct-9": { short_id: "ct-9", status: "in_progress" } };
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
        const passed = minutesAt(reads) * 60_000;
        if (passed) { setSystemTime(new Date(Date.now() + passed)); awakeShift += passed; }
        return reply({ sessions: [{ id: "conv_hand", message_count: reads < 9 ? 90 : 120, stopped: null, ...rowAt(reads) }] });
      }
      if (route === "/cli/sessions/state/get") return reply(pinAt(reads));
      const down = () => new Response("{}", { status: 503 });
      if (route === "/cli/messages/send" && !sendOk(sentToHand().length)) return down();
      if (route === "/cli/messages/status") {
        const status = wakeStatus(calls.filter((c) => c.route === route).length);
        return status ? reply({ sends: [{ created_at: Date.now(), status }] }) : down();
      }
      if (route === "/cli/read") {
        const messages = tailAt(reads)?.slice(-body.tail);
        return messages ? reply({ conversation: { id: "conv_hand" }, messages }) : down();
      }
      if (route === "/cli/work/get") return reply(tasks[body.short_id] ?? null);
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

  const run = (g = graph) => runWorkflow(g, { cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 } as RunOptions);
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
  test.each(["needs_input", "done", "idle", "dormant"])("a resumed run reattaches to its dormant hand parked as hibernated (work_state %s)", async (ws) => {
    rowAt = (n) => n < 9 ? { work_state: ws, agent_status: "hibernated", hibernated_at: 1, thread_state_status: "dormant" }
      : { work_state: "done", is_live: true, agent_status: "idle", thread_state_status: "done" };
    pinAt = (n) => n < 9 ? dormant : merged;
    const resumed = await runWorkflow(graph, { cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, reviveGraceMs: 50, resumed: { node_id: "drive", hands: { drive: "conv_hand" } } } as unknown as RunOptions);
    expect(resumed).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(calls.some((c) => c.route === "/cli/sessions/kill")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/spawn")).toBe(false);
  }, 30000);

  // A parked hand whose task waits on another change keeps the node's clock stopped on every poll, not only the first.
  test.each(["needs_input", "done", "dormant"])("a parked hand whose task is blocked outlasts its station's limit (work_state %s)", async (ws) => {
    tasks = { "ct-9": { short_id: "ct-9", status: "in_progress", blocked_by: ["ct-8"] }, "ct-8": { short_id: "ct-8", status: "in_progress" } };
    minutesAt = (n) => n === 7 ? 300 : 0;
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 10 ? { work_state: ws, agent_status: "hibernated", hibernated_at: 1 }
      : { work_state: "done", is_live: true, agent_status: "idle" };
    pinAt = (n) => n < 10 ? dormant : merged;
    expect(await run(drive(4 * 3600))).toBe("completed");
    expect(reached("merged")).toBe(true);
  }, 30000);

  test("a parked hand whose task waits on nothing still ends at its station's limit", async () => {
    minutesAt = (n) => n === 7 ? 300 : 0;
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" } : { work_state: "needs_input", agent_status: "hibernated", hibernated_at: 1 };
    pinAt = () => dormant;
    expect(await run(drive(4 * 3600))).toBe("failed");
  }, 30000);

  // A hand waiting on its own background command (Union's `line land`, no card open) whose process died: the command
  // died with it, so the wake it named never comes. The daemon reports it stopped and brings no SDK host back itself.
  test("a dormant hand whose process died is woken once, then routes on its answer", async () => {
    minutesAt = (n) => n === 6 ? 10 : 0;
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 5 ? { work_state: "dormant", is_live: true, agent_status: "dormant" }
      : n < 9 ? { work_state: "needs_input", agent_status: "stopped" }
      : { work_state: "done", is_live: true, agent_status: "done" };
    pinAt = (n) => n < 9 ? dormant : merged;
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(sentToHand().length).toBe(1);
    expect(calls.some((c) => c.route === "/cli/sessions/kill")).toBe(false);
  }, 30000);

  test("a dormant hand whose process died and never comes back ends its station, never the 48 h limit", async () => {
    minutesAt = (n) => n > 5 ? 10 : 0;
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 5 ? { work_state: "dormant", is_live: true, agent_status: "dormant" }
      : { work_state: "needs_input", agent_status: "stopped", ...(kills() ? { stopped: { at: 1, cause: "cli:kill", by: null, run_id: "run-1", gone_at: 2, machine_away: false } } : {}) };
    pinAt = () => dormant;
    expect(await run()).toBe("failed");
    expect(sentToHand().length).toBe(1);
    expect(calls.some((c) => c.route === "/cli/sessions/kill" && c.body.session === "conv_hand")).toBe(true);
    expect(reads).toBeLessThan(20);
  }, 30000);

  // A silent daemon's dormant row reads stopped too (trustedAgentStatus). Its machine never takes the wake, and the hand
  // is alive: it is given up on only once a read says the wake left the queue, and the grace after that.
  const kills = () => calls.filter((c) => c.route === "/cli/sessions/kill").length;
  const backAt = (back: number) => {
    minutesAt = (n) => n >= 6 && n < back ? 10 : 0;
    rowAt = (n) => n < 3 ? { work_state: "working", is_live: true, agent_status: "working" }
      : n < 5 ? { work_state: "dormant", is_live: true, agent_status: "dormant" }
      : n < back ? { work_state: "needs_input", agent_status: "stopped" }
      : { work_state: "done", is_live: true, agent_status: "done" };
    pinAt = (n) => n < back ? dormant : merged;
  };
  test("a dormant hand whose daemon only went quiet is waited for while the wake is still queued", async () => {
    backAt(20);
    wakeStatus = () => "pending";
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect([sentToHand().length, kills()]).toEqual([1, 0]);
  }, 30000);

  test("a status read that fails while the wake is queued gives nobody up", async () => {
    backAt(20);
    wakeStatus = (n) => n % 2 ? null : "pending";
    expect(await run()).toBe("completed");
    expect(kills()).toBe(0);
  }, 30000);

  test("a wake that fails to send is sent again under the same id, and the hand is given its grace after it lands", async () => {
    backAt(11);
    sendOk = (n) => n > 2;
    expect(await run()).toBe("completed");
    expect(kills()).toBe(0);
    expect(sentToHand().length).toBe(3);
    expect(new Set(sentToHand().map((c) => c.body.client_id)).size).toBe(1);
  }, 30000);

  test("a wake delivered after a long queue gives the hand its grace from the delivery", async () => {
    backAt(16);
    wakeStatus = (n) => n < 8 ? "pending" : "delivered";
    expect(await run()).toBe("completed");
    expect(kills()).toBe(0);
  }, 30000);

  // ct-120442: codecast restarted under a driver that had waited 18.7 h, and for one read the row lost "hibernated" and
  // read live and done, with the dormant pin it had all along. The run took that pin for its answer and ended Not merged.
  const working = { work_state: "working", is_live: true, agent_status: "working" };
  const parked = { work_state: "done", agent_status: "hibernated", hibernated_at: 1, thread_state_status: "dormant" };
  const misread = { work_state: "done", is_live: true, agent_status: "dormant", hibernated_at: 1, thread_state_status: "dormant" };
  const answered = { work_state: "done", is_live: true, agent_status: "idle", thread_state_status: "done", message_count: 120 };
  const PIN_AT = Date.UTC(2026, 11, 27, 19, 49, 48);
  const pin = { ...dormant, at: PIN_AT };
  const after = (seconds: number) => new Date(PIN_AT + seconds * 1000).toISOString();
  // The turn that pinned: its brief, the pin's own tool result and the words it ended on, which land after the pin.
  const pinningTurn = [
    { role: "user", content: "land it", timestamp: after(-600) },
    { role: "assistant", content: "", tool_calls: [{ name: "Bash" }], timestamp: after(-1) },
    { role: "user", content: "", tool_results: [{ content: "pinned" }], timestamp: after(1) },
    { role: "assistant", content: "Waiting on the card.", timestamp: after(90) },
  ];
  const resume = () => runWorkflow(graph, { cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, reviveGraceMs: 50, resumed: { node_id: "drive", hands: { drive: "conv_hand" } } } as unknown as RunOptions);

  describe.each([1, 10])("a parked hand that reads live and done for %i read(s) after a restart", (times) => {
    beforeEach(() => { minutesAt = () => 0; tailAt = () => pinningTurn; });

    test("stays on the pin the run has seen it wait on, then routes on its answer", async () => {
      rowAt = (n) => ({ message_count: 90, ...(n < 3 ? working : n < 6 ? parked : n < 6 + times ? misread : n < 8 + times ? parked : answered) });
      pinAt = (n) => n < 8 + times ? pin : merged;
      expect(await run()).toBe("completed");
      expect([reached("merged"), reached("stopped")]).toEqual([true, false]);
      expect(reads).toBe(8 + times);
    }, 30000);

    // The restart also syncs what the turn wrote after its pin, so the transcript grows with no turn begun.
    test("stays on the pin when the rest of the turn that pinned is synced with the misread", async () => {
      rowAt = (n) => ({ message_count: n < 6 ? 90 : 92, ...(n < 3 ? working : n < 6 ? parked : n < 6 + times ? misread : n < 8 + times ? parked : answered) });
      pinAt = (n) => n < 8 + times ? pin : merged;
      expect(await run()).toBe("completed");
      expect([reached("merged"), reached("stopped")]).toEqual([true, false]);
      expect(reads).toBe(8 + times);
    }, 30000);

    test("stays on it under a runner started again, which has not seen the wait", async () => {
      rowAt = (n) => ({ message_count: 90, ...(n <= 1 + times ? misread : n < 4 + times ? parked : answered) });
      pinAt = (n) => n < 4 + times ? pin : merged;
      expect(await resume()).toBe("completed");
      expect([reached("merged"), reached("stopped")]).toEqual([true, false]);
      expect(calls.some((c) => c.route === "/cli/spawn" || c.route === "/cli/sessions/kill")).toBe(false);
      // The transcript is read once for as long as it does not move.
      expect(calls.filter((c) => c.route === "/cli/read").length).toBe(1);
    }, 30000);
  });

  // A turn can work on for a while after its pin.
  test.each(["seen by this runner", "found by one started again"])("a pin that forty tool calls of its own turn follow stands (%s)", async (who) => {
    minutesAt = () => 0;
    const calling = Array.from({ length: 40 }, (_, i) => ({ role: "assistant", content: "", tool_calls: [{ name: "Bash" }], timestamp: after(2 + i) }));
    tailAt = () => [...pinningTurn.slice(0, 3), ...calling, pinningTurn[3]];
    const again = who.startsWith("found");
    rowAt = (n) => ({ message_count: 90, ...(again || n >= 6 ? n < 9 ? misread : answered : n < 3 ? working : parked) });
    pinAt = (n) => n < 9 ? pin : merged;
    expect(await (again ? resume() : run())).toBe("completed");
    expect([reached("merged"), reads]).toEqual([true, 9]);
  }, 30000);

  test("a runner started again waits while the transcript cannot be read", async () => {
    minutesAt = () => 0;
    rowAt = (n) => ({ message_count: 90, ...(n < 6 ? misread : answered) });
    pinAt = (n) => n < 6 ? pin : merged;
    tailAt = (n) => n < 4 ? null : pinningTurn;
    expect(await resume()).toBe("completed");
    expect(reached("merged")).toBe(true);
  }, 30000);

  // The harness writes rows of its own after a turn (its figures, a recap): no turn began.
  test("a system row long after the pin ends nothing", async () => {
    minutesAt = () => 0;
    rowAt = (n) => ({ message_count: 90, ...(n < 6 ? misread : answered) });
    pinAt = (n) => n < 6 ? pin : merged;
    tailAt = () => [...pinningTurn, { role: "system", content: "Recap", timestamp: after(1800) }];
    expect(await resume()).toBe("completed");
    expect(reached("merged")).toBe(true);
  }, 30000);

  test("a pin that cannot be read during that wait ends nothing", async () => {
    minutesAt = () => 0;
    rowAt = (n) => ({ message_count: 90, ...(n < 3 ? working : n < 6 ? parked : n < 9 ? misread : answered) });
    pinAt = (n) => n < 6 ? pin : n < 9 ? null as any : merged;
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
  }, 30000);

  // What does end the wait: something new from the hand, from a person, or its end.
  describe("the wait still ends at once", () => {
    // Row `n` is the first that carries the news.
    const NEWS = 7;
    beforeEach(() => { minutesAt = () => 0; });
    const waitThen = (news: Record<string, unknown>, pinned: Record<string, unknown> = pin) => {
      rowAt = (n) => ({ message_count: 90, ...(n < 3 ? working : n < NEWS ? parked : { ...misread, ...news }) });
      pinAt = (n) => n < NEWS ? pin : pinned;
    };

    test("when it pins done", async () => {
      waitThen({ thread_state_status: "done" }, merged);
      expect(await run()).toBe("completed");
      expect([reached("merged"), reads]).toEqual([true, NEWS]);
    }, 30000);

    test("when it is killed", async () => {
      waitThen({ is_killed: true, is_live: false, work_state: "idle", agent_status: "stopped" });
      await run();
      expect([reached("merged"), reads]).toEqual([false, NEWS]);
    }, 30000);

    // A question is read twice before it counts, as for any live hand.
    test("when it has an open question", async () => {
      waitThen({ awaiting_input: true, work_state: "needs_input" });
      await run();
      expect([reached("stopped"), reads]).toEqual([true, NEWS + 1]);
    }, 30000);

    // Everything a further turn can begin with, as the transcript shows it.
    const closing = { role: "assistant", content: "Landed.", timestamp: after(3660) };
    const furtherTurns: Array<[string, Array<Record<string, unknown>>]> = [
      ["a background task's notice", [{ role: "user", content: "<task-notification><status>completed</status></task-notification>", timestamp: after(3600) }, closing]],
      ["a monitor's event", [{ role: "user", content: "<task-notification><event>merged</event></task-notification>", timestamp: after(3600) }, closing]],
      ["a trigger", [{ role: "user", content: "<scheduled-task title=\"Check\">look</scheduled-task>", timestamp: after(3600) }, closing]],
      ["a wake of the harness's own", [{ role: "system", content: "look again", timestamp: after(3600) }, closing]],
      ["a prompt the transcript leaves out", [closing]],
    ];

    test.each(furtherTurns)("when it ended a further turn without pinning again, begun by %s", async (_by, turn) => {
      waitThen({ message_count: 96, agent_status: "done" });
      tailAt = () => [...pinningTurn, ...turn];
      await run();
      expect([reached("stopped"), reads]).toEqual([true, NEWS]);
    }, 30000);

    test.each(furtherTurns)("under a runner started again, when a turn began after the pin by %s", async (_by, turn) => {
      rowAt = () => ({ message_count: 96, ...misread });
      pinAt = () => pin;
      tailAt = () => [...pinningTurn, ...turn];
      await resume();
      // One read finds the hand, the next settles it.
      expect([reached("stopped"), reads]).toEqual([true, 2]);
    }, 30000);

    // The row of a hand that ended such a turn can keep the old pin's "dormant" for a while, read needs_input, or park,
    // before it reads done: none of that says the pin still stands, whoever runs the wait (ct-120442's review).
    const between: Array<[string, Record<string, unknown>, number]> = [
      ["one dormant read", { ...misread, work_state: "dormant" }, 1],
      ["four dormant reads", { ...misread, work_state: "dormant" }, 4],
      ["three needs_input reads", { ...misread, work_state: "needs_input" }, 3],
      ["two parked reads", parked, 2],
    ];
    describe.each(between)("when it ended a further turn and %s came before done", (_what, quiet, times) => {
      const turn = furtherTurns[0][1];
      const TURN = 6;
      // A run that never settles meets the station's limit here instead of hanging.
      beforeEach(() => { minutesAt = (n) => n === 60 ? 49 * 60 : 0; });
      test("under the runner that saw the wait", async () => {
        rowAt = (n) => ({ message_count: n < TURN ? 90 : n === TURN ? 94 : 96, ...(n < 3 ? working : n < TURN ? parked : n === TURN ? working : n <= TURN + times ? quiet : misread) });
        pinAt = () => pin;
        tailAt = () => [...pinningTurn, ...turn];
        await run();
        expect([reached("stopped"), reads]).toEqual([true, TURN + times + 1]);
      }, 30000);

      test("under a runner started again", async () => {
        rowAt = (n) => ({ message_count: 96, ...(n <= 1 + times ? quiet : misread) });
        pinAt = () => pin;
        tailAt = () => [...pinningTurn, ...turn];
        await resume();
        expect([reached("stopped"), reads]).toEqual([true, times + 2]);
      }, 30000);

      test("and a hand still parked on its pin goes on waiting through the same reads", async () => {
        rowAt = (n) => ({ message_count: n < TURN ? 90 : 92, ...(n < 3 ? working : n < TURN ? parked : n <= TURN + times ? quiet : n < 14 ? misread : answered) });
        pinAt = (n) => n < 14 ? pin : merged;
        tailAt = () => pinningTurn;
        expect(await run()).toBe("completed");
        expect([reached("merged"), reads]).toEqual([true, 14]);
      }, 30000);
    });

    test("under a runner started again, when everything it can read came long after the pin", async () => {
      rowAt = () => ({ message_count: 400, ...misread });
      pinAt = () => pin;
      tailAt = () => [{ role: "assistant", content: "Landed.", timestamp: after(3660) }];
      await resume();
      expect([reached("stopped"), reads]).toEqual([true, 2]);
    }, 30000);
  });

  // The stamp of a park outlives a process that died, so it proves no park: such a hand is still woken.
  test("a hand that died with its park's stamp still on the row is woken", async () => {
    minutesAt = (n) => n === 6 ? 10 : 0;
    rowAt = (n) => ({ message_count: 90, ...(n < 3 ? working : n < 5 ? parked : n < 9 ? { work_state: "done", agent_status: "stopped", hibernated_at: 1, thread_state_status: "dormant" } : answered) });
    pinAt = (n) => n < 9 ? pin : merged;
    expect(await run()).toBe("completed");
    expect(sentToHand().length).toBe(1);
  }, 30000);
});
