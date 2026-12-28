// The blocked banner's model: which machines the parked sessions run on, and
// what each group of them can do now. Accounts belong to machines. A laptop
// holds its own logins, a line host holds only the pool copies opened to it, and
// a personal account can be narrowed off some machines on purpose. So "is there
// an account with room?" has one answer per machine, never one for the fleet.
// The banner draws one lane per group of machines that share an inventory, and
// each lane says what will happen there: continue, switch, or wait for a reset
// (with the account that would end the wait, when one is kept off them).
import { claudeSignedOut, fleetAccount, isFleetProfile, isUsageExhausted, profileHasSetupToken, profileNeedsSignIn, runsOwnFleet, runsPushedLogin, type CcUsage } from "@codecast/convex/convex/ccAccountsShared";
import { exhaustedLabel, fallbackProfiles, peggedWindow, rankByHeadroom } from "@codecast/shared/contracts";

export type LaneProfile = {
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
  profiles: LaneProfile[];
};

/** One row of the account pool (`accountPool.listPool`). */
export type LanePoolRow = { mine: boolean; team_id: string | null; email: string; device_ids?: string[] | null; usage?: CcUsage | null; line_refused?: boolean };

export type LaneAccount = { key: string; name: string; email?: string; usage?: CcUsage; missingOn: string[] };

/** One of your accounts with room that the pool keeps off a lane's machines. */
export type KeptOffAccount = { email: string; usage?: CcUsage; deviceIds: string[] };

export type LaneSession = { _id: string; pending_api_error_kind?: string | null; model?: string | null };

export type BlockedLane = {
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
   * wait: every account these machines can use is spent.
   * offline: no machine can act on them until their owner is back.
   */
  state: "continue" | "switch" | "wait" | "offline";
  /** The machine whose login stopped sessions here, and those sessions. Set while
   *  they would continue on that login, or wait although its account has room:
   *  then signing in brings them back before the reset. A switch needs none. */
  signIn?: { device: LaneDevice; sessionIds: string[] };
  /** Accounts to move to, ranked by room; `missingOn` names lane machines without it. */
  accounts: LaneAccount[];
  /** Saved accounts that cannot take the sessions, with why. */
  unavailable: Array<[email: string, why: string]>;
  /** When the first account these machines can use reopens, and which. */
  resumesAt?: number;
  resumesOn?: string;
  /** Accounts with room that the pool keeps off these machines, freshest first. */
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
  if (devices.length === 0) return "Offline machine";
  if (devices.every((d) => d.line_host)) return devices.length === 1 ? devices[0].label : `${devices.length} line hosts`;
  if (devices.length === 1) return devices[0].label;
  if (devices.length === 2) return `${devices[0].label} + ${devices[1].label}`;
  return `${devices[0].label} + ${devices.length - 1} more`;
}

/** Machines that hold the same accounts and run the same one decide the same way. */
function inventoryKey(d: LaneDevice, now: number): string {
  const emails = [...new Set(d.profiles.map((p) => emailKey(p.email)).filter(Boolean))].sort();
  return `${d.line_host ? "line" : d.is_remote ? "remote" : "local"}|${emailKey(fleetAccount(d, now).email)}|${emails.join(",")}`;
}

type OwnedSession = { owner_device_id?: string | null };

/** Which machine acts for a session, and which one's login it ran on. */
export function sessionMachines<D extends LaneDevice>(devices: readonly D[]) {
  const byId = new Map(devices.map((d) => [d.device_id, d]));
  const ownerOf = (s: OwnedSession) => (s.owner_device_id ? byId.get(s.owner_device_id) : undefined);
  const asDevice = (d: D) => ({ is_remote: d.is_remote, cc_accounts: d });
  // The online primary (non-remote) machine, whose keychain holds the login a
  // remote runs a pushed copy of: such a remote can never sign in itself.
  const primary = devices.find((d) => d.online && !d.is_remote);
  return {
    // A remote on a pushed copy of the primary's login is revived through the
    // primary; a cloud host on its own fleet store (the line pool) runs and is
    // judged on its own accounts, the routing insertSwitchCommands applies.
    executorFor: (s: OwnedSession): D | undefined => {
      const owner = ownerOf(s);
      return owner?.online && (!owner.is_remote || runsOwnFleet(asDevice(owner))) ? owner : primary;
    },
    // A session whose own Mac is offline can be taken over by the primary, but
    // signing in there does nothing for the login that stopped it.
    loginMachineFor: (s: OwnedSession): D | undefined => {
      if (!s.owner_device_id) return primary;
      const owner = ownerOf(s);
      if (!owner) return undefined;
      return runsPushedLogin(asDevice(owner)) ? primary : owner.online && !owner.is_remote ? owner : undefined;
    },
  };
}

export function blockedLanes<S extends LaneSession>(input: {
  sessions: readonly S[];
  executorFor: (session: S) => LaneDevice | undefined;
  loginMachineFor: (session: S) => LaneDevice | undefined;
  pool: readonly LanePoolRow[];
  now: number;
}): BlockedLane[] {
  const { now } = input;
  type Group = { devices: Map<string, LaneDevice>; sessions: S[] };
  const groups = new Map<string, Group>();
  for (const sess of input.sessions) {
    const d = input.executorFor(sess);
    const key = d ? inventoryKey(d, now) : "offline";
    const g: Group = groups.get(key) ?? { devices: new Map(), sessions: [] };
    if (d) g.devices.set(d.device_id, d);
    g.sessions.push(sess);
    groups.set(key, g);
  }

  const lanes: BlockedLane[] = [];
  for (const [key, g] of groups) {
    const devices = [...g.devices.values()];
    const models = [...new Set(g.sessions.map((s) => s.model).filter((m): m is string => !!m))];
    const fleetEmailOf = (d: LaneDevice) => fleetAccount(d, now).email;
    const fleetUsageOf = (d: LaneDevice) => d.profiles.find((p) => isFleetProfile(p, d, now))?.usage;
    const fleetEmails = [...new Set(devices.map(fleetEmailOf).filter((e): e is string => !!e))];
    const fleetUsage = devices.map(fleetUsageOf).find((u) => !!u);
    // The profiles that are the account a machine runs: its own login and the
    // pool's copy of the same account can both be here, one dead and one live.
    const fleetProfilesOf = (d: LaneDevice) => d.profiles.filter((p) => isFleetProfile(p, d, now));
    // Nothing can continue on a machine that runs on no account, or on one whose login is dead.
    const signedOutOn = (d: LaneDevice) => claudeSignedOut(d, now) || fleetProfilesOf(d).some((p) => profileNeedsSignIn(p, now));

    // Switch targets: what auto-switch itself would rank on each machine. Off a
    // dead login, the live copy of that same account is one of them.
    const options: LaneAccount[] = [];
    for (const d of devices) {
      const candidates = fallbackProfiles(d.profiles.filter((p) => usableOn(d, p, now)), signedOutOn(d) ? undefined : fleetEmailOf(d), now, models);
      for (const p of candidates) {
        const k = p.email ? `email:${p.email}` : `name:${p.name}`;
        const existing = options.find((o) => o.key === k);
        if (!existing) options.push({ key: k, name: p.name, email: p.email, usage: p.usage, missingOn: [] });
        else if (!existing.usage && p.usage) existing.usage = p.usage;
      }
    }
    for (const o of options) {
      o.missingOn = devices.filter((d) => !d.profiles.some((p) => (o.email ? p.email === o.email : p.name === o.name))).map((d) => d.label);
    }
    const accounts = rankByHeadroom(options, now);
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
                : isUsageExhausted(p.usage, now, models)
                  ? exhaustedLabel(p.usage, now)
                  : null;
        if (why) unavailable.set(p.email, why);
      }
    }

    const limitOnly = g.sessions.every((s) => !s.pending_api_error_kind || s.pending_api_error_kind === "limit");
    const fleetSpent = devices.length > 0 && devices.every((d) => isUsageExhausted(fleetUsageOf(d), now, models));
    const signedOut = devices.length > 0 && devices.every(signedOutOn);
    const holdsUsable = devices.some((d) => d.profiles.some((p) => !!p.email && usableOn(d, p, now)));
    const mustMove = signedOut ? holdsUsable : limitOnly && fleetSpent;
    const state: BlockedLane["state"] =
      devices.length === 0 ? "offline" : !mustMove ? "continue" : accounts.length > 0 ? "switch" : "wait";
    // A live setup token carries the account whatever became of its login, so a restart is the cure there.
    const loginOf = (s: S) => (s.pending_api_error_kind === "auth" ? input.loginMachineFor(s) : undefined);
    // The logins a sign-in could bring back: the account the machine runs or,
    // logged out and so naming none, the ones saved on it.
    const loginsOf = (d: LaneDevice) => (claudeSignedOut(d, now) ? d.profiles.filter((p) => !p.pool_share_id && !p.reserved_for) : fleetProfilesOf(d));
    const barred = (p: LaneProfile) => !!p.access_refused_at || isUsageExhausted(p.usage, now, models);
    // One is dead and its account is, on no profile here, known to be spent or refused.
    const deadWithRoom = (d: LaneDevice) => loginsOf(d).some((p) =>
      profileNeedsSignIn(p, now) && !barred(p) && !d.profiles.some((q) => !!p.email && emailKey(q.email) === emailKey(p.email) && barred(q)));
    const signInHelps = (d: LaneDevice) =>
      state === "continue" ? !fleetProfilesOf(d).some((p) => profileHasSetupToken(p, now)) : state === "wait" && deadWithRoom(d);
    const signInDevice = g.sessions.map(loginOf).find((d) => !!d && signInHelps(d));
    const signIn = signInDevice && {
      device: signInDevice,
      sessionIds: g.sessions.filter((s) => loginOf(s)?.device_id === signInDevice.device_id).map((s) => s._id),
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

    // Your own accounts the pool narrowed off these machines. Only a wait asks
    // for them: anywhere else a saved account already has room.
    const held = (d: LaneDevice, email: string) => d.profiles.some((p) => emailKey(p.email) === email);
    const personal = input.pool.filter((r) => r.mine && !r.team_id);
    const keptOff: KeptOffAccount[] = [];
    const arriving: string[] = [];
    if (state === "wait") {
      for (const r of personal) {
        const email = emailKey(r.email);
        if (isUsageExhausted(r.usage ?? undefined, now, models)) continue;
        if (devices.some((d) => d.line_host) && r.line_refused) continue;
        const missing = devices.filter((d) => !held(d, email));
        if (missing.length === 0) continue;
        const list = r.device_ids ?? null;
        if (list && missing.some((d) => !list.includes(d.device_id))) keptOff.push({ email, usage: r.usage ?? undefined, deviceIds: list });
        else arriving.push(email);
      }
    }

    const heldAccounts = [...new Set(devices.flatMap((d) => d.profiles.filter((p) => usableOn(d, p, now)).map((p) => emailKey(p.email) || p.name)))];
    lanes.push({
      key,
      label: laneLabel(devices),
      devices,
      sessionIds: g.sessions.map((s) => s._id),
      fleetEmails,
      fleetUsage,
      heldAccounts,
      state,
      signIn,
      accounts,
      unavailable: [...unavailable],
      resumesAt,
      resumesOn,
      keptOff: rankByHeadroom(keptOff, now),
      arriving,
    });
  }
  // Lanes a person can act on first, then the biggest.
  const rank = { switch: 0, continue: 1, wait: 2, offline: 3 } as const;
  return lanes.sort((a, b) => rank[a.state] - rank[b.state] || b.sessionIds.length - a.sessionIds.length);
}

/** The device list that opens `account` to a lane's machines as well. */
export function openedDeviceIds(account: KeptOffAccount, lane: Pick<BlockedLane, "devices">): string[] {
  return [...new Set([...account.deviceIds, ...lane.devices.map((d) => d.device_id)])].sort();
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
