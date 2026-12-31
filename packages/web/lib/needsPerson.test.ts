import { expect, test } from "bun:test";
import { blockedLanes, type LanePoolRow } from "./blockedLanes";
import { blockedForPerson, continuable, laneExecutor, movableWaits, RECOVERY_TIME_MS, waitsForPerson, WAKE_LINE_MS, type RecoveryAccounts } from "./needsPerson";
import type { HeldRow } from "./machineWait";

const now = Date.parse("2026-12-28T05:20:00Z");
const usage = (percent: number) => ({ fetched_at: now, weekly: { percent, resets_at: now + 3_600_000 } });
const machine = (device_id: string, percent: { current: number; other: number }, more: object = {}): any => ({
  device_id, label: device_id, online: true, is_remote: false, fleet_store: true, launch_profile: "current", active_email: "current@example.com",
  profiles: [{ name: "current", email: "current@example.com", usage: usage(percent.current) }, { name: "other", email: "other@example.com", usage: usage(percent.other) }],
  ...more,
});
const auto = { auto_switch: true, ask_first: false };
const parked = (id: string, kind: string, minutes: number, owner = "mac") => ({ _id: id, agent_type: "claude_code", owner_device_id: owner, pending_api_error_kind: kind, pending_api_error_at: now - minutes * 60_000 });
const asked = (rows: any[], machines: RecoveryAccounts | undefined, pool: LanePoolRow[] = []) => blockedForPerson(rows, machines, pool, now).rows.map((r) => r._id);

test("with recovery on, a limit park is recovery's until it has had its time", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const late = RECOVERY_TIME_MS / 60_000;
  const rows = [parked("fresh", "limit", late - 1), parked("late", "limit", late), parked("safety", "safety", 1), parked("auth", "auth", 1), parked("dropped", "connection", 1)];
  expect(asked(rows, [mac])).toEqual(["late", "safety", "auth", "dropped"]);
});

test("a park still in its machine's wake line is recovery's while the line moves, for two hours at most", () => {
  const line = (next: number, since = 60) => machine("mac", { current: 100, other: 30 }, {
    ...auto, auto_switch_state: { releasing: { ids: ["waiting", "refused"], since: now - since * 60_000, next_at: now - next * 60_000 } },
  });
  const rows = [parked("waiting", "limit", 300), parked("refused", "limit", 45), parked("outside", "limit", 300)];
  // "refused" was woken and stopped again after the release began.
  expect(asked(rows, [line(-10)])).toEqual(["refused", "outside"]);
  // Jobs run late, so a step a few minutes overdue is still coming.
  expect(asked(rows, [line(20)])).toEqual(["refused", "outside"]);
  expect(asked(rows, [line(RECOVERY_TIME_MS / 60_000)])).toEqual(["waiting", "refused", "outside"]);
  // A wake that got lost is not hidden for as long as a long line runs.
  expect(asked(rows, [line(-10, WAKE_LINE_MS / 60_000)])).toEqual(["waiting", "refused", "outside"]);
  // Recovery drops a park at eight days, so one the line may not reach in time is asked for.
  expect(asked([parked("waiting", "limit", 191 * 60)], [line(-10)])).toEqual(["waiting"]);
  expect(asked([parked("waiting", "limit", 189 * 60)], [line(-10)])).toEqual([]);
  // A cloud host's line counts too, and only its own sessions.
  const host = { ...line(-10), device_id: "host", is_remote: true };
  expect(asked([parked("waiting", "limit", 300, "host"), parked("here", "limit", 300)], [machine("mac", { current: 100, other: 30 }, auto), host])).toEqual(["here"]);
});

test("with every account of the machine spent, no press can end the wait, so none is asked", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const host = machine("host", { current: 100, other: 100 }, { is_remote: true });
  expect(asked([parked("here", "limit", 90), parked("there", "limit", 90, "host")], [mac, host])).toEqual(["here"]);
});

test("with recovery off or asking, and before the accounts are known, every park is the person's", () => {
  const rows = [parked("a", "limit", 1), parked("b", "limit", 1)];
  for (const mode of [{}, { auto_switch: true, ask_first: true }, { auto_continue: true }]) {
    expect(asked(rows, [machine("mac", { current: 100, other: 30 }, mode)])).toEqual(["a", "b"]);
  }
  expect(asked(rows, undefined)).toEqual(["a", "b"]);
});

test("an account with room that is kept off a spent machine is one the person can open to it", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const host = machine("host", { current: 100, other: 100 }, { is_remote: true });
  const rows = [parked("there", "limit", 180, "host")];
  const kept: LanePoolRow = { mine: true, team_id: null, email: "kept@example.com", device_ids: ["mac"], usage: usage(5) };
  // The pool is read only once something waits for a reset.
  expect(blockedForPerson(rows, [mac, host], [], now)).toEqual({ rows: [], atReset: true });
  expect(asked(rows, [mac, host], [kept])).toEqual(["there"]);
  expect(asked(rows, [mac, host], [{ ...kept, usage: usage(100) }])).toEqual([]);
  expect(blockedForPerson([parked("here", "limit", 180)], [mac], [], now).atReset).toBe(false);
});

test("a park on a signed-out machine is the person's at once while a login saved there has room", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const signedOut = (percent: number) => machine("rented", { current: 100, other: 100 }, {
    fleet_store: undefined, launch_profile: undefined, active_email: undefined,
    profiles: [{ name: "me", email: "me@example.com", login_expired_at: now - 1000, usage: usage(percent) }, { name: "pool", email: "pool@example.com", pool_share_id: "s1", setup_token: { expires_at: now + 86_400_000 }, usage: usage(100) }],
  });
  const rows = [parked("a", "limit", 1, "rented")];
  expect(asked(rows, [mac, signedOut(10)])).toEqual(["a"]);
  // A full context there needs the same sign-in before its /compact.
  expect(asked([parked("full", "context", 1, "rented")], [mac, signedOut(10)])).toEqual(["full"]);
  // Its account is spent too, so signing in would end nothing.
  expect(asked(rows, [mac, signedOut(100)])).toEqual([]);
});

test("an account with no reading of its current windows is not known to have room, so it asks for nothing", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const host = machine("host", { current: 100, other: 100 }, { is_remote: true });
  const kept: LanePoolRow = { mine: true, team_id: null, email: "kept@example.com", device_ids: ["mac"] };
  const rolled = { fetched_at: now - 8 * 3_600_000, session: { percent: 100, resets_at: now - 3_600_000 } };
  for (const row of [kept, { ...kept, usage: rolled }]) expect(asked([parked("there", "limit", 180, "host")], [mac, host], [row])).toEqual([]);
});

test("once recovery has tried every account of a machine, an old reading does not bring one back", () => {
  // Dec 28: "other" was last read before its window rolled, then refused the sessions 40 minutes ago.
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const old = { fetched_at: now - 8 * 3_600_000, session: { percent: 100, resets_at: now - 3 * 3_600_000 } };
  const host = (launch_profile: string, read: object, tried = true): any => ({
    ...machine("host", { current: 100, other: 0 }, { is_remote: true, launch_profile }),
    profiles: [{ name: "current", email: "current@example.com", usage: usage(100) }, { name: "other", email: "other@example.com", usage: read }],
    ...(tried ? { auto_switch_state: { exhausted_at: now - 40 * 60_000 } } : {}),
  });
  const rows = [parked("there", "limit", 45, "host")];
  // Both while the machine runs the spent account and while it runs the old-read one.
  for (const on of ["current", "other"]) {
    expect(blockedForPerson(rows, [mac, host(on, old)], [], now)).toEqual({ rows: [], atReset: true });
    expect(asked(rows, [mac, host(on, old, false)])).toEqual(["there"]);
  }
  // A reading taken since then that shows room counts.
  expect(asked(rows, [mac, host("current", usage(5))])).toEqual(["there"]);
  const executorFor = laneExecutor([mac, host("current", old)]);
  const [lane] = blockedLanes({ sessions: rows, executorFor: (s) => executorFor(s as any), pool: [], now });
  expect([lane.state, lane.accounts, lane.unavailable]).toEqual(["wait", [], [["other@example.com", "no room when last tried"]]]);
});

test("a session another error stopped is not asked for while recovery finds every account of its machine spent", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const old = (percent: number) => ({ ...usage(percent), fetched_at: now - 10 * 60_000 });
  const host = (other: object): any => ({
    ...machine("host", { current: 0, other: 0 }, { is_remote: true, auto_switch_state: { exhausted_at: now - 5 * 60_000 } }),
    profiles: [{ name: "current", email: "current@example.com", usage: old(40) }, { name: "other", email: "other@example.com", usage: other }],
  });
  const rows = [parked("dropped", "connection", 1, "host"), parked("full", "context", 1, "host"), parked("safety", "safety", 1, "host")];
  expect(blockedForPerson(rows, [mac, host(old(30))], [], now)).toEqual({ rows: rows.slice(2), atReset: true });
  // An account with room, there or one the person can open to it, makes it theirs again. A /compact would
  // still run on the account that refused.
  expect(asked(rows, [mac, host(usage(30))])).toEqual(["dropped", "safety"]);
  expect(asked(rows, [mac, host(old(30))], [{ mine: true, team_id: null, email: "kept@example.com", device_ids: ["mac"], usage: usage(5) }])).toEqual(["dropped", "safety"]);
  // On a meter's word alone a continue may still work.
  expect(asked(rows, [mac, machine("host", { current: 100, other: 100 }, { is_remote: true })])).toEqual(["dropped", "full", "safety"]);
});

test("a session on a machine kept for its records cannot be continued, so only its safety stops are asked for", () => {
  const kinds = ["limit", "auth", "connection", "context", "safety"];
  const rows = kinds.map((kind) => parked(kind, kind, 120, "host"));
  const on = (reserved_for: string | null) => continuable(rows, () => ({ reserved_for })).map((r) => r._id);
  expect(on("records, until lifted")).toEqual(["safety"]);
  // Any other reservation, or none, keeps no session stopped.
  for (const other of ["Union CI", null]) expect(on(other)).toEqual(kinds);
});

test("a cloud host that names its ChatGPT login without a meter is judged on that login's newest reading elsewhere", () => {
  const read = (percent: number, minutes: number) => ({ name: "work", email: "chatgpt@example.com", usage: { ...usage(percent), fetched_at: now - minutes * 60_000 } });
  const mac = (device_id: string, percent: number, minutes: number) => machine(device_id, { current: 5, other: 5 }, { ...auto, codex_accounts: { active_email: "chatgpt@example.com", profiles: [read(percent, minutes)] } });
  const host = (active_email: string) => machine("host", { current: 5, other: 5 }, { is_remote: true, codex_accounts: { active_email, profiles: [] } });
  const row = { ...parked("c", "limit", 180, "host"), agent_type: "codex" };
  expect(asked([row], [mac("mac", 100, 1), host("chatgpt@example.com")])).toEqual([]);
  expect(asked([row], [mac("mac", 10, 1), host("chatgpt@example.com")])).toEqual(["c"]);
  // The newest reading counts, whichever machine took it.
  expect(asked([row], [mac("mac", 100, 90), mac("mac2", 10, 1), host("chatgpt@example.com")])).toEqual(["c"]);
  // Another login's meter says nothing about this one, nor about a session on a provider profile.
  expect(asked([row], [mac("mac", 100, 1), host("other@example.com")])).toEqual(["c"]);
  expect(asked([{ ...row, codex_profile: "provider" }], [mac("mac", 100, 1), host("chatgpt@example.com")])).toEqual(["c"]);
});

test("a Codex park is judged on the ChatGPT login it runs on, never on Claude's meters", () => {
  const codex = { ...parked("c", "limit", 180), agent_type: "codex" };
  const login = (percent: number, name = "chatgpt") => ({ name, email: `${name}@example.com`, usage: usage(percent) });
  const mac = (claude: number, chatgpt: number) => machine("mac", { current: claude, other: claude }, { ...auto, codex_accounts: { active_email: "chatgpt@example.com", profiles: [login(chatgpt), login(100, "older")] } });
  expect(asked([codex], [mac(100, 5)])).toEqual(["c"]);
  expect(asked([codex], [mac(5, 100)])).toEqual([]);
  // It holds the login it started with after the machine signs into another.
  expect(asked([{ ...codex, codex_account: "older" }], [mac(5, 5)])).toEqual([]);
  // A Claude account kept off the machine would not bring it back.
  expect(asked([codex], [mac(5, 100)], [{ mine: true, team_id: null, email: "kept@example.com", device_ids: ["other"], usage: usage(5) }])).toEqual([]);
  // The banner draws the same: a lane of its own beside the Claude one.
  const rows = [codex, parked("a", "limit", 180)];
  const executorFor = laneExecutor([mac(100, 5)]);
  const lanes = blockedLanes({ sessions: rows, executorFor: (s) => executorFor(s as any), pool: [], now });
  expect(lanes.map((l) => [l.label, l.state, l.sessionIds, l.accounts.length])).toEqual([["mac · Codex", "continue", ["c"], 0], ["mac", "wait", ["a"], 0]]);
});

test("only a machine that is offline asks for its waiting sessions", () => {
  const machines: Record<string, any> = { off: { online: false }, slow: { online: true, loop_freeze_1h_ms: 3_000_000 }, up: { online: true } };
  const waits = ["off", "slow", "up", "gone"].map((deviceId) => ({ deviceId, rows: [], since: 0 }));
  expect(waitsForPerson(waits, (id) => machines[id]).map((w) => w.deviceId)).toEqual(["off", "gone"]);
});

test("a wait on an online machine asks for the person only where a press of theirs lets the message go", () => {
  const held = (id: string, over: HeldRow) => ({ row: { _id: id, has_pending: true, ...over }, since: 1 });
  const wait = (deviceId: string, ...rows: ReturnType<typeof held>[]) => ({ deviceId, rows, since: 0 });
  const up = () => ({ online: true });
  const agentMissing = held("agent", { pending_hold_reason: "antigravity is not installed on this machine; start the conversation again to send it" });
  const slow = held("slow", {});
  const failing = held("failing", { pending_hold_reason: "resuming this session keeps failing" });
  const signIn = held("sign-in", { send_held: "agy is signed out on this machine" });
  const waits = waitsForPerson([wait("a", slow, agentMissing), wait("b", slow, failing, signIn)], up);
  expect(waits).toEqual([{ deviceId: "a", rows: [agentMissing], since: 1 }]);
});

test("a message waiting on a machine kept for its records is not counted, and is again once that is lifted", () => {
  const waits = ["kept", "off"].map((deviceId) => ({ deviceId, rows: [], since: 0 }));
  const on = (reserved_for: string | null) => movableWaits(waits, (id) => ({ reserved_for: id === "kept" ? reserved_for : null })).map((w) => w.deviceId);
  expect(on("records, until lifted")).toEqual(["off"]);
  for (const other of ["Union CI", null]) expect(on(other)).toEqual(["kept", "off"]);
});

test("a kept-off account asks only once the model its sessions run has a current reading there", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const host = machine("host", { current: 100, other: 100 }, { is_remote: true });
  const kept = (resets_at: number): LanePoolRow => ({ mine: true, team_id: null, email: "kept@example.com", device_ids: ["mac"], usage: { ...usage(10), fetched_at: now - 3_600_000, scoped: [{ label: "Fable", percent: 20, resets_at }] } });
  const rows = (model: string) => [{ ...parked("there", "limit", 180, "host"), model }];
  const rolled = kept(now - 60_000);
  expect(asked(rows("claude-fable-5-2"), [mac, host], [rolled])).toEqual([]);
  expect(asked(rows("claude-opus-5-6"), [mac, host], [rolled])).toEqual(["there"]);
  expect(asked(rows("claude-fable-5-2"), [mac, host], [kept(now + 3_600_000)])).toEqual(["there"]);
});

test("a sign-in asks only for the sessions whose model it brings back", () => {
  const mac = machine("mac", { current: 100, other: 30 }, auto);
  const rented = machine("rented", { current: 100, other: 100 }, {
    fleet_store: undefined, launch_profile: undefined, active_email: undefined,
    profiles: [{ name: "me", email: "me@example.com", login_expired_at: now - 1000, usage: { ...usage(10), scoped: [{ label: "Fable", percent: 100, resets_at: now + 3_600_000 }] } }],
  });
  const rows = ["limit", "auth", "context"].flatMap((kind) => ["fable", "opus"].map((model) => ({ ...parked(`${kind}-${model}`, kind, 1, "rented"), model: `claude-${model}-5` })));
  expect(asked(rows, [mac, rented])).toEqual(["limit-opus", "auth-opus", "context-opus"]);
});
