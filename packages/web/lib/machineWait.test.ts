import { describe, expect, test } from "bun:test";
import { notTheMachine } from "../../shared/contracts/__fixtures__/notTheMachine";
import { keepsPinAt, machineLine, machineWaitCause, machineWaitDetail, machineWaitReason, freshMachineWaits, machineWaitStatusLabel, machineWaitTitle, rowBlock, undeliveredLine, waitingByMachine, waitingFirst } from "./machineWait";
import { moveRefusal, moveTargetsForWait } from "./machineWaitMove";
import { sessionCardLine } from "./sessionCardLine";
import { statusFailure, sessionStatusOf } from "./sessionStatus";
import { threadStateView } from "./threadState";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A session parked by its own word on a machine that stopped serving it. */
const row = (over: Record<string, any> = {}): any => ({
  _id: "a", status: "active", agent_type: "claude_code", message_count: 9, title: "Weekly report", owner_device_id: "mac",
  updated_at: NOW - 5 * HOUR, agent_status: "stopped", last_heartbeat: NOW - 6 * HOUR, daemon_alive_until: NOW - 6 * HOUR,
  has_pending: true, pending_since: NOW - 5 * HOUR, is_unresponsive: true,
  thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: NOW - 6 * HOUR, last_turn_at: NOW - 6 * HOUR - MIN, last_turn_origin: "machine",
  ...over,
});
const placed = { bucket: "needs_input", state: "needs_input" as const };

describe("a card whose machine does not serve it", () => {
  test("a parked row keeps its pin and shows no fault", () => {
    expect(keepsPinAt(row(), NOW)).toBe(true);
    expect(statusFailure(row(), NOW)).toBeNull();
    expect(undeliveredLine(row(), NOW)).toBeNull();
  });

  test("a person's waiting message is the row's ask", () => {
    const r = row({ person_waiting_since: NOW - 2 * HOUR });
    expect(undeliveredLine(r, NOW)).toBe("Message not delivered · 2h");
    expect(sessionStatusOf({ row: r, placement: placed, now: NOW })).toBe("needs_you");
    expect(statusFailure(r, NOW)).toBeNull();
    expect(sessionCardLine({ row: r, status: "needs_you", now: NOW }).reason).toBe("Message not delivered · 2h");
  });

  test("a terminal dialog names its machine, until the next message", () => {
    const r = row({ dialog_count: 9, dialog_key: "mac:1", dialog_machine: "Studio Mac", awaiting_input: true, person_waiting_since: NOW - 2 * HOUR });
    expect(machineLine(r, NOW)).toBe("Dialog on Studio Mac");
    expect(sessionCardLine({ row: r, status: "needs_you", now: NOW }).reason).toBe("Dialog on Studio Mac");
    expect(machineLine({ ...r, dialog_machine: null }, NOW)).toBe("Dialog open");
    const recovers = { ...r, pending_api_error: true, pending_api_error_kind: "limit", recovery_until: NOW + HOUR };
    expect(sessionStatusOf({ row: recovers, placement: placed, now: NOW })).toBe("needs_you");
    expect(sessionCardLine({ row: recovers, status: "needs_you", now: NOW }).reason).toBe("Dialog on Studio Mac");
    expect(machineLine({ ...r, message_count: 10, awaiting_input: false }, NOW)).toBe("Message not delivered · 2h");
  });

  test("a row that declared nothing says the same", () => {
    expect(undeliveredLine(row({ thread_state: null, thread_state_status: null }), NOW)).toBe("Message not delivered · 5h");
    expect(undeliveredLine(row({ thread_state: null, thread_state_status: null, pending_hold_reason: "resuming this session keeps failing" }), NOW)).toBe("Its session won't start · 5h");
  });

  test("a message sent a moment ago is on its way", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - MIN }), NOW)).toBeNull();
  });

  test("a machine that serves the session is still delivering", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - 5 * MIN, agent_status: "idle", last_heartbeat: NOW, daemon_alive_until: NOW + MIN, updated_at: NOW, is_unresponsive: false }), NOW)).toBeNull();
  });

  // A person's five hour old message, on a parked row and on one that declared nothing.
  for (const [why, held] of notTheMachine(NOW)) test(`the message is not called undelivered when ${why}`, () => {
    for (const pin of [{}, { thread_state: null, thread_state_status: null }]) {
      const r = row({ person_waiting_since: NOW - 5 * HOUR, ...pin });
      expect(undeliveredLine(r, NOW)).toBe("Message not delivered · 5h");
      expect(undeliveredLine({ ...r, ...held }, NOW)).toBeNull();
      expect(sessionCardLine({ row: { ...r, ...held }, status: "needs_you", now: NOW }).reason ?? "").not.toContain("not delivered");
      expect(waitingByMachine([{ ...r, ...held }], new Set(["mac"]), NOW)).toEqual([]);
    }
  });

  test("a message queued behind a turn counts from the end of that turn", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - 5 * HOUR, turn_completed_at: NOW - HOUR }), NOW)).toBe("Message not delivered · 1h");
  });

  test("a session at a prompt or an account banner holds its own queue", () => {
    const r = row({ person_waiting_since: NOW - 5 * HOUR });
    expect(undeliveredLine({ ...r, agent_status: "permission_blocked", last_heartbeat: NOW }, NOW)).toBeNull();
    expect(undeliveredLine({ ...r, pending_api_error: true }, NOW)).toBeNull();
  });
});

describe("the line for a machine", () => {
  test("a finished subagent inside its parent's process waits on no machine", () => {
    const quiet = { has_pending: false, pending_since: null, last_role_is_user: true, thread_state: null, thread_state_status: null, agent_status: null, last_heartbeat: null };
    const waiting = (over: Record<string, any>) => waitingByMachine([row({ ...quiet, ...over })], new Set(["mac"]), NOW);
    expect(waiting({ session_id: "0b6e2c1a-uuid", runs_in_parent: false })).toHaveLength(1);
    expect(waiting({ session_id: "agent-a1b2c3d4e5", runs_in_parent: true })).toEqual([]);
    expect(waiting({ session_id: "agent-a1b2c3d4e5" })).toEqual([]);
    // A message somebody queued for it is still undelivered.
    expect(waiting({ session_id: "agent-a1b2c3d4e5", runs_in_parent: true, has_pending: true, pending_since: NOW - HOUR })).toHaveLength(1);
  });

  test("a session a person stashed waits on no machine, unless a message is queued for it", () => {
    const unanswered = { has_pending: false, pending_since: null, last_role_is_user: true, session_id: "0b6e2c1a-uuid", thread_state: null, thread_state_status: null };
    const waiting = (over: Record<string, any>) => waitingByMachine([row({ ...unanswered, ...over })], new Set(["mac"]), NOW);
    expect(waiting({})).toHaveLength(1);
    expect(waiting({ inbox_stashed_at: NOW - HOUR })).toEqual([]);
    expect(waiting({ inbox_stashed_at: NOW - HOUR, has_pending: true, pending_since: NOW - 30 * MIN })).toHaveLength(1);
  });

  // Its process ended before its last lines synced, so last_role_is_user stays true (8 of 13 rows on 2026-12-26).
  test("a session that closed its last turn by its own word waits on no machine", () => {
    const quiet = { has_pending: false, pending_since: null, last_role_is_user: true, session_id: "0b6e2c1a-uuid", last_turn_at: NOW - 5 * HOUR, thread_state_at: NOW - 5 * HOUR + MIN };
    const waiting = (over: Record<string, any>) => waitingByMachine([row({ ...quiet, ...over })], new Set(["mac"]), NOW);
    for (const thread_state_status of ["done", "dormant", "blocked"]) expect(waiting({ thread_state_status })).toEqual([]);
    // Still mid turn by its own word, pinned before a later turn, or with a message queued: it waits.
    expect(waiting({ thread_state_status: "working" })).toHaveLength(1);
    expect(waiting({ thread_state_status: "done", thread_state_at: NOW - 6 * HOUR })).toHaveLength(1);
    expect(waiting({ thread_state_status: "done", has_pending: true, pending_since: NOW - HOUR })).toHaveLength(1);
  });

  test("a message sent moments ago is not listed beside one that is stuck", () => {
    const [wait] = waitingByMachine([row(), row({ _id: "new", pending_since: NOW - MIN })], new Set(["mac"]), NOW);
    expect(wait.rows.map((r) => r.row._id)).toEqual(["a"]);
  });

  // The row still stores is_unresponsive: true, as one fetched before the rule did.
  test("that finished subagent's own card reads done, not failed", () => {
    const quiet = { is_subagent: true, has_pending: false, pending_since: null, last_role_is_user: true, thread_state: null, thread_state_status: null, agent_status: null, last_heartbeat: null };
    const inParent = row({ ...quiet, session_id: "agent-ab12", runs_in_parent: true });
    const ownProcess = row({ ...quiet, session_id: "0b6e2c1a-uuid", runs_in_parent: false });
    expect(statusFailure(inParent, NOW)).toBeNull();
    expect(sessionStatusOf({ row: inParent, placement: placed, now: NOW, nested: true })).toBe("done");
    expect(statusFailure(ownProcess, NOW)).toEqual({ label: "Unresponsive" });
  });

  test("names the machine, how many wait and the longest wait", () => {
    const rows = [row(), row({ _id: "b", pending_since: NOW - HOUR }), row({ _id: "c", has_pending: false })];
    const [wait, ...rest] = waitingByMachine(rows, new Set(["mac"]), NOW);
    expect(rest).toEqual([]);
    expect(wait.rows.map((r) => r.row._id)).toEqual(["a", "b"]);
    expect(machineWaitTitle("Studio Mac")).toBe("Studio Mac isn't responding");
    expect(machineWaitTitle("Studio Mac", "offline")).toBe("Studio Mac is offline");
    expect(machineWaitTitle("Studio Mac", "overloaded")).toBe("Studio Mac is overloaded");
    expect(machineWaitTitle("Studio Mac", "stalled")).toBe("Studio Mac hasn't picked up its messages");
    expect(machineWaitStatusLabel("offline")).toBe("Offline");
    expect(machineWaitStatusLabel("overloaded")).toBe("Overloaded");
    expect(machineWaitStatusLabel("stalled")).toBe("Not picked up");
    expect(machineWaitStatusLabel("unreachable")).toBe("Unreachable");
    expect(machineWaitReason(null)).toBe("unreachable");
    expect(machineWaitReason({ online: false })).toBe("offline");
    expect(machineWaitReason({ online: true, loop_freeze_1h_ms: 150_000 })).toBe("overloaded");
    expect(machineWaitReason({ online: true, loop_freeze_1h_ms: 5_000 })).toBe("stalled");
    expect(machineWaitDetail(wait, NOW)).toBe("2 sessions waiting · 5h");
    expect(machineWaitDetail({ ...wait, rows: wait.rows.slice(0, 1) }, NOW)).toBe("1 session waiting · 5h");
  });

  test("auto-open surfaces fresh waits, respects snooze, and leaves multi-day waits behind the pill", () => {
    const wait = (...ages: number[]) => [{ rows: ages.map((age) => ({ row: {}, since: NOW - age })) }];
    expect(freshMachineWaits([], 0, NOW)).toHaveLength(0);
    // Fresh wait (< 24h, >= 15m) auto-opens when not snoozed.
    expect(freshMachineWaits(wait(2 * HOUR), 0, NOW)).toHaveLength(1);
    // Multi-day wait stays quietly tucked behind the header pill.
    expect(freshMachineWaits(wait(72 * HOUR), 0, NOW)).toHaveLength(0);
    // Active 24h snooze hides existing waits...
    expect(freshMachineWaits(wait(5 * HOUR), NOW - HOUR, NOW)).toHaveLength(0);
    // ...unless a NEW session started waiting after snooze and stayed stuck >= 15m.
    expect(freshMachineWaits(wait(5 * HOUR, 10 * MIN), NOW - HOUR, NOW)).toHaveLength(0);
    expect(freshMachineWaits(wait(5 * HOUR, 20 * MIN), NOW - HOUR, NOW)).toHaveLength(1);
  });

  test("moveTargetsForWait ranks eligible machines, checks checkout overlap, and never defaults to reserved/CI boxes", () => {
    const dev = (device_id: string, extra: Record<string, any> = {}): any => ({
      device_id, label: device_id, platform: "darwin", last_seen: NOW, is_remote: false, local_project_roots: [], online: true, ...extra,
    });
    const offlineMac = dev("old-mac", { online: false });
    const localMac = dev("local-mac", { online: true, display_name: "MacBook Pro", local_project_roots: ["/repo"] });
    const ciBox = dev("ci-box", { online: true, reserved_for: "ci: codecast-sh/codecast pool" });
    const reservedMac = dev("res-mac", { online: true, reserved_for: "needs-claude-login" });
    const cloudBox = dev("cloud-1", { platform: "linux", is_remote: true, online: true, display_name: "Worker 1", local_project_roots: ["/home/u/repo"] });
    const all = [offlineMac, localMac, ciBox, reservedMac, cloudBox];
    const sessions = [row({ _id: "s1", owner_device_id: "old-mac", project_path: "/repo" })];

    const res = moveTargetsForWait("old-mac", sessions, all, all, "local-mac", NOW);
    // CI boxes are completely excluded; offline laptop → online local succeeds; offline laptop → cloud is refused.
    expect(res.options.find((o) => o.device.device_id === "ci-box")).toBeUndefined();
    expect(res.defaultTarget?.device_id).toBe("local-mac");
    expect(res.options.find((o) => o.device.device_id === "local-mac")?.movableCount).toBe(1);
    expect(res.options.find((o) => o.device.device_id === "cloud-1")?.movableCount).toBe(0);
    expect(res.options.find((o) => o.device.device_id === "cloud-1")?.disabledReason).toBeTruthy();

    // Online laptop moving out prefers named cloud worker holding the repo over an unnamed local box with 0 matching repos.
    const unnamed = dev("6962-a", { label: "macOS - 6962", online: true, local_project_roots: ["/other"] });
    const onlineMac = dev("main-mac", { online: true, display_name: "Main Mac" });
    const onlineSessions = [row({ _id: "s2", owner_device_id: "main-mac", project_path: "/Users/a/repo" })];
    const resOnline = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, unnamed, reservedMac, cloudBox], [onlineMac, unnamed, reservedMac, cloudBox], "main-mac", NOW);
    expect(resOnline.defaultTarget?.device_id).toBe("cloud-1");

    // Reserved-only targets never auto-select a defaultTarget.
    const resReservedOnly = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, reservedMac], [onlineMac, reservedMac], "main-mac", NOW);
    expect(resReservedOnly.defaultTarget).toBeNull();
    expect(resReservedOnly.options).toHaveLength(1);
    expect(resReservedOnly.options[0].reserved).toBe(true);

    // Remote reserved, line and team workers stay a hand pick in the reserved group, never the default.
    const worker = (id: string, extra: Record<string, any>) => dev(id, { platform: "linux", is_remote: true, local_project_roots: ["/home/u/repo"], ...extra });
    const workers = [worker("res-1", { reserved_for: "Union line" }), worker("line-1", { line_host: true }), worker("team-1", { infrastructure: true })];
    const resWorkers = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, ...workers], [onlineMac, ...workers], "main-mac", NOW, undefined, new Set(["team-1"]));
    expect(resWorkers.options.map((o) => o.device.device_id).sort()).toEqual(["line-1", "res-1", "team-1"]);
    expect(resWorkers.options.every((o) => o.reserved)).toBe(true);
    expect(resWorkers.options.find((o) => o.device.device_id === "line-1")?.movableCount).toBe(1);
    expect(resWorkers.defaultTarget).toBeNull();

    // Stuck or overloaded targets sink below healthy targets and are never auto-selected as defaultTarget.
    const stuckWorker = dev("stuck-worker", { platform: "linux", is_remote: true, online: true, display_name: "Worker A", local_project_roots: ["/home/u/repo"] });
    const overloadedWorker = dev("over-worker", { platform: "linux", is_remote: true, online: true, display_name: "Worker B", loop_freeze_1h_ms: 180_000, local_project_roots: ["/home/u/repo"] });
    const healthyWorker = dev("healthy-worker", { platform: "linux", is_remote: true, online: true, display_name: "Worker C", local_project_roots: ["/home/u/repo"] });
    const stuckReasons = new Map<string, "stalled">([["stuck-worker", "stalled"]]);
    const resAvoidStuck = moveTargetsForWait(
      "main-mac",
      onlineSessions,
      [onlineMac, stuckWorker, overloadedWorker, healthyWorker],
      [onlineMac, stuckWorker, overloadedWorker, healthyWorker],
      "main-mac",
      NOW,
      stuckReasons,
    );
    expect(resAvoidStuck.defaultTarget?.device_id).toBe("healthy-worker");
    expect(resAvoidStuck.options.find((o) => o.device.device_id === "stuck-worker")?.stuckReason).toBe("stalled");
    expect(resAvoidStuck.options.find((o) => o.device.device_id === "over-worker")?.stuckReason).toBe("overloaded");

    // When only stuck machines are movable, defaultTarget is null (hand-pick only).
    const resOnlyStuck = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, stuckWorker], [onlineMac, stuckWorker], "main-mac", NOW, stuckReasons);
    expect(resOnlyStuck.defaultTarget).toBeNull();

    // Concise disabledReason tags + full disabledDetail tooltip for offline source → cloud and cloud → cloud.
    const cloudOption = res.options.find((o) => o.device.device_id === "cloud-1");
    expect(cloudOption?.disabledReason).toBe("source offline");
    expect(cloudOption?.disabledDetail).toContain("offline");
    const cloudSessions = [row({ _id: "c1", owner_device_id: "cloud-1", project_path: "/home/u/repo" })];
    const cloudToCloud = moveTargetsForWait("cloud-1", cloudSessions, [cloudBox, healthyWorker], [cloudBox, healthyWorker], null, NOW);
    expect(cloudToCloud.options[0].disabledReason).toBe("cloud→cloud");

    // Team / teammate machines are NEVER auto-selected as defaultTarget, even when
    // they are online with matching checkouts and own machines lack the checkout.
    const teammateMac = dev("teammate-mac", { online: true, display_name: "Jason Mac", local_project_roots: ["/Users/j/repo"] });
    const ownWithoutCheckout = dev("own-mac", { online: true, display_name: "Own Laptop", local_project_roots: ["/other"] });
    const teamIds = new Set(["teammate-mac"]);
    const resPreferOwn = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, teammateMac, ownWithoutCheckout], [onlineMac, teammateMac, ownWithoutCheckout], null, NOW, undefined, teamIds);
    expect(resPreferOwn.defaultTarget?.device_id).toBe("own-mac");
    expect(resPreferOwn.options.find((o) => o.device.device_id === "teammate-mac")?.isTeam).toBe(true);

    const resPreferOwnCloud = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, teammateMac, healthyWorker], [onlineMac, teammateMac, healthyWorker], null, NOW, undefined, teamIds);
    expect(resPreferOwnCloud.defaultTarget?.device_id).toBe("healthy-worker");

    const resTeamOnly = moveTargetsForWait("main-mac", onlineSessions, [onlineMac, teammateMac], [onlineMac, teammateMac], null, NOW, undefined, teamIds);
    expect(resTeamOnly.defaultTarget).toBeNull();
    expect(resTeamOnly.options[0].movableCount).toBe(1);
    expect(resTeamOnly.options[0].isTeam).toBe(true);
  });

  test("the machines sessions wait on lead the list, longest wait first, and the rest keep their order", () => {
    const list = ["a", "b", "c", "d"].map((device_id) => ({ device_id }));
    expect(waitingFirst(list, [{ deviceId: "d" }, { deviceId: "b" }, { deviceId: "gone" }]).map((d) => d.device_id)).toEqual(["d", "b", "a", "c"]);
    expect(waitingFirst(list, [])).toBe(list);
  });

  test("only the viewer's own machines have one", () => {
    expect(waitingByMachine([row({ owner_device_id: "theirs" })], new Set(["mac"]), NOW)).toEqual([]);
  });

  test("a move every online machine refuses says why, never that there is no machine", () => {
    const device = (id: string, over: Record<string, any> = {}): any => ({ device_id: id, label: id, platform: "darwin", last_seen: NOW, is_remote: false, local_project_roots: [], online: true, ...over });
    const refusalFor = (session: any, targets: any[]) => moveRefusal(moveTargetsForWait("mac", [session], targets, [device("mac"), ...targets], null, NOW).options);
    const antigravity = row({ agent_type: "antigravity" });
    expect(refusalFor(antigravity, [device("laptop"), device("old", { online: false })])).toBe("Only Claude Code sessions can be transferred");
    expect(refusalFor(row(), [device("laptop")])).toBeNull();
    expect(refusalFor(antigravity, [])).toBeNull();
    // Every other machine offline: said of the list, never as "Machine is offline" under the stuck machine's name.
    expect(refusalFor(antigravity, [device("old", { online: false })])).toBe("No online machine to move to");
    expect(refusalFor(row(), [device("old", { online: false })])).toBe("No online machine to move to");
  });

  test("a refusal that opens with a machine's name keeps the name as typed", () => {
    const device = (id: string, over: Record<string, any> = {}): any => ({ device_id: id, label: id, display_name: id, platform: "darwin", last_seen: NOW, is_remote: false, local_project_roots: [], online: true, ...over });
    const source = device("main-mac", { online: false });
    const cloud = device("cloud-1", { platform: "linux", is_remote: true });
    const { options } = moveTargetsForWait("main-mac", [row({ owner_device_id: "main-mac" })], [cloud], [source, cloud], null, NOW);
    expect(moveRefusal(options)).toBe("main-mac is offline");
  });

  test("session errors and empty-queue rows on online machines are not a stuck queue", () => {
    // Session-level start/resume error (e.g. missing temp folder outside $HOME).
    const folderErr = "/private/var/folders/x/T/card is outside your home folder, so it can't be copied here.";
    expect(waitingByMachine([row({ session_error: folderErr })], new Set(["mac"]), NOW)).toEqual([]);

    // A message its daemon holds: the card names the cause.
    const holdReason = "antigravity is not installed on this machine; start the conversation again to send it";
    const heldRow = row({ pending_hold_reason: holdReason });
    expect(statusFailure(heldRow, NOW)).toEqual({
      label: "Antigravity isn't installed",
      title: holdReason,
    });

    // Empty queue (has_pending: false, last_role_is_user: true): NOT a stuck queue when the machine is online,
    // still counted when the machine is offline.
    const noQueue = row({ has_pending: false, pending_since: null, last_role_is_user: true, thread_state: null, thread_state_status: null });
    expect(waitingByMachine([noQueue], new Set(["mac"]), NOW, new Set(["mac"]))).toEqual([]);
    expect(waitingByMachine([noQueue], new Set(["mac"]), NOW, new Set())).toHaveLength(1);
  });
});

describe("a declared block on a row in Needs You", () => {
  const blocked = { thread_state: "Release waits\nYou: pick a date", thread_state_status: "blocked", thread_state_at: NOW - HOUR, thread_state_msg_count: 10 };
  test("keeps its ask on the card however many messages ran since", () => {
    const view = threadStateView(blocked, 500, NOW, "blocked");
    expect(view?.cardLine).toBe("pick a date");
    expect(view?.freshness).toBe("aging");
  });
  test("is hidden as an old claim anywhere else, and so is any other pin", () => {
    expect(threadStateView(blocked, 500, NOW, "working")).toBeNull();
    expect(threadStateView(blocked, 500, NOW)).toBeNull();
    expect(threadStateView({ ...blocked, thread_state_status: "done" }, 500, NOW, "blocked")).toBeNull();
  });
});

describe("what the line for a machine says and offers", () => {
  const NOT_INSTALLED = "antigravity is not installed on this machine; start the conversation again to send it";
  const held = (over: Record<string, any> = {}) => ({ row: row({ pending_hold_reason: NOT_INSTALLED, ...over }) });
  const missing = { label: "Antigravity isn't installed", fix: "switch_agent" };

  test("the daemon's own reason names the cause, unless the machine is down", () => {
    expect(rowBlock(held().row, "stalled")).toMatchObject(missing);
    expect(rowBlock(held().row, "overloaded")).toMatchObject(missing);
    expect(rowBlock(held().row, "offline")).toEqual({ label: "Offline", fix: "move" });
    expect(rowBlock(row(), "stalled")).toEqual({ label: "Not picked up", fix: "restart" });
  });

  test("one shared cause is the line's; several are counted", () => {
    expect(machineWaitCause([held(), held()], "stalled")).toEqual({ label: "Antigravity isn't installed", shared: true });
    expect(machineWaitCause([held(), { row: row() }], "stalled")).toEqual({ label: "2 blocked", shared: false });
    expect(machineWaitCause([held(), { row: row() }], "offline")).toEqual({ label: "Offline", shared: true });
  });

  test("a held session is listed while a press ends its hold; one that passes by itself is not, until its machine is down", () => {
    const here = new Set(["mac"]);
    const passing = row({ pending_hold_reason: "waiting for the running turn to end" });
    expect(waitingByMachine([held().row, passing], here, NOW, here).flatMap((w) => w.rows.map((r) => r.row))).toEqual([held().row]);
    expect(waitingByMachine([passing], here, NOW, new Set())).toHaveLength(1);
  });

  test("a move every online machine refuses says why, never that there is no machine", () => {
    const device = (id: string, over: Record<string, any> = {}): any => ({ device_id: id, label: id, platform: "darwin", last_seen: NOW, is_remote: false, local_project_roots: [], online: true, ...over });
    const refusalFor = (session: any, targets: any[]) => moveRefusal(moveTargetsForWait("mac", [session], targets, [device("mac"), ...targets], null, NOW).options);
    const antigravity = row({ agent_type: "antigravity" });
    expect(refusalFor(antigravity, [device("laptop"), device("old", { online: false })])).toBe("Only Claude Code sessions can be transferred");
    expect(refusalFor(row(), [device("laptop")])).toBeNull();
    expect(refusalFor(antigravity, [])).toBeNull();
  });
});
