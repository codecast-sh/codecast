// The blocked banner's model: which machines the parked sessions run on, and
// what each group of them can do now. Accounts belong to machines. A laptop
// holds its own logins, a line host holds only the pool copies opened to it, and
// a personal account can be narrowed off some machines on purpose. So "is there
// an account with room?" has one answer per machine, never one for the fleet.
// The banner draws one lane per group of machines that share an inventory, and
// each lane says what will happen there: continue, switch, or wait for a reset
// (with the account that would end the wait, when one is kept off them).
import { claudeSignedOut, fleetAccount, isExhaustionCurrent, isFleetProfile, isUsageExhausted, profileHasSetupToken, profileNeedsSignIn, runsPushedLogin, type CcUsage } from "@codecast/convex/convex/ccAccountsShared";
import { deadLoginWithRoom, exhaustedLabel, fallbackProfiles, isWindowUnmeasured, limitWindows, peggedWindow, rankByHeadroom, rankPlaced, type AccountPlacement } from "@codecast/shared/contracts";

export type LaneProfile = AccountPlacement & {
  name: string;
  email?: string;
  usage?: CcUsage;
  reserved_for?: string | null;
  access_refused_at?: number | null;
  login_expired_at?: number | null;
  setup_token?: { expires_at: number };
  /** Set on a copy from an account pool, never on a login saved on the machine. */
  pool_share_id?: string;
  /** No line host is moved onto it, as the server says. */
  line_refused?: boolean;
};

/** One machine as `accountSwitch.listAccountProfiles` reports it. */
export type LaneDevice = {
  device_id: string;
  label: string;
  is_remote: boolean;
  line_host?: boolean;
  online: boolean;
  active_email?: string;
  launch_profile?: string;
  fleet_store?: boolean;
  /** Set on a machine read through its ChatGPT login (needsPerson.codexDevice): the pool holds Claude accounts only. */
  codex?: boolean;
  /** `exhausted_at`: when recovery found no account left to try here. */
  auto_switch_state?: { exhausted_at?: number };
  profiles: LaneProfile[];
};

/** One row of the account pool (`accountPool.listPool`). */
export type LanePoolRow = { mine: boolean; team_id: string | null; email: string; device_ids?: string[] | null; usage?: CcUsage | null; line_refused?: boolean };

export type LaneAccount = AccountPlacement & { key: string; name: string; email?: string; usage?: CcUsage; missingOn: string[] };

/** One of your accounts with room that the pool keeps off a lane's machines. */
export type KeptOffAccount = {
  email: string;
  usage?: CcUsage;
  deviceIds: string[];
  /** A reading of its current windows, for the models the lane's sessions run, shows the room; unset, it is a guess. */
  measured: boolean;
};

export type LaneSession = { _id: string; pending_api_error_kind?: string | null; model?: string | null };

export type BlockedLane = {
  /** Names the lane while readings move, so what the person picked on it stays. */
  key: string;
  /** The machines, as a person names them: "MacBook", "5 line hosts". */
  label: string;
  devices: LaneDevice[];
  sessionIds: string[];
  /** The accounts these machines run now. */
  fleetEmails: string[];
  fleetUsage?: CcUsage;
  /** The accounts these machines can run at all, spent or not. */
  heldAccounts: string[];
  /**
   * continue: a continue can work on the account they run now.
   * switch: that account is spent or signed out, or they run on none, and
   *   another one here has room.
   * wait: every account these machines can use is spent, or they are signed
   *   out and `signIn` is what brings them back.
   * offline: no machine can act on them until their owner is back.
   */
  state: "continue" | "switch" | "wait" | "offline";
  /** Recovery already found the account they run now spent, or its login is dead, so a restart there would only stop again. */
  cannotStay: boolean;
  /** The machine to sign in on, and the sessions its login stopped, which the
   *  sign-in restarts. Set while those would continue on that login, or while the
   *  lane waits although a login of the machine has room: then signing in ends the
   *  wait whatever stopped the sessions, so none of them need have stopped on it.
   *  A switch needs none.
   *  `email` is the saved login to sign in as, which need not be the one the
   *  machine names; unset, it is that one.
   *  `ends`: the sessions that can run once it is done. The others' model has no
   *  room on that login, so for them it is worth offering and not worth asking. */
  signIn?: { device: LaneDevice; sessionIds: string[]; email?: string; ends: string[] };
  /** Accounts to move to, in the switcher's order; `missingOn` names lane machines without it. */
  accounts: LaneAccount[];
  /** Saved accounts that cannot take the sessions, with why. */
  unavailable: Array<[email: string, why: string]>;
  /** When the first account these machines can use reopens, and which. */
  resumesAt?: number;
  resumesOn?: string;
  /** Accounts with room that the pool keeps off these machines: those a current reading shows it for first, then the most room. */
  keptOff: KeptOffAccount[];
  /** Accounts opened to these machines whose copy has not reached all of them yet. */
  arriving: string[];
};

const emailKey = (e?: string | null) => (e ?? "").trim().toLowerCase();

const reachable = (p: LaneProfile, now: number) =>
  !p.access_refused_at && !p.reserved_for && (!p.login_expired_at || (!!p.setup_token && p.setup_token.expires_at > now));

/** A profile a machine may run: reachable, and not one a line host refuses. */
const usableOn = (d: LaneDevice, p: LaneProfile, now: number) => reachable(p, now) && !(d.line_host && p.line_refused);

function laneLabel(devices: LaneDevice[]): string {
  if (devices[0]?.codex) return `${laneLabel(devices.map((d) => ({ ...d, codex: false })))} · Codex`;
  if (devices.length === 0) return "Offline machine";
  if (devices.every((d) => d.line_host)) return devices.length === 1 ? devices[0].label : `${devices.length} line hosts`;
  if (devices.length === 1) return devices[0].label;
  if (devices.length === 2) return `${devices[0].label} + ${devices[1].label}`;
  return `${devices[0].label} + ${devices.length - 1} more`;
}

/** A reading of the account's current windows that leaves room in them. One
 *  whose window rolled over since says nothing about the new window. */
function showsRoom(usage: CcUsage | undefined, now: number, models?: readonly string[]): boolean {
  if (!usage || isUsageExhausted(usage, now, models)) return false;
  const windows = limitWindows(usage, models);
  return windows.length > 0 && !windows.some((w) => isWindowUnmeasured(w, usage.fetched_at, now));
}

/** Recovery tried every account here, and no reading taken since shows room on
 *  this one. An old meter whose window rolled over reads as room, while the
 *  account may have refused the sessions minutes ago. */
function foundSpent(d: LaneDevice, usage: CcUsage | undefined, now: number, models?: readonly string[]): boolean {
  const at = d.auto_switch_state?.exhausted_at;
  return isExhaustionCurrent(at, d.profiles, now) && ((usage?.fetched_at ?? 0) <= at! || !showsRoom(usage, now, models));
}

/** The accounts here that recovery was refused by. It skips a login that is
 *  already dead (fallbackProfiles), so its mark says nothing about one that
 *  died before. */
function refusedAccounts(d: LaneDevice, now: number, models?: readonly string[]): Set<string> {
  const at = d.auto_switch_state?.exhausted_at ?? 0;
  const skipped = (p: LaneProfile) => !!p.login_expired_at && p.login_expired_at <= at && !(p.setup_token && p.setup_token.expires_at > at);
  return new Set(d.profiles.filter((p) => !skipped(p) && foundSpent(d, p.usage, now, models)).map((p) => emailKey(p.email) || p.name));
}

/** Machines that hold the same accounts and run the same one. */
function inventoryKey(d: LaneDevice, now: number): string {
  const emails = [...new Set(d.profiles.map((p) => emailKey(p.email)).filter(Boolean))].sort();
  return `${d.codex ? "codex|" : ""}${d.line_host ? "line" : d.is_remote ? "remote" : "local"}|${emailKey(fleetAccount(d, now).email)}|${emails.join(",")}`;
}

/** The meter of the account a machine runs. */
const fleetUsageOf = (d: LaneDevice, now: number) => d.profiles.find((p) => isFleetProfile(p, d, now))?.usage;

/** The sessions one machine has in the banner: the models they run, and whether
 *  a usage limit stopped them all. */
type MachineLoad = { models: string[]; limitOnly: boolean };

// The profiles that are the account a machine runs: its own login and the
// pool's copy of the same account can both be here, one dead and one live.
const fleetProfilesOf = (d: LaneDevice, now: number) => d.profiles.filter((p) => isFleetProfile(p, d, now));

/** The account a machine runs refuses the credential it runs on, a revoked
 *  token say. A sign-in here does not renew that, so its sessions leave the
 *  account, or wait. */
function accessRefused(d: LaneDevice, now: number): boolean {
  const running = fleetProfilesOf(d, now);
  return running.length > 0 && running.every((p) => !!p.access_refused_at);
}

/** Nothing can continue on a machine that runs on no account, or on one whose login is dead. */
const signedOutOn = (d: LaneDevice, now: number) => claudeSignedOut(d, now) || fleetProfilesOf(d, now).some((p) => profileNeedsSignIn(p, now));

/** The accounts here that sessions on these models cannot run on now. */
const closedAccounts = (d: LaneDevice, now: number, models?: readonly string[]) =>
  new Set([...refusedAccounts(d, now, models), ...d.profiles.filter((p) => isUsageExhausted(p.usage, now, models)).map((p) => emailKey(p.email) || p.name)]);

/** The saved login to bring a signed-out machine back on, the one it names
 *  first. One with room for the models its sessions run comes before one with
 *  room for others only: the daemon keeps the machine off the pool while any
 *  login there has room, so that sign-in is still what gets it running. */
function loginToRevive(d: LaneDevice, now: number, models?: readonly string[]): LaneProfile | undefined {
  if (!signedOutOn(d, now)) return undefined;
  const logins = [...fleetProfilesOf(d, now), ...d.profiles];
  const withRoom = (closed: Set<string>) => deadLoginWithRoom(logins.filter((p) => !closed.has(emailKey(p.email) || p.name)), now);
  return withRoom(closedAccounts(d, now, models)) ?? withRoom(closedAccounts(d, now));
}

/** A signed-out machine whose own login is spent for the models its sessions
 *  run: a continue would land on it again. One that names none of its logins is
 *  judged on them all. */
function loginSpent(d: LaneDevice, now: number, models?: readonly string[]): boolean {
  if (!signedOutOn(d, now)) return false;
  const own = d.profiles.filter((p) => !p.pool_share_id);
  // The one it names counts also when it is kept for one job.
  const named = own.filter((p) => isFleetProfile(p, d, now));
  const logins = named.length > 0 ? named : own.filter((p) => !p.reserved_for);
  const refused = refusedAccounts(d, now, models);
  return logins.length > 0 && logins.every((p) => isUsageExhausted(p.usage, now, models) || refused.has(emailKey(p.email) || p.name));
}

/** A sign-in brings this signed-out machine's sessions back: a login saved here
 *  has room, or the machine holds no account at all that is known to be spent. */
function signInRevives(d: LaneDevice, now: number, models?: readonly string[]): boolean {
  if (!signedOutOn(d, now)) return false;
  if (loginToRevive(d, now, models)) return true;
  return !d.profiles.some((p) => !!p.email && usableOn(d, p, now)) && !loginSpent(d, now, models) && refusedAccounts(d, now, models).size === 0;
}

/** A machine as a switch on it is ranked: its profiles that can take its
 *  sessions, and the account they would move from, which is none off a dead
 *  login, since the live copy of that same account is then one to move to. */
export function switchView<D extends LaneDevice>(d: D, now: number, models?: readonly string[]): D {
  return {
    ...d,
    active_email: signedOutOn(d, now) ? undefined : fleetAccount(d, now).email,
    profiles: d.profiles.filter((p) => usableOn(d, p, now) && !foundSpent(d, p.usage, now, models) && !isUsageExhausted(p.usage, now, models)),
  };
}

/** Your own accounts with room that these machines lack: kept off them by the
 *  pool, or opened to them with a copy still on its way. */
function poolOffer(devices: readonly LaneDevice[], pool: readonly LanePoolRow[], now: number, models: readonly string[]): Pick<BlockedLane, "keptOff" | "arriving"> {
  const keptOff: KeptOffAccount[] = [];
  const arriving: string[] = [];
  if (devices.some((d) => d.codex)) return { keptOff, arriving };
  for (const r of pool) {
    if (!r.mine || r.team_id) continue;
    const email = emailKey(r.email);
    const usage = r.usage ?? undefined;
    if (isUsageExhausted(usage, now, models)) continue;
    if (devices.some((d) => d.line_host) && r.line_refused) continue;
    const missing = devices.filter((d) => !d.profiles.some((p) => emailKey(p.email) === email));
    if (missing.length === 0) continue;
    const list = r.device_ids ?? null;
    if (list && missing.some((d) => !list.includes(d.device_id))) keptOff.push({ email, usage, deviceIds: list, measured: showsRoom(usage, now, models) });
    else arriving.push(email);
  }
  return { keptOff, arriving };
}

/** Everything a lane would show and do for a machine by itself: stay or leave
 *  its account, which accounts it is offered and which first, and, when it
 *  waits, what would end that. Machines share a lane only when all of it
 *  agrees: merged, one would be continued on an account that stopped the
 *  other's sessions. */
function decisionKey(d: LaneDevice, now: number, { models, limitOnly }: MachineLoad, pool: readonly LanePoolRow[]): string {
  const list = (names: Iterable<string>) => [...new Set(names)].sort().join(",");
  const usage = fleetUsageOf(d, now);
  const refused = accessRefused(d, now) || foundSpent(d, usage, now, models);
  const signedOut = signedOutOn(d, now);
  const stays = !signedOut && !refused && !(limitOnly && isUsageExhausted(usage, now, models));
  const view = switchView(d, now, models);
  const open = fallbackProfiles(view.profiles, view.active_email, now, models).map((p) => emailKey(p.email));
  const spent = d.profiles.filter((p) => foundSpent(d, p.usage, now, models)).map((p) => `${emailKey(p.email) || p.name}/${p.pool_share_id ? "pool" : "own"}`);
  const parts = [stays ? "stay" : refused ? "refused" : "metered", signedOut ? "out" : "in", list(open), list(spent)];
  if (stays) return parts.join("|");
  if (open.length > 0) return [...parts, open[0]].join("|");
  const usable = d.profiles.some((p) => !!p.email && usableOn(d, p, now));
  const { keptOff, arriving } = poolOffer([d], pool, now, models);
  return [...parts, list(keptOff.map((a) => a.email)), list(arriving), usable ? "spent" : loginSpent(d, now, models) ? "used up" : "dead", list(refusedAccounts(d, now, models)), loginToRevive(d, now, models)?.email, list(models)].join("|");
}

/** The machine to sign in on for a session, and whether that sign-in restarts
 *  the session once it stopped on login (completeLoginFlow). */
export type SignInMachine = { device: LaneDevice; restarts: boolean };

/** Whose login a session needs. A remote on a pushed copy of the primary's can
 *  never sign in itself. A session whose own machine is offline is taken over by
 *  the primary (laneExecutor): signing in there does nothing for the login that
 *  stopped it, so it is asked for only when the primary is signed out itself. */
export function loginMachine(devices: readonly LaneDevice[], now: number): (s: { owner_device_id?: string | null }) => SignInMachine | undefined {
  const primary = devices.find((d) => d.online && !d.is_remote);
  return (s) => {
    const owner = devices.find((d) => d.device_id === s.owner_device_id);
    if (!s.owner_device_id || (owner && runsPushedLogin({ is_remote: owner.is_remote, cc_accounts: owner }))) return primary && { device: primary, restarts: true };
    if (owner?.online) return owner.is_remote ? undefined : { device: owner, restarts: true };
    // The sign-in leaves a cloud host's sessions to that host; they can be continued here once it is done.
    return primary && signedOutOn(primary, now) ? { device: primary, restarts: !owner?.is_remote } : undefined;
  };
}

export function blockedLanes<S extends LaneSession>(input: {
  sessions: readonly S[];
  executorFor: (session: S) => LaneDevice | undefined;
  /** Given, the lanes say where a sign-in helps (loginMachine). */
  loginMachineFor?: (session: S) => SignInMachine | undefined;
  pool: readonly LanePoolRow[];
  /** The account the person picked for a machine ("" to stay). Machines with
   *  different picks keep lanes of their own, or one pick would undo another. */
  pickedOn?: (deviceId: string) => string | undefined;
  now: number;
}): BlockedLane[] {
  const { now } = input;
  type Group = { inventory: string; devices: Map<string, LaneDevice>; sessions: S[] };
  const groups = new Map<string, Group>();
  // Each machine is judged on its own sessions: a week scoped to one model
  // refuses only the machines that run it.
  const loads = new Map<string, MachineLoad>();
  const placed = input.sessions.map((sess) => {
    const d = input.executorFor(sess);
    const inventory = d ? inventoryKey(d, now) : "offline";
    const at = `${d?.device_id}|${inventory}`;
    const load = loads.get(at) ?? { models: [], limitOnly: true };
    if (sess.model && !load.models.includes(sess.model)) load.models.push(sess.model);
    if (sess.pending_api_error_kind && sess.pending_api_error_kind !== "limit") load.limitOnly = false;
    loads.set(at, load);
    return { sess, d, inventory, load };
  });
  const modelsOn = new Map<LaneDevice, string[]>();
  for (const { sess, d, inventory, load } of placed) {
    const key = d ? [inventory, decisionKey(d, now, load, input.pool), input.pickedOn?.(d.device_id) ?? "unpicked"].join("|") : inventory;
    if (d) modelsOn.set(d, load.models);
    const g: Group = groups.get(key) ?? { inventory, devices: new Map(), sessions: [] };
    if (d) g.devices.set(d.device_id, d);
    g.sessions.push(sess);
    groups.set(key, g);
  }

  const lanes: BlockedLane[] = [];
  for (const g of groups.values()) {
    const devices = [...g.devices.values()];
    const models = [...new Set(g.sessions.map((s) => s.model).filter((m): m is string => !!m))];
    const refusedOn = (d: LaneDevice, usage: CcUsage | undefined) => foundSpent(d, usage, now, modelsOn.get(d));
    const fleetEmailOf = (d: LaneDevice) => fleetAccount(d, now).email;
    const fleetEmails = [...new Set(devices.map(fleetEmailOf).filter((e): e is string => !!e))];
    const fleetUsage = devices.map((d) => fleetUsageOf(d, now)).find((u) => !!u);

    // Switch targets: what auto-switch itself would rank on each machine.
    const options: LaneAccount[] = [];
    for (const d of devices) {
      const { profiles, active_email } = switchView(d, now, modelsOn.get(d));
      const candidates = fallbackProfiles(profiles, active_email, now, modelsOn.get(d));
      for (const p of candidates) {
        const k = p.email ? `email:${p.email}` : `name:${p.name}`;
        if (!options.some((o) => o.key === k)) options.push({ key: k, name: p.name, email: p.email, usage: p.usage, missingOn: [], on_machines: p.on_machines, kept: p.kept });
      }
    }
    for (const o of options) {
      o.missingOn = devices.filter((d) => !d.profiles.some((p) => (o.email ? p.email === o.email : p.name === o.name))).map((d) => d.label);
    }
    const accounts = rankPlaced(rankByHeadroom(options, now), now);
    const offered = new Set(accounts.map((a) => a.email).filter(Boolean));

    const unavailable = new Map<string, string>();
    for (const d of devices) {
      for (const p of d.profiles) {
        if (!p.email || p.email === fleetEmailOf(d) || offered.has(p.email) || unavailable.has(p.email)) continue;
        const why = d.line_host && p.line_refused
          ? "refused on line hosts"
          : p.reserved_for
            ? `reserved for ${p.reserved_for}`
            : p.access_refused_at
              ? "access refused"
              : !reachable(p, now)
                ? "signed out"
                : isUsageExhausted(p.usage, now, modelsOn.get(d))
                  ? exhaustedLabel(p.usage, now)
                  : refusedOn(d, p.usage)
                    ? "no room when last tried"
                    : null;
        if (why) unavailable.set(p.email, why);
      }
    }

    const limitOnly = g.sessions.every((s) => !s.pending_api_error_kind || s.pending_api_error_kind === "limit");
    const refused = (d: LaneDevice) => accessRefused(d, now) || refusedOn(d, fleetUsageOf(d, now));
    const fleetRefused = devices.length > 0 && devices.every(refused);
    const fleetSpent = devices.length > 0 && devices.every((d) => isUsageExhausted(fleetUsageOf(d, now), now, modelsOn.get(d)) || refused(d));
    const signedOut = devices.length > 0 && devices.every((d) => signedOutOn(d, now));
    const holdsUsable = devices.some((d) => d.profiles.some((p) => !!p.email && usableOn(d, p, now)));
    // A meter may be wrong about sessions another error stopped. An account that
    // recovery was refused by takes none of them, whatever stopped them, also
    // once its login has expired. Nor does one that refuses its token, or a
    // signed-out machine whose own login is spent: it needs a reset, or a
    // sign-in to another.
    const loginsRefused = devices.length > 0 && devices.every((d) => accessRefused(d, now) || refusedAccounts(d, now, modelsOn.get(d)).size > 0 || loginSpent(d, now, modelsOn.get(d)));
    // A Codex session runs on its ChatGPT login, which a Claude sign-in does not touch.
    const loginOf = (s: S) => (devices.some((d) => d.codex) ? undefined : input.loginMachineFor?.(s));
    // Nothing runs on a dead login, so a machine a person can sign in on waits for that.
    const signInFirst = signedOut && g.sessions.some((s) => {
      const on = loginOf(s)?.device;
      return devices.some((d) => d.device_id === on?.device_id && signInRevives(d, now, modelsOn.get(d)));
    });
    const mustMove = signedOut ? holdsUsable || loginsRefused || signInFirst : fleetRefused || (limitOnly && fleetSpent);
    const state: BlockedLane["state"] =
      devices.length === 0 ? "offline" : !mustMove ? "continue" : accounts.length > 0 ? "switch" : "wait";
    const stoppedOnLogin = g.sessions.filter((s) => s.pending_api_error_kind === "auth");
    // A live setup token carries the account whatever became of its login, so a restart is the cure there.
    const signInHelps = (d: LaneDevice) =>
      state === "continue" ? !fleetProfilesOf(d, now).some((p) => profileHasSetupToken(p, now)) : state === "wait" && signInRevives(d, now, modelsOn.get(d));
    const signInDevice = (state === "wait" ? g.sessions : stoppedOnLogin).map((s) => loginOf(s)?.device).find((d) => !!d && signInHelps(d));
    const revived = signInDevice && loginToRevive(signInDevice, now, modelsOn.get(signInDevice));
    const signIn = signInDevice && {
      device: signInDevice,
      sessionIds: stoppedOnLogin.filter((s) => { const on = loginOf(s); return on?.restarts && on.device.device_id === signInDevice.device_id; }).map((s) => s._id),
      email: revived?.email,
      ends: g.sessions.filter((s) => !revived || !closedAccounts(signInDevice, now, s.model ? [s.model] : []).has(emailKey(revived.email) || revived.name)).map((s) => s._id),
    };

    // The wait ends at the first reset of any account these machines can run.
    let resumesAt: number | undefined;
    let resumesOn: string | undefined;
    if (state === "wait") {
      for (const d of devices) {
        for (const p of d.profiles) {
          if (!usableOn(d, p, now)) continue;
          const at = peggedWindow(p.usage, now)?.resets_at;
          if (at && at > now && (resumesAt === undefined || at < resumesAt)) {
            resumesAt = at;
            resumesOn = p.email ?? p.name;
          }
        }
      }
    }

    // Only a wait asks for these: anywhere else a saved account already has room.
    const { keptOff, arriving } = state === "wait" ? poolOffer(devices, input.pool, now, models) : { keptOff: [], arriving: [] };

    const heldAccounts = [...new Set(devices.flatMap((d) => d.profiles.filter((p) => usableOn(d, p, now)).map((p) => emailKey(p.email) || p.name)))];
    lanes.push({
      key: [g.inventory, ...devices.map((d) => d.device_id).sort().slice(0, 1)].join("|"),
      label: laneLabel(devices),
      devices,
      sessionIds: g.sessions.map((s) => s._id),
      fleetEmails,
      fleetUsage,
      heldAccounts,
      state,
      cannotStay: state === "switch" && (signedOut || devices.some(refused)),
      signIn,
      accounts,
      unavailable: [...unavailable],
      resumesAt,
      resumesOn,
      keptOff: rankByHeadroom(keptOff, now).sort((a, b) => Number(b.measured) - Number(a.measured)),
      arriving,
    });
  }
  // Lanes a person can act on first, then the biggest.
  const rank = { switch: 0, continue: 1, wait: 2, offline: 3 } as const;
  return lanes.sort((a, b) => rank[a.state] - rank[b.state] || b.sessionIds.length - a.sessionIds.length);
}

/** One account that would end the wait of every lane in `lanes`. */
export type SharedOffer = { account: KeptOffAccount; /** Its reading shows the room for each of them. */ measured: boolean; lanes: BlockedLane[] };

/** The account each waiting lane is offered first, once per account: lanes
 *  split over what their machines hold, and are often offered the same one. */
export function sharedOffers(lanes: readonly BlockedLane[]): SharedOffer[] {
  const offers = new Map<string, SharedOffer>();
  for (const lane of lanes) {
    const account = lane.keptOff[0];
    if (!account) continue;
    const offer = offers.get(account.email);
    if (offer) {
      offer.lanes.push(lane);
      offer.measured &&= account.measured;
    } else offers.set(account.email, { account, measured: account.measured, lanes: [lane] });
  }
  return [...offers.values()];
}

/** The device list that opens `account` to a lane's machines as well. */
export function openedDeviceIds(account: KeptOffAccount, lane: Pick<BlockedLane, "devices">): string[] {
  return [...new Set([...account.deviceIds, ...lane.devices.map((d) => d.device_id)])].sort();
}

/** Which account a lane continues on; undefined is what its machines run now.
 *  `chosen` is the person's pick ("" to stay), else the account the machine
 *  proposed. Without one, or once the chosen account can no longer take the
 *  sessions, it is the account with the most room every machine of the lane has
 *  when the current one is spent or they disagree. */
export function laneTarget(lane: BlockedLane, chosen: string | undefined): LaneAccount | undefined {
  if (chosen === "" && !lane.cannotStay) return undefined;
  const picked = lane.accounts.find((a) => a.key === chosen);
  if (picked) return picked;
  const moves = lane.state === "switch" || lane.fleetEmails.length > 1;
  return moves ? lane.accounts.find((a) => a.missingOn.length === 0) ?? lane.accounts[0] : undefined;
}

/** One request per account, including one for machines keeping their current login. */
export function restartBatches<T extends { _id: string }>(
  selected: readonly T[],
  laneOf: ReadonlyMap<string, BlockedLane>,
  targetFor: (lane: BlockedLane) => LaneAccount | undefined,
) {
  const batches = new Map<string, { target?: LaneAccount; sessions: T[] }>();
  for (const session of selected) {
    const lane = laneOf.get(session._id);
    if (!lane || (lane.state !== "continue" && lane.state !== "switch")) continue;
    const target = targetFor(lane);
    const key = target?.key ?? "";
    const batch = batches.get(key) ?? { target, sessions: [] as T[] };
    batch.sessions.push(session);
    batches.set(key, batch);
  }
  return Array.from(batches.values());
}
