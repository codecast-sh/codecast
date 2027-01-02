// What the inbox's blocked banner asks of the person. A row stays there until
// they act, so it lists only what a press of theirs ends. Work codecast is
// already bringing back stays on its own card and behind the header pill:
//   - a session parked on a usage limit while recovery switches accounts by
//     itself, until recovery has had its time and an account has room. While a
//     machine wakes its parks a few at a time, those still in line are
//     recovery's while the line moves, for two hours at most (inWakeLine). A
//     signed-out machine whose own login has room waits for a sign-in, which
//     recovery cannot do, so its parks are listed at once;
//   - a session another error stopped, while every account its machine can use
//     is spent: a continue would only stop again, until one reopens;
//   - a session on a machine kept for its records: the server refuses to
//     continue it while that stands, and picks it up afterwards. Its own card
//     says so, and neither the banner nor the pill lists it (continuable), nor
//     a message that waits there (movableWaits). A safety stop, which waits for
//     a review instead, is still listed;
//   - a full context window on a machine that has to leave its account first:
//     /compact would run on the account that refused (fullContexts);
//   - messages on a machine that is online: its daemon retries them, and
//     moving or killing the session is no answer to a slow or restarting one.
//     One it holds for a cause the person can end (heldForPerson) stays.
import type { MachineWait, RecoveryDecision } from "@codecast/shared/contracts";
import { isRecordsReservation, pendingProposal, recoveryModeOf, UNREVIVABLE_BANNER_KINDS } from "@codecast/shared/contracts";
import { BLOCKED_WINDOW_MS, runsOwnFleet } from "@codecast/convex/convex/ccAccountsShared";
import { blockedLanes, loginMachine, switchView, type BlockedLane, type LaneDevice, type LanePoolRow } from "./blockedLanes";
import { codexSessionLogin, isCodexAgent } from "./limitContinue";
import { heldForPerson, machineWaitReason, type HeldRow } from "./machineWait";

/** How long a limit park is recovery's to end before the banner asks for it: a
 *  switch takes up to 10 minutes to land, and its continues are paced. */
export const RECOVERY_TIME_MS = 30 * 60 * 1000;

/** The longest the banner leaves a park to its machine's wake line. A wake that
 *  got lost is not told apart from one still to come, so the line's word ends. */
export const WAKE_LINE_MS = 2 * 60 * 60 * 1000;

/** The account rows as `accountSwitch.listAccountProfiles` reports them. */
type AccountDevice = LaneDevice & {
  auto_switch?: boolean; ask_first?: boolean; auto_continue?: boolean;
  auto_switch_state?: LaneDevice["auto_switch_state"] & { releasing?: { ids: readonly string[]; since: number; next_at: number } };
  codex_accounts?: { active_email?: string; profiles: LaneDevice["profiles"] } | null;
};
export type RecoveryAccounts = readonly AccountDevice[];

type OnMachine = { owner_device_id?: string | null; agent_type?: string | null; codex_account?: string | null; codex_profile?: string | null };

/** The machine as a Codex session's lane reads it: the one ChatGPT login the
 *  session spends, since Codex switches no accounts. No meter is known for a
 *  login the machine no longer lists, nor for a provider profile's. A cloud
 *  host names its login without a meter, so the newest reading of that login on
 *  any of the person's machines (`metered`) stands in. */
function codexDevice<D extends LaneDevice>(d: D, sess: OnMachine, metered: (email: string) => LaneDevice["profiles"][number] | undefined): D {
  const listed = sess.codex_profile ? undefined : codexSessionLogin(d, sess.codex_account);
  const email = listed?.email ?? (sess.codex_profile || sess.codex_account ? undefined : (d as AccountDevice).codex_accounts?.active_email);
  const login = listed?.usage || !email ? listed : metered(email) ?? listed;
  return { ...d, codex: true, fleet_store: false, launch_profile: undefined, line_host: false, auto_switch_state: undefined, active_email: login?.email, profiles: login ? [login] : [] };
}

/** The machine a session's account belongs to. A remote on a pushed copy of
 *  the primary's login is revived through the primary; a cloud host on its own
 *  fleet store runs and is judged on its own accounts, the routing
 *  insertSwitchCommands applies. */
export function laneExecutor<D extends LaneDevice>(devices: readonly D[]): (sess: OnMachine) => D | undefined {
  const byId = new Map(devices.map((d) => [d.device_id, d]));
  const primary = devices.find((d) => d.online && !d.is_remote);
  const metered = (email: string) => devices
    .flatMap((d) => (d as AccountDevice).codex_accounts?.profiles ?? [])
    .filter((p) => p.email === email && p.usage)
    .sort((a, b) => (b.usage!.fetched_at ?? 0) - (a.usage!.fetched_at ?? 0))[0];
  return (sess) => {
    const owner = sess.owner_device_id ? byId.get(sess.owner_device_id) : undefined;
    const claude = owner && owner.online && (!owner.is_remote || runsOwnFleet({ is_remote: true, cc_accounts: owner })) ? owner : primary;
    if (!isCodexAgent(sess.agent_type)) return claude;
    const runsOn = owner?.online ? owner : claude;
    return runsOn && codexDevice(runsOn, sess, metered);
  };
}

type ProposingDevice = LaneDevice & NonNullable<Parameters<typeof pendingProposal>[0]>[number];

/** The switch a machine recommends and waits on, as the banner asks it, and which
 *  machine that is: only for an account that machine's lane would offer, while
 *  sessions are stopped there. Another machine may hold the same account. */
export function bannerProposal<D extends ProposingDevice>(sessions: ReadonlyArray<OnMachine & { model?: string | null }>, devices: readonly D[], now: number): (RecoveryDecision & { device_id: string }) | null {
  const executorFor = laneExecutor(devices);
  const modelsOn = (d: D) => sessions.filter((s) => s.model && executorFor(s) === d).map((s) => s.model!);
  const stopped = new Set(sessions.map(executorFor));
  const open = devices.filter((d) => stopped.has(d)).flatMap((d) => {
    const decision = pendingProposal([switchView(d, now, modelsOn(d))], now);
    return decision ? [{ ...decision, device_id: d.device_id }] : [];
  });
  return open.sort((a, b) => b.at - a.at)[0] ?? null;
}

type Parked = OnMachine & { _id: string; pending_api_error_kind?: string | null; pending_api_error_at?: number | null; updated_at?: number; model?: string | null };

type ReservationOf = (deviceId: string) => { reserved_for?: string | null } | undefined;

/** The parks a continue or a review can end: all but those on a machine kept
 *  for its records, which the server refuses to continue. A full context window
 *  is one of those: Continue sends it /compact. */
export function continuable<S extends Parked>(all: S[], deviceOf: ReservationOf): S[] {
  return all.filter((s) => s.pending_api_error_kind === "safety" || !s.owner_device_id || !isRecordsReservation(deviceOf(s.owner_device_id)));
}

/** The full context windows: `ready` for a /compact now, or behind a sign-in.
 *  A /compact runs on the account the session's machine is on, so it is no use
 *  while that one has to be left, or signed in to, first. */
export function fullContexts<S extends Parked>(full: S[], devices: readonly LaneDevice[], now: number): { ready: S[]; signIn: BlockedLane["signIn"]; signInEnds: Set<string> } {
  const lanes = blockedLanes({ sessions: full, executorFor: laneExecutor(devices), loginMachineFor: loginMachine(devices, now), pool: [], now });
  const held = new Set(lanes.filter((lane) => lane.state === "switch" || lane.state === "wait").flatMap((lane) => lane.sessionIds));
  const behind = lanes.filter((lane) => lane.state === "wait" && lane.signIn);
  return { ready: full.filter((s) => !held.has(s._id)), signIn: behind[0]?.signIn, signInEnds: new Set(behind.flatMap((lane) => lane.signIn!.ends)) };
}

/** The parks a machine is about to wake. One refused again since the release
 *  began has left the line, and a line whose next step is overdue has stopped.
 *  One the line may not reach before recovery gives it up for old
 *  (BLOCKED_WINDOW_MS) is the person's while they can still continue it. */
function inWakeLine(accounts: RecoveryAccounts, now: number): (s: Parked) => boolean {
  const since = new Map<string, number>();
  for (const { auto_switch_state: state } of accounts) {
    const line = state?.releasing;
    if (line && now - line.next_at < RECOVERY_TIME_MS && now - line.since < WAKE_LINE_MS) for (const id of line.ids) since.set(id, line.since);
  }
  return (s) => {
    const at = s.pending_api_error_at ?? s.updated_at ?? 0;
    return at <= (since.get(s._id) ?? -1) && now - at < BLOCKED_WINDOW_MS - WAKE_LINE_MS;
  };
}

/** `rows`: the parks that are the person's now. `atReset`: some wait for an
 *  account to reopen, so the pool has to be read: an account of the person's
 *  with room, kept off those machines, is one they can open to them. Only a
 *  reading of its current windows shows room; an unread one is a guess. */
export function blockedForPerson<S extends Parked>(blocked: S[], accounts: RecoveryAccounts | undefined, pool: readonly LanePoolRow[], now: number): { rows: S[]; atReset: boolean } {
  const limited = blocked.filter((s) => s.pending_api_error_kind === "limit");
  const others = blocked.filter((s) => s.pending_api_error_kind !== "limit" && !UNREVIVABLE_BANNER_KINDS.has(s.pending_api_error_kind ?? ""));
  // The person's machine: every machine recovers under its mode (hostRecovery.recoveryFleet).
  const person = accounts?.find((d) => !d.is_remote);
  if (!accounts || !person || blocked.length === 0) return { rows: blocked, atReset: false };
  if (recoveryModeOf({ cc_auto_switch: person.auto_switch, cc_recovery_ask: person.ask_first, cc_auto_continue: person.auto_continue }) !== "auto") return { rows: blocked, atReset: false };
  const executorFor = laneExecutor(accounts);
  const inLine = inWakeLine(accounts, now);
  // Judged apart: a meter that shows an account spent holds a limit park, and
  // need not hold a session another error stopped (blockedLanes).
  const waiting = [limited, others].flatMap((sessions) => blockedLanes({ sessions, executorFor, loginMachineFor: loginMachine(accounts, now), pool, now })).filter((lane) => lane.state === "wait");
  const spent = new Set(waiting.filter((lane) => !lane.keptOff.some((a) => a.measured)).flatMap((lane) => lane.sessionIds));
  const signInEnds = new Set(waiting.flatMap((lane) => lane.signIn?.ends ?? []));
  const full = blocked.filter((s) => s.pending_api_error_kind === "context");
  const contexts = fullContexts(full, accounts, now);
  const reachable = new Set([...contexts.ready.map((s) => s._id), ...contexts.signInEnds]);
  const rows = blocked.filter((s) => (s.pending_api_error_kind !== "context" || reachable.has(s._id)) && (signInEnds.has(s._id) || (!spent.has(s._id)
    && (s.pending_api_error_kind !== "limit" || (!inLine(s) && now - (s.pending_api_error_at ?? s.updated_at ?? 0) >= RECOVERY_TIME_MS)))));
  return { rows, atReset: waiting.length > 0 };
}

/** The machine waits something can end: nothing is delivered on a machine kept
 *  for its records, or moved off it, while that stands. */
export function movableWaits<Row>(waits: MachineWait<Row>[], deviceOf: ReservationOf): MachineWait<Row>[] {
  return waits.filter((w) => !isRecordsReservation(deviceOf(w.deviceId)));
}

export function waitsForPerson<Row extends HeldRow>(waits: MachineWait<Row>[], deviceOf: (deviceId: string) => Parameters<typeof machineWaitReason>[0]): MachineWait<Row>[] {
  return waits.flatMap((w) => {
    const reason = machineWaitReason(deviceOf(w.deviceId));
    if (reason === "offline" || reason === "unreachable") return [w];
    const rows = w.rows.filter(({ row }) => heldForPerson(row));
    return rows.length ? [{ ...w, rows, since: rows[0].since }] : [];
  });
}
