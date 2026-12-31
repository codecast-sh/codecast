// The blocked banner's lanes: one answer per group of machines, because
// accounts belong to machines (lib/blockedLanes). The fixture is the incident
// that asked for this: Union line workers parked on five line hosts whose only
// accounts (the line pool) are all spent, while the laptop holds accounts with
// room that the pool keeps off those hosts on purpose.
import { expect, test } from "bun:test";
import { blockedLanes, laneTarget, restartBatches, openedDeviceIds, loginMachine, type LaneDevice, type LanePoolRow } from "../blockedLanes";
import { laneExecutor } from "../needsPerson";
import { deadLoginWithRoom } from "@codecast/shared/contracts";

const NOW = Date.UTC(2026, 10, 17, 12);
const H = 3_600_000;
const spent = (resetsInH: number) => ({ fetched_at: NOW - 60_000, weekly: { percent: 100, resets_at: NOW + resetsInH * H } });
const room = (pct: number) => ({ fetched_at: NOW - 60_000, weekly: { percent: pct, resets_at: NOW + 150 * H } });

const LINE_POOL = [
  { name: "pool-claude2", email: "claude2@x.com", usage: spent(96) },
  { name: "pool-claude3", email: "claude3@x.com", usage: spent(96) },
  { name: "pool-claude6", email: "claude6@x.com", usage: spent(72) },
];
const host = (n: number): LaneDevice => ({
  device_id: `host-${n}`,
  label: `line-${n}`,
  is_remote: true,
  line_host: true,
  online: true,
  fleet_store: true,
  launch_profile: "pool-claude3",
  profiles: LINE_POOL,
});
const laptop: LaneDevice = {
  device_id: "mac",
  label: "MacBook",
  is_remote: false,
  online: true,
  active_email: "petro@x.com",
  profiles: [
    { name: "petro", email: "petro@x.com", usage: spent(150) },
    { name: "claude", email: "claude@x.com", usage: room(7) },
    { name: "claude4", email: "claude4@x.com", usage: room(52) },
  ],
};
const pool: LanePoolRow[] = [
  { mine: true, team_id: null, email: "claude@x.com", device_ids: ["mac"], usage: room(7) },
  { mine: true, team_id: null, email: "claude4@x.com", device_ids: ["mac"], usage: room(52) },
  { mine: true, team_id: null, email: "refused@example.com", line_refused: true, device_ids: ["mac"], usage: room(5) },
  { mine: true, team_id: null, email: "petro@x.com", device_ids: null, usage: spent(150) },
];
const devices = [host(1), host(2), laptop];

function lanesFor(sessions: Array<{ _id: string; owner: string }>, poolRows = pool) {
  return blockedLanes({
    sessions: sessions.map((s) => ({ _id: s._id, owner_device_id: s.owner, pending_api_error_kind: "limit" })),
    executorFor: laneExecutor(devices), loginMachineFor: loginMachine(devices, NOW),
    pool: poolRows,
    now: NOW,
  });
}

test("line hosts with only spent pool accounts wait, say when, and name the kept-off account that ends the wait", () => {
  const [lane] = lanesFor([{ _id: "a", owner: "host-1" }, { _id: "b", owner: "host-2" }]);
  expect(lane.state).toBe("wait");
  expect(lane.label).toBe("2 line hosts");
  expect(lane.sessionIds).toEqual(["a", "b"]);
  expect(lane.heldAccounts).toHaveLength(3);
  expect(lane.resumesOn).toBe("claude6@x.com");
  expect(lane.resumesAt).toBe(NOW + 72 * H);
  // Freshest first; the account the line hosts refuse is never offered there.
  expect(lane.keptOff.map((a) => a.email)).toEqual(["claude@x.com", "claude4@x.com"]);
  expect(openedDeviceIds(lane.keptOff[0], lane)).toEqual(["host-1", "host-2", "mac"]);
});

test("the laptop and the hosts get separate lanes: one can switch now while the other waits", () => {
  const lanes = lanesFor([{ _id: "a", owner: "host-1" }, { _id: "m", owner: "mac" }]);
  expect(lanes.map((l) => [l.state, l.label])).toEqual([["switch", "MacBook"], ["wait", "line-1"]]);
  expect(lanes[0].accounts.map((a) => a.email)).toEqual(["claude@x.com", "claude4@x.com"]);
  // A lane that can switch is not asked to open accounts elsewhere.
  expect(lanes[0].keptOff).toEqual([]);
});

test("an account opened to the hosts but not landed yet reads as arriving, not as kept off", () => {
  const opened = pool.map((r) => (r.email === "claude@x.com" ? { ...r, device_ids: ["host-1", "mac"] } : r));
  const [lane] = lanesFor([{ _id: "a", owner: "host-1" }], opened);
  expect(lane.arriving).toEqual(["claude@x.com"]);
  expect(lane.keptOff.map((a) => a.email)).toEqual(["claude4@x.com"]);
});

test("once the copy lands the hosts can switch onto it", () => {
  const landed: LaneDevice = { ...host(1), profiles: [...LINE_POOL, { name: "pool-claude", email: "claude@x.com", usage: room(7), setup_token: { expires_at: NOW + 1e10 } }] };
  const lanes = blockedLanes({ sessions: [{ _id: "a", pending_api_error_kind: "limit" }], executorFor: () => landed, loginMachineFor: () => ({ device: landed, restarts: true }), pool, now: NOW });
  expect(lanes[0].state).toBe("switch");
  expect(lanes[0].accounts.map((a) => a.email)).toEqual(["claude@x.com"]);
});

test("sessions with no machine online form an offline lane", () => {
  const lanes = blockedLanes({ sessions: [{ _id: "a" }], executorFor: () => undefined, loginMachineFor: () => undefined, pool, now: NOW });
  expect(lanes[0].state).toBe("offline");
});

test("one Continue groups the same account across machines and respects the selection", () => {
  const [mac] = lanesFor([{ _id: "a", owner: "mac" }]);
  const [spentHost] = lanesFor([{ _id: "wait", owner: "host-1" }]);
  const remote = { ...mac, key: "remote", sessionIds: ["b", "unticked"] };
  const current = { ...mac, key: "current", sessionIds: ["c"] };
  const lanes = [mac, remote, current, spentHost];
  const owners = new Map(lanes.flatMap(l => l.sessionIds.map(id => [id, l] as const)));
  const sessions = ["a", "b", "c", "wait"].map(_id => ({ _id }));
  expect(restartBatches(sessions, owners, lane => lane === current ? undefined : lane.accounts[0])).toEqual([
    { target: mac.accounts[0], sessions: sessions.slice(0, 2) },
    { target: undefined, sessions: [sessions[2]] },
  ]);
});

const live = { expires_at: NOW + 300 * 24 * H };
const authLane = (device: LaneDevice) =>
  blockedLanes({ sessions: [{ _id: "a", owner_device_id: device.device_id, pending_api_error_kind: "auth" }], executorFor: laneExecutor([device]), loginMachineFor: loginMachine([device], NOW), pool: [], now: NOW })[0];
const rented: LaneDevice = {
  device_id: "rented", label: "Rented Mac", is_remote: false, online: true,
  profiles: [
    { name: "pool-spent", email: "spent@x.com", usage: spent(20), setup_token: live },
    { name: "pool-room", email: "room@x.com", usage: room(33), setup_token: live },
  ],
};

test("a machine on no account moves its sessions to an account it holds, and asks for no sign-in", () => {
  const lane = authLane(rented);
  expect(lane.state).toBe("switch");
  expect(lane.accounts.map((a) => a.email)).toEqual(["room@x.com"]);
  expect(lane.signIn).toBeUndefined();
});

test("a machine on no account whose accounts are all spent waits for the first reset", () => {
  const lane = authLane({ ...rented, profiles: rented.profiles.slice(0, 1) });
  expect([lane.state, lane.resumesOn, lane.signIn]).toEqual(["wait", "spent@x.com", undefined]);
});

test("a dead login moves to another account, and asks for a sign-in only when there is none", () => {
  const dead = { name: "me", email: "me@x.com", login_expired_at: NOW - H };
  const mac: LaneDevice = { ...rented, active_email: "me@x.com", profiles: [dead, ...rented.profiles] };
  expect([authLane(mac).state, authLane(mac).signIn]).toEqual(["switch", undefined]);
  expect(authLane({ ...mac, profiles: [dead] }).signIn?.device.device_id).toBe("rented");
  expect(authLane({ ...rented, profiles: [] }).signIn?.device.device_id).toBe("rented");
});

test("an account with a live token is continued, never signed in again", () => {
  const mac: LaneDevice = { ...rented, active_email: "room@x.com" };
  expect([authLane(mac).state, authLane(mac).signIn]).toEqual(["continue", undefined]);
});

test("a dead login beside the pool's live copy of the same account continues on that copy", () => {
  const dead = { name: "me", email: "me@x.com", login_expired_at: NOW - H };
  const copy = { name: "pool-me", email: "me@x.com", usage: room(33), setup_token: live };
  for (const profiles of [[dead, copy], [copy, dead]]) {
    const lane = authLane({ ...rented, active_email: "me@x.com", profiles });
    expect([lane.state, lane.accounts.map((a) => a.email), lane.signIn]).toEqual(["switch", ["me@x.com"], undefined]);
  }
  const waiting = authLane({ ...rented, active_email: "me@x.com", profiles: [dead, { ...copy, usage: spent(20) }] });
  expect([waiting.state, waiting.resumesOn, waiting.resumesAt]).toEqual(["wait", "me@x.com", NOW + 20 * H]);
});

test("a sign-in is offered only on the machine whose login stopped the session", () => {
  const mac: LaneDevice = { ...rented, device_id: "mac", label: "Laptop", active_email: "me@x.com", profiles: [{ name: "me", email: "me@x.com" }] };
  const remote: LaneDevice = { ...rented, device_id: "remote", is_remote: true, profiles: [] };
  const signInFor = (owner: string | undefined, others: LaneDevice[]) =>
    blockedLanes({ sessions: [{ _id: "a", owner_device_id: owner, pending_api_error_kind: "auth" }], executorFor: laneExecutor([mac, ...others]), loginMachineFor: loginMachine([mac, ...others], NOW), pool: [], now: NOW })[0].signIn?.device.device_id;
  expect(signInFor("mac", [])).toBe("mac");
  // Its own Mac is offline or gone: the laptop's login never stopped it.
  expect(signInFor("rented", [{ ...rented, online: false }])).toBeUndefined();
  expect(signInFor("rented", [])).toBeUndefined();
  // A remote runs the laptop's pushed login, unless it is on a fleet store of its own.
  expect(signInFor("remote", [remote])).toBe("mac");
  expect(signInFor("remote", [{ ...remote, online: false, fleet_store: true }])).toBeUndefined();
});

test("a wait on spent accounts still offers the sign-in when the dead login's own account has room", () => {
  const spentCopy = rented.profiles[0];
  const withLogin = (me: object) =>
    authLane({ ...rented, active_email: "me@x.com", profiles: [{ name: "me", email: "me@x.com", login_expired_at: NOW - H, ...me }, spentCopy] });
  for (const lane of [withLogin({ usage: room(10) }), withLogin({})]) {
    expect([lane.state, lane.heldAccounts, lane.resumesOn, lane.signIn?.sessionIds]).toEqual(["wait", ["spent@x.com"], "spent@x.com", ["a"]]);
  }
  expect(withLogin({ usage: spent(50) }).signIn).toBeUndefined();
  expect(withLogin({ usage: room(10), access_refused_at: NOW - H }).signIn).toBeUndefined();
});

test("a logged-out machine, which names no account, is offered the sign-in when a login saved on it has room", () => {
  const me = { name: "me", email: "me@x.com", login_expired_at: NOW - H, usage: room(10) };
  const spentCopy = { ...rented.profiles[0], pool_share_id: "s1" };
  const loggedOut = (...profiles: LaneDevice["profiles"]) => authLane({ ...rented, profiles: [...profiles, spentCopy] });
  const lane = loggedOut(me);
  expect([lane.state, lane.resumesOn, lane.signIn?.device.device_id, lane.signIn?.sessionIds]).toEqual(["wait", "spent@x.com", "rented", ["a"]]);
  expect(loggedOut({ ...me, usage: undefined }).signIn).toBeDefined();
  // Nothing to gain: the account is spent, on its own reading or its pool copy's, or refused, or kept for one job.
  expect(loggedOut({ ...me, usage: spent(50) }).signIn).toBeUndefined();
  expect(loggedOut({ ...me, usage: undefined }, { name: "pool-me", email: "me@x.com", usage: spent(50), setup_token: live, pool_share_id: "s2" }).signIn).toBeUndefined();
  expect(loggedOut({ ...me, access_refused_at: NOW - H }).signIn).toBeUndefined();
  expect(loggedOut({ ...me, reserved_for: "reviews" }).signIn).toBeUndefined();
  // A colleague's dead copy is not a login of this machine.
  expect(loggedOut({ ...me, name: "pool-me", pool_share_id: "s2" }).signIn).toBeUndefined();
});

test("the sign-in names the login it helps: the one the machine names when that has room, else another saved one", () => {
  const login = (name: string, usage: ReturnType<typeof room>) => ({ name, email: `${name}@x.com`, login_expired_at: NOW - H, usage });
  const spentCopy = { ...rented.profiles[0], pool_share_id: "s1" };
  const named = (active: string | undefined, ...profiles: LaneDevice["profiles"]) => authLane({ ...rented, active_email: active, profiles }).signIn?.email;
  expect(named("x@x.com", login("me", room(10)), login("x", spent(50)), spentCopy)).toBe("me@x.com");
  expect(named("x@x.com", login("me", room(10)), login("x", room(20)), spentCopy)).toBe("x@x.com");
  expect(named(undefined, login("me", room(10)), spentCopy)).toBe("me@x.com");
  // With no other account to wait for, too.
  expect(named("x@x.com", login("me", room(10)), login("x", spent(50)))).toBe("me@x.com");
  // A login that is not known to be dead is the one its session stopped on.
  expect(named("x@x.com", login("me", room(10)), { name: "x", email: "x@x.com" })).toBeUndefined();
});

test("a Codex session stopped on its ChatGPT login is offered no Claude sign-in", () => {
  const mac: LaneDevice = { ...rented, active_email: "me@x.com", profiles: [{ name: "me", email: "me@x.com" }] };
  const lane = (agent_type: string) =>
    blockedLanes({ sessions: [{ _id: "a", owner_device_id: "rented", agent_type, pending_api_error_kind: "auth" }], executorFor: laneExecutor([mac]), loginMachineFor: loginMachine([mac], NOW), pool: [], now: NOW })[0];
  expect([lane("claude_code").signIn?.device.device_id, lane("codex").signIn]).toEqual(["rented", undefined]);
});

test("a waiting signed-out machine carries the sign-in whatever stopped its sessions, and they continue once it is done", () => {
  const me = { name: "me", email: "me@x.com", login_expired_at: NOW - H, usage: room(10) };
  const spentCopy = { ...rented.profiles[0], pool_share_id: "s1" };
  const mac: LaneDevice = { ...rented, profiles: [me, spentCopy] };
  const lane = (device: LaneDevice, ...kinds: string[]) =>
    blockedLanes({ sessions: kinds.map((kind, i) => ({ _id: `${kind}${i}`, owner_device_id: "rented", pending_api_error_kind: kind })), executorFor: laneExecutor([device]), loginMachineFor: loginMachine([device], NOW), pool: [], now: NOW })[0];
  // Only the sessions stopped on login are the ones the sign-in restarts by itself.
  for (const [kinds, restarted] of [[["limit"], []], [["connection"], []], [["limit", "auth"], ["auth1"]]] as const) {
    const waiting = lane(mac, ...kinds);
    expect([waiting.state, waiting.signIn?.email, waiting.signIn?.sessionIds]).toEqual(["wait", "me@x.com", [...restarted]]);
  }
  const signedIn = lane({ ...mac, active_email: "me@x.com", profiles: [{ ...me, login_expired_at: undefined }, spentCopy] }, "limit");
  expect([signedIn.state, signedIn.fleetEmails, signedIn.signIn]).toEqual(["continue", ["me@x.com"], undefined]);
  // A machine that is signed in and spent has nothing to sign in to.
  expect(lane({ ...mac, active_email: "spent@x.com" }, "limit").signIn).toBeUndefined();
});

test("a signed-out Mac that takes over an offline machine's sessions is offered its own sign-in", () => {
  const me = { name: "me", email: "me@x.com", login_expired_at: NOW - H, usage: room(10) };
  const spentCopy = { ...rented.profiles[0], pool_share_id: "s1" };
  const laptop: LaneDevice = { ...rented, device_id: "laptop", label: "Laptop", profiles: [me, spentCopy] };
  const old: LaneDevice = { ...rented, device_id: "old", label: "Old", online: false };
  const host: LaneDevice = { ...old, device_id: "host", is_remote: true, fleet_store: true };
  const lane = (mac: LaneDevice, kind: string, owner: string) =>
    blockedLanes({ sessions: [{ _id: "a", owner_device_id: owner, pending_api_error_kind: kind }], executorFor: laneExecutor([mac, old, host]), loginMachineFor: loginMachine([mac, old, host], NOW), pool: [], now: NOW })[0];
  const offered = (l: ReturnType<typeof lane>) => [l.state, l.signIn?.device.device_id, l.signIn?.email, l.signIn?.sessionIds];
  expect(offered(lane(laptop, "auth", "old"))).toEqual(["wait", "laptop", "me@x.com", ["a"]]);
  expect(offered(lane(laptop, "limit", "old"))).toEqual(["wait", "laptop", "me@x.com", []]);
  expect(offered(lane({ ...laptop, profiles: [me] }, "auth", "old"))).toEqual(["wait", "laptop", "me@x.com", ["a"]]);
  // The sign-in restarts no session of a cloud host, so none is promised.
  expect(offered(lane(laptop, "auth", "host"))).toEqual(["wait", "laptop", "me@x.com", []]);
});

test("a signed-out machine with a login that has room always leaves something that helps to press", () => {
  const offline: LaneDevice[] = [{ ...rented, device_id: "old", online: false }, { ...rented, device_id: "host", online: false, is_remote: true, fleet_store: true }];
  const pushed: LaneDevice = { ...rented, device_id: "pushed", is_remote: true, profiles: [] };
  const logins = [room(10), spent(50), undefined].map((usage) => ({ name: "me", email: "me@x.com", login_expired_at: NOW - H, usage }));
  const others = [[], [{ ...logins[0], name: "x", email: "x@x.com" }], [{ ...logins[1], name: "x", email: "x@x.com" }]];
  const copies = [[], [{ ...rented.profiles[0], pool_share_id: "s1" }], [{ ...rented.profiles[1], pool_share_id: "s2" }]];
  let waits = 0;
  for (const me of logins) for (const other of others) for (const copy of copies) for (const active_email of [undefined, "me@x.com", "x@x.com"]) {
    const mac: LaneDevice = { ...rented, device_id: "mac", active_email, profiles: [me, ...other, ...copy] };
    const devices = [mac, ...offline, pushed];
    for (const owner_device_id of ["mac", "old", "host", "pushed", "gone", undefined]) for (const kinds of [["auth"], ["limit"], ["connection"], ["auth", "limit"]]) {
      const lanes = blockedLanes({ sessions: kinds.map((kind) => ({ _id: kind, owner_device_id, pending_api_error_kind: kind })), executorFor: laneExecutor(devices), loginMachineFor: loginMachine(devices, NOW), pool: [], now: NOW });
      const hasRoom = !!deadLoginWithRoom(mac.profiles, NOW);
      for (const lane of lanes.filter((l) => l.state === "wait" && l.devices.includes(mac))) {
        waits++;
        expect([owner_device_id, kinds, mac.active_email, !!lane.signIn]).toEqual([owner_device_id, kinds, mac.active_email, hasRoom]);
      }
    }
  }
  expect(waits).toBeGreaterThan(100);
});

// Recovery found every account of these machines spent, `minutes` ago.
const tried = (id: string, minutes: number, profiles: LaneDevice["profiles"], more: object = {}): LaneDevice => ({
  device_id: id, label: id, is_remote: true, online: true, fleet_store: true, launch_profile: "current",
  auto_switch_state: { exhausted_at: NOW - minutes * 60_000 }, profiles, ...more,
});
const read = (name: string, percent: number, minutes: number) => ({ name, email: `${name}@x.com`, usage: { fetched_at: NOW - minutes * 60_000, weekly: { percent, resets_at: NOW + 50 * H } } });
const limitLanes = (machines: LaneDevice[], kinds = ["limit"]) => blockedLanes({
  sessions: machines.flatMap((d) => kinds.map((kind, i) => ({ _id: i ? `${d.device_id}-${kind}` : d.device_id, owner_device_id: d.device_id, pending_api_error_kind: kind }))),
  executorFor: laneExecutor(machines), loginMachineFor: loginMachine(machines, NOW), pool: [], now: NOW,
});

test("no session is continued on an account whose token was revoked", () => {
  // Dec 30: the week had rolled over since the last reading, so the revoked account read as empty.
  const rolled = { name: "current", email: "current@x.com", pool_share_id: "s1", setup_token: { expires_at: NOW + 1000 * H }, usage: { fetched_at: NOW - 50 * H, weekly: { percent: 100, resets_at: NOW - 10 * H } } };
  const revoked = { ...rolled, access_refused_at: NOW - H };
  const host = (...profiles: LaneDevice["profiles"]) => limitLanes([tried("host", 0, profiles, { auto_switch_state: undefined })], ["auth"])[0];
  expect(host(rolled, read("other", 30, 1)).state).toBe("continue");
  const moves = host(revoked, read("other", 30, 1));
  expect([moves.state, moves.cannotStay, moves.accounts.map((a) => a.name)]).toEqual(["switch", true, ["other"]]);
  const waits = host(revoked, read("other", 100, 1));
  expect([waits.state, waits.signIn, waits.resumesOn]).toEqual(["wait", undefined, "other@x.com"]);
  // The machine that was refused reports the login expired and drops its token.
  const dropped = { ...revoked, setup_token: undefined, login_expired_at: NOW - H };
  const d = tried("host", 0, [dropped], { auto_switch_state: undefined });
  const [out] = limitLanes([d], ["auth"]);
  expect([out.state, laneTarget(out, "")]).toEqual(["wait", undefined]);
  expect(restartBatches([{ _id: "host" }], new Map([["host", out]]), (l) => laneTarget(l, undefined))).toEqual([]);
  expect(host(dropped, read("other", 30, 1)).state).toBe("switch");
});

test("an account read between two machines' refusals takes the sessions of the earlier one only", () => {
  const profiles = [read("current", 100, 1), read("other", 30, 10)];
  const machines = [tried("late", 5, profiles), tried("early", 15, profiles)];
  const lanes = limitLanes(machines);
  expect(lanes.map((l) => [l.state, l.sessionIds])).toEqual([["switch", ["early"]], ["wait", ["late"]]]);
  const laneOf = new Map(lanes.flatMap((l) => l.sessionIds.map((id) => [id, l] as const)));
  expect(restartBatches(machines.map((d) => ({ _id: d.device_id })), laneOf, (l) => laneTarget(l, undefined)).map((b) => [b.target?.email, b.sessions.map((s) => s._id)])).toEqual([["other@x.com", ["early"]]]);
  // Refused at different times by the same accounts, they still decide together.
  expect(limitLanes([tried("a", 5, profiles), tried("b", 6, profiles)])).toHaveLength(1);
});

test("sessions cannot stay on an account recovery found spent, whatever was picked before", () => {
  const [lane] = limitLanes([tried("host", 5, [read("current", 40, 10), read("other", 30, 1)])]);
  expect([lane.state, lane.cannotStay]).toEqual(["switch", true]);
  for (const chosen of [undefined, "", "email:gone@x.com"]) expect(laneTarget(lane, chosen)?.email).toBe("other@x.com");
  // On a meter's word alone, the person may still stay.
  const [metered] = limitLanes([{ ...tried("host", 5, [read("current", 100, 1), read("other", 30, 1)]), auto_switch_state: undefined }]);
  expect([metered.state, metered.cannotStay, laneTarget(metered, "")]).toEqual(["switch", false, undefined]);
});

test("a sign-in is not offered for an account recovery was refused by, only for one it had to skip", () => {
  const mac = (expiredMinutesAgo: number, ...more: LaneDevice["profiles"]) => limitLanes([tried("mac", 10, [
    { ...read("me", 10, 60), login_expired_at: NOW - expiredMinutesAgo * 60_000 },
    { ...read("pool", 100, 1), pool_share_id: "s1", setup_token: { expires_at: NOW + 1e10 } }, ...more,
  ], { is_remote: false, fleet_store: undefined, launch_profile: undefined })])[0];
  // Signed in when recovery tried it, and signed out since.
  expect([mac(5).state, mac(5).signIn]).toEqual(["wait", undefined]);
  // Signed out before that: recovery never tried it.
  expect(mac(30).signIn?.email).toBe("me@x.com");
  // Unless it was refused through the pool's copy of the same account.
  const copy = { ...read("me", 10, 60), name: "pool-me", pool_share_id: "s2", setup_token: { expires_at: NOW + 1e10 } };
  expect([mac(30, copy).state, mac(30, copy).signIn]).toEqual(["wait", undefined]);
});

test("an account recovery was refused by takes no session, whatever stopped it", () => {
  const host = (...profiles: LaneDevice["profiles"]) => tried("host", 5, [read("current", 40, 10), ...profiles]);
  for (const kinds of [["limit", "connection"], ["connection"]]) {
    const [lane] = limitLanes([host(read("other", 30, 1))], kinds);
    expect([lane.state, lane.sessionIds.length, laneTarget(lane, "")?.email]).toEqual(["switch", kinds.length, "other@x.com"]);
    expect(limitLanes([host()], kinds).map((l) => l.state)).toEqual(["wait"]);
    // Without that refusal, a spent meter does not hold sessions another error stopped.
    expect(limitLanes([{ ...host(), auto_switch_state: undefined, profiles: [read("current", 100, 1)] }], kinds)[0].state).toBe("continue");
  }
});

test("only a newer reading that shows room clears what recovery found", () => {
  // Read again since, and still spent.
  const [confirmed] = limitLanes([tried("host", 5, [read("current", 100, 1), read("other", 30, 1)])]);
  expect([confirmed.state, confirmed.cannotStay, laneTarget(confirmed, "")?.email]).toEqual(["switch", true, "other@x.com"]);
  // Read since, but its only window has rolled over: nothing is known about the new one.
  const rolled = { name: "other", email: "other@x.com", usage: { fetched_at: NOW - 60_000, session: { percent: 100, resets_at: NOW - 30_000 } } };
  const [lane] = limitLanes([tried("host", 5, [read("current", 100, 1), rolled])]);
  expect([lane.state, lane.accounts, lane.unavailable]).toEqual(["wait", [], [["other@x.com", "no room when last tried"]]]);
});

test("a login recovery was refused by still waits once it has expired, whatever stopped the sessions", () => {
  const mac = (expiredMinutesAgo: number, ...more: LaneDevice["profiles"]) => tried("mac", 10,
    [{ ...read("me", 10, 60), login_expired_at: NOW - expiredMinutesAgo * 60_000 }, ...more],
    { is_remote: false, fleet_store: undefined, launch_profile: undefined, active_email: "me@x.com" });
  for (const kind of ["limit", "auth", "connection"]) {
    const [refused] = limitLanes([mac(5)], [kind]);
    expect([kind, refused.state, refused.signIn]).toEqual([kind, "wait", undefined]);
    expect(restartBatches([{ _id: "mac" }], new Map([["mac", refused]]), (l) => laneTarget(l, undefined))).toEqual([]);
    // Another saved login, which recovery skipped, is still one to sign in to.
    expect(limitLanes([mac(5, { ...read("spare", 10, 60), login_expired_at: NOW - H })], [kind])[0].signIn?.email).toBe("spare@x.com");
  }
  // Expired before recovery ran, it was never tried: the sign-in restarts what it stopped.
  const [skipped] = limitLanes([mac(30)], ["auth"]);
  expect([skipped.state, skipped.signIn?.email]).toEqual(["wait", "me@x.com"]);
});

test("a week scoped to one model holds only the machines whose sessions run it", () => {
  const scoped = (percent: number) => ({ name: "current", email: "current@x.com", usage: { ...read("current", 10, 1).usage, scoped: [{ label: "Fable", percent, resets_at: NOW + 50 * H }] } });
  const machines = [tried("spent", 5, [scoped(100)]), tried("open", 5, [scoped(10)])];
  const lanes = (...models: string[]) => blockedLanes({
    sessions: machines.map((d, i) => ({ _id: d.device_id, owner_device_id: d.device_id, pending_api_error_kind: "limit", model: models[i] })),
    executorFor: laneExecutor(machines), loginMachineFor: loginMachine(machines, NOW), pool: [], now: NOW,
  }).map((l) => [l.state, l.sessionIds]);
  expect(lanes("claude-fable-5-2", "claude-fable-5-2")).toEqual([["continue", ["open"]], ["wait", ["spent"]]]);
  // The machine whose Fable week is spent runs only Opus here, so neither waits.
  expect(lanes("claude-opus-5-6", "claude-fable-5-2").every(([state]) => state === "continue")).toBe(true);
});

// What each machine's lane decides, and the restart it would send.
const decisions = (machines: LaneDevice[], kindOf: (id: string) => string = () => "limit") => {
  const lanes = blockedLanes({
    sessions: machines.map((d) => ({ _id: d.device_id, owner_device_id: d.device_id, pending_api_error_kind: kindOf(d.device_id) })),
    executorFor: laneExecutor(machines), loginMachineFor: loginMachine(machines, NOW), pool: [], now: NOW,
  });
  return Object.fromEntries(machines.map((d) => {
    const lane = lanes.find((l) => l.sessionIds.includes(d.device_id))!;
    const [batch] = restartBatches([{ _id: d.device_id }], new Map([[d.device_id, lane]]), (l) => laneTarget(l, ""));
    return [d.device_id, [lane.state, lane.cannotStay, batch ? batch.target?.email ?? "stays" : "no restart"]];
  }));
};
const healthy = (d: LaneDevice, id: string): LaneDevice => ({ ...d, device_id: id, label: id, auto_switch_state: undefined });

test("a healthy machine beside a refused one changes nothing about what the refused one does", () => {
  // The login they run is saved on neither, so only the mark says it refused.
  const local = { is_remote: false, fleet_store: undefined, launch_profile: undefined, active_email: "gone@x.com" };
  const refused = tried("refused", 5, [read("spare", 30, 1)], local);
  expect(decisions([refused, healthy(refused, "ok")])).toEqual({ refused: ["switch", true, "spare@x.com"], ok: ["continue", false, "stays"] });
  const stuck = tried("refused", 5, [read("spare", 100, 1)], local);
  expect(decisions([stuck, healthy(stuck, "ok")])).toEqual({ refused: ["wait", false, "no restart"], ok: ["continue", false, "stays"] });
});

test("two hosts on different copies of one account are told apart by the copy that refused", () => {
  const profiles = [read("me", 40, 10), { ...read("me", 20, 1), name: "pool-me", pool_share_id: "s1" }, read("spare", 30, 1)];
  const own = tried("own", 5, profiles, { launch_profile: "me" });
  const copy = tried("copy", 5, profiles, { launch_profile: "pool-me" });
  expect(decisions([own, copy])).toEqual({ own: ["switch", true, "spare@x.com"], copy: ["continue", false, "stays"] });
});

test("machines decide together only as each would alone", () => {
  const dead = { login_expired_at: NOW - 60_000 };
  const inventories = [
    [read("me", 40, 10), read("spare", 30, 1)],
    [read("me", 20, 1), read("spare", 30, 10)],
    [read("me", 40, 10), { ...read("spare", 30, 1), ...dead }],
    [{ ...read("me", 40, 10), ...dead }, read("spare", 30, 1)],
    [read("me", 100, 1), read("spare", 100, 1)],
    [read("me", 100, 1), read("spare", 30, 1), read("third", 100, 1)],
    [read("me", 100, 1), read("spare", 100, 1), read("third", 30, 1)],
    [{ ...read("me", 40, 10), ...dead }, read("spare", 100, 1)],
    [{ ...read("me", 40, 10), ...dead }, { ...read("spare", 30, 1), ...dead }],
  ];
  const variants = inventories.flatMap((profiles) => [0, 5, 15].map((minutes): LaneDevice => ({
    ...tried("", minutes, profiles, { launch_profile: "me" }), ...(minutes ? {} : { auto_switch_state: undefined }),
  })));
  const named = (d: LaneDevice, id: string) => ({ ...d, device_id: id, label: id });
  for (const [i, one] of variants.entries()) for (const [j, two] of variants.entries()) {
    const [a, b] = [named(one, "a"), named(two, "b")];
    for (const kinds of [{ a: "limit", b: "limit" }, { a: "limit", b: "connection" }, { a: "connection", b: "connection" }] as Record<string, string>[]) {
      const on = (machines: LaneDevice[]) => decisions(machines, (id) => kinds[id]);
      expect([i, j, kinds, on([a, b])]).toEqual([i, j, kinds, { ...on([a]), ...on([b]) }]);
    }
  }
});

test("an account picked on a lane stays picked when another account's meter moves", () => {
  const lane = (third: number) => limitLanes([{ ...tried("host", 0, [read("current", 100, 1), read("spare", 30, 1), read("third", third, 1)]), auto_switch_state: undefined }])[0];
  const picks = { [lane(20).key]: "email:spare@x.com" };
  expect([laneTarget(lane(20), undefined)?.email, laneTarget(lane(100), picks[lane(100).key])?.email]).toEqual(["third@x.com", "spare@x.com"]);
  expect(lane(100).key).toBe(lane(20).key);
});

test("a lane shared by any two machines offers and does what each would alone", () => {
  // A fixed sequence, so a failure repeats.
  let seed = 7;
  const pick = <T,>(...of: T[]): T => of[(seed = (seed * 48271) % 2147483647) % of.length];
  const reading = (name: string) => ({
    ...read(name, pick(10, 20, 40, 100), pick(1, 10)),
    ...(pick(0, 0, 0, 1) ? { login_expired_at: NOW - pick(1, 8, 30) * 60_000 } : {}),
  });
  const scoped = (p: ReturnType<typeof reading>) => ({ ...p, usage: { ...p.usage, scoped: ["Fable", "Opus"].map((label) => ({ label, percent: pick(10, 10, 100), resets_at: NOW + 50 * H })) } });
  const machine = (id: string) => ({
    device: { ...tried(id, 5, ["me", "one", "two"].map((name) => scoped(reading(name))), { launch_profile: "me" }), auto_switch_state: pick(undefined, { exhausted_at: NOW - 5 * 60_000 }) } as LaneDevice,
    kind: pick("limit", "limit", "connection", "auth"), model: pick("claude-fable-5-2", "claude-opus-5-6"),
  });
  const kept = { mine: true, team_id: null, email: "kept@x.com", usage: scoped(read("kept", 10, 1)).usage };
  kept.usage.scoped[0].percent = 100;
  const shown = (machines: Array<ReturnType<typeof machine>>, device_ids: string[] | null) => {
    const on = machines.map((m) => m.device);
    const lanes = blockedLanes({
      sessions: machines.map((m) => ({ _id: m.device.device_id, owner_device_id: m.device.device_id, pending_api_error_kind: m.kind, model: m.model })),
      executorFor: laneExecutor(on), loginMachineFor: loginMachine(on, NOW), pool: [{ ...kept, device_ids }], now: NOW,
    });
    return { lanes: lanes.length, by: Object.fromEntries(on.map((d) => {
      const lane = lanes.find((l) => l.sessionIds.includes(d.device_id))!;
      return [d.device_id, { state: lane.state, cannotStay: lane.cannotStay, target: laneTarget(lane, undefined)?.email, offered: lane.accounts.map((a) => a.email).sort(), kept: lane.keptOff.map((a) => [a.email, a.measured]), arriving: lane.arriving, signIn: lane.state === "wait" && lane.signIn?.email }];
    })) };
  };
  let shared = 0;
  for (let i = 0; i < 4000; i++) {
    const [a, other] = [machine("a"), machine("b")];
    // Half the pairs hold the same readings, as machines sharing accounts mostly do.
    const b = pick(true, false) ? other : { ...other, device: { ...other.device, profiles: a.device.profiles } };
    const is_remote = pick(true, false);
    for (const m of [a, b]) m.device.is_remote = is_remote;
    const openTo = pick<string[] | null>(null, [], ["a"], ["b"]);
    const together = shown([a, b], openTo);
    if (together.lanes === 1) shared++;
    expect([i, a, b, openTo, together.by]).toEqual([i, a, b, openTo, { ...shown([a], openTo).by, ...shown([b], openTo).by }]);
  }
  expect(shared).toBeGreaterThan(50);
});

test("a sign-in ends the wait only of sessions whose model has room on that login", () => {
  const scoped = (percent: number) => ({ ...read("spare", 30, 1), login_expired_at: NOW - H, usage: { ...read("spare", 30, 1).usage, scoped: [{ label: "Fable", percent, resets_at: NOW + 50 * H }] } });
  const signIn = (percent: number, model: string) => {
    const mac: LaneDevice = { ...rented, profiles: [{ ...rented.profiles[0], pool_share_id: "s1" }, scoped(percent)] };
    const [lane] = blockedLanes({ sessions: [{ _id: "a", owner_device_id: "rented", pending_api_error_kind: "limit", model }], executorFor: laneExecutor([mac]), loginMachineFor: loginMachine([mac], NOW), pool: [], now: NOW });
    return [lane.state, lane.signIn?.email, lane.signIn?.ends];
  };
  // The daemon waits for that login whatever the sessions run, so it is offered either way.
  expect(signIn(100, "claude-fable-5-2")).toEqual(["wait", "spare@x.com", []]);
  expect(signIn(100, "claude-opus-5-6")).toEqual(["wait", "spare@x.com", ["a"]]);
  expect(signIn(10, "claude-fable-5-2")).toEqual(["wait", "spare@x.com", ["a"]]);
});

test("machines given different accounts keep rows of their own once their readings agree", () => {
  const machines = ["a", "b"].map((id) => ({ ...tried(id, 0, [read("current", 100, 1), read("two", 20, 1), read("three", 40, 1)]), auto_switch_state: undefined }));
  const targets = (picks: Record<string, string>) => blockedLanes({
    sessions: machines.map((d) => ({ _id: d.device_id, owner_device_id: d.device_id, pending_api_error_kind: "limit" })),
    executorFor: laneExecutor(machines), pool: [], pickedOn: (id) => picks[id], now: NOW,
  }).map((l) => [l.sessionIds, laneTarget(l, picks[l.devices[0].device_id])?.email]);
  expect(targets({ a: "email:three@x.com", b: "email:two@x.com" })).toEqual([[["a"], "three@x.com"], [["b"], "two@x.com"]]);
  expect(targets({ a: "email:three@x.com", b: "email:three@x.com" })).toEqual([[["a", "b"], "three@x.com"]]);
});

test("a signed-out machine whose only login is spent for its sessions' model waits, whatever stopped them", () => {
  const usage = { ...read("me", 10, 1).usage, scoped: [{ label: "Fable", percent: 100, resets_at: NOW + 50 * H }] };
  const mac: LaneDevice = { ...rented, active_email: "me@x.com", profiles: [{ name: "me", email: "me@x.com", login_expired_at: NOW - H, usage }] };
  const lane = (kind: string, model: string, now = NOW) =>
    blockedLanes({ sessions: [{ _id: "a", owner_device_id: "rented", pending_api_error_kind: kind, model }], executorFor: laneExecutor([mac]), loginMachineFor: loginMachine([mac], now), pool: [], now })[0];
  for (const kind of ["auth", "limit", "connection", "context"]) {
    expect([kind, lane(kind, "claude-fable-5-2").state, lane(kind, "claude-fable-5-2").signIn?.ends]).toEqual([kind, "wait", []]);
    // For a model it still has room for, the sign-in is what brings them back.
    expect([kind, lane(kind, "claude-opus-5-6").state, lane(kind, "claude-opus-5-6").signIn?.ends]).toEqual([kind, "wait", ["a"]]);
  }
  // So it is once the week has reset.
  const reset = lane("auth", "claude-fable-5-2", NOW + 51 * H);
  expect([reset.state, reset.signIn?.ends]).toEqual(["wait", ["a"]]);
});

test("a kept-off account with a current reading for the sessions' model is offered before one without", () => {
  const row = (name: string, percent: number, resetsInH: number): LanePoolRow => ({ mine: true, team_id: null, email: `${name}@x.com`, device_ids: [], usage: { ...read(name, percent, 30).usage, scoped: [{ label: "Fable", percent, resets_at: NOW + resetsInH * H }] } });
  const machine = { ...tried("host", 0, [read("current", 100, 1)]), auto_switch_state: undefined };
  const [lane] = blockedLanes({ sessions: [{ _id: "a", owner_device_id: "host", pending_api_error_kind: "limit", model: "claude-fable-5-2" }], executorFor: laneExecutor([machine]), pool: [row("stale", 5, -0.1), row("fresh", 30, 50)], now: NOW });
  expect(lane.keptOff.map((a) => [a.email, a.measured])).toEqual([["fresh@x.com", true], ["stale@x.com", false]]);
});

test("a signed-out machine on a spent login waits for the sign-in to its other one, and never continues on the first", () => {
  const login = (name: string, fable: number) => ({ ...read(name, 30, 90), login_expired_at: NOW - H, usage: { ...read(name, 30, 90).usage, scoped: [{ label: "Fable", percent: fable, resets_at: NOW + 50 * H }] } });
  const mac: LaneDevice = { ...rented, active_email: "me@x.com", profiles: [login("me", 100), login("spare", 10)] };
  for (const kind of ["limit", "context", "auth"]) {
    const [lane] = blockedLanes({ sessions: [{ _id: "a", owner_device_id: "rented", pending_api_error_kind: kind, model: "claude-fable-5-2" }], executorFor: laneExecutor([mac]), loginMachineFor: loginMachine([mac], NOW), pool: [], now: NOW });
    expect([kind, lane.state, lane.signIn?.email]).toEqual([kind, "wait", "spare@x.com"]);
  }
});

test("sessions cannot stay on a dead login while another account takes them", () => {
  const mac: LaneDevice = { ...rented, active_email: "me@x.com", profiles: [{ ...read("me", 10, 1), login_expired_at: NOW - H }, rented.profiles[1]] };
  const lane = authLane(mac);
  expect([lane.state, lane.cannotStay, laneTarget(lane, "")?.email]).toEqual(["switch", true, "room@x.com"]);
});

test("a machine with no Claude account at all asks for a sign-in, whatever stopped its sessions", () => {
  for (const kind of ["auth", "limit", "context"]) {
    const mac: LaneDevice = { ...rented, profiles: [] };
    const [lane] = blockedLanes({ sessions: [{ _id: "a", owner_device_id: "rented", pending_api_error_kind: kind }], executorFor: laneExecutor([mac]), loginMachineFor: loginMachine([mac], NOW), pool: [], now: NOW });
    expect([kind, lane.state, lane.signIn?.device.device_id]).toEqual([kind, "wait", "rented"]);
  }
});

test("no sign-in is offered for a spent login that is kept for one job", () => {
  const mac = (usage: ReturnType<typeof room>): LaneDevice => ({ ...rented, active_email: "me@x.com", profiles: [{ name: "me", email: "me@x.com", login_expired_at: NOW - H, reserved_for: "reviews", usage }] });
  expect([authLane(mac(spent(1))).state, authLane(mac(spent(1))).signIn]).toEqual(["wait", undefined]);
  expect(authLane(mac(room(10))).signIn?.device.device_id).toBe("rented");
});
