/**
 * A role's standing session failing over off a host that went quiet or
 * unhealthy while work waited for it (convex roleFailover.ts). One set of
 * words for the owner's notification, the role page on the web and the phone,
 * so the three never say different things about the same move.
 */

export type RoleFailoverReason = "offline" | "below_floor" | "freezing" | "pane_refused";

export type RoleFailoverHost = { device_id: string; label: string; user_id: string };

/** What org_roles.failover holds. `to` is absent when no always-on host could take it. */
export type RoleFailover = {
  at: number;
  reason: RoleFailoverReason;
  owner_user_id: string;
  from: RoleFailoverHost;
  to?: RoleFailoverHost;
  cross_user?: boolean;
  /** Why the session may not leave `from`, when a hold on that machine keeps it there. */
  stays?: string;
  /** The role is set to stay on its machine (org_roles.stays_put), so nothing moved. */
  kept?: boolean;
  /** Kept with nothing queued: the page says so, and the owner is not told until work waits. */
  idle?: boolean;
  /** Kept: the machine Move now would take it to. Absent when none can run it. */
  next?: RoleFailoverHost;
  /** below_floor: why the machine can't update itself ("runs from source"). Absent when it can. */
  update_blocked?: string;
};

/** One move of a role's standing session, newest first on org_roles.moves.
 *  `reason` is why the old machine could not serve it; without one a person
 *  chose the move, and with both a person pressed Move now. */
export type RoleMove = {
  at: number;
  from: { device_id: string; label: string };
  to: { device_id: string; label: string };
  reason?: RoleFailoverReason;
  /** Said as it stands, for a move no person and no trouble with `from` caused: the session came back from a move that failed. */
  why?: string;
  by?: string;
};

/** The most moves a role keeps. */
export const ROLE_MOVES_KEPT = 5;

/** Why a move happened, in a phrase: "cloud-1 kept freezing", "moved by Dana". With no names to hand, "moved by hand". */
export function roleMoveWhy(m: RoleMove, nameOf: ((userId: string) => string) | null): string {
  if (m.why) return m.why;
  return [m.reason ? roleFailoverReasonOf(m.from.label, m.reason) : null, m.by ? `moved by ${nameOf ? nameOf(m.by) : "hand"}` : null].filter(Boolean).join(", ") || "moved by hand";
}

/** What the setting is called wherever it shows. */
export const ROLE_STAYS_LABEL = "Stays on its machine";

/** Quiet this long, with work waiting, a standing session's host is taken
 *  to be down and the session moves. */
export const ROLE_FAILOVER_QUIET_MS = 60 * 60 * 1000;

/** The threshold as a reader says it: "1 hour", "90 min". */
const QUIET_WORDS = ROLE_FAILOVER_QUIET_MS % 3_600_000 === 0
  ? `${ROLE_FAILOVER_QUIET_MS / 3_600_000} hour${ROLE_FAILOVER_QUIET_MS === 3_600_000 ? "" : "s"}`
  : `${ROLE_FAILOVER_QUIET_MS / 60_000} min`;

const REASON_WORDS: Record<RoleFailoverReason, string> = {
  offline: `went offline for over ${QUIET_WORDS}`,
  below_floor: "Codecast there is too old",
  freezing: "kept freezing",
  pane_refused: "stopped taking input",
};

/** Why it moved, as a short phrase about the old host: "went offline for over 1 hour". */
export function roleFailoverReasonWords(reason: RoleFailoverReason): string {
  return REASON_WORDS[reason];
}

/** The same with the machine named, for a sentence: "cloud-1 kept freezing", "Codecast on cloud-1 is too old". */
export function roleFailoverReasonOf(label: string, reason: RoleFailoverReason): string {
  return reason === "below_floor" ? `Codecast on ${label} is too old` : `${label} ${roleFailoverReasonWords(reason)}`;
}

/** What Update on the line would meet: `ok`; the last one `failed`; one is `updating`; the machine can't update itself
 *  (`blocked`); or it is another account's machine, whose person alone may update it (`not_yours`). */
export type HostUpdateState = "ok" | "failed" | "updating" | "blocked" | "not_yours";

/** Null when an update is not what the role waits on, or a hold keeps the machine as it is (`stays`). `row`: the viewer's own roster row for the machine. */
export function roleHostUpdateState(f: RoleFailover, viewerId: string | null, row: { held: boolean; failed: boolean } | undefined): HostUpdateState | null {
  if (f.to || f.stays || f.reason !== "below_floor") return null;
  if (f.update_blocked) return "blocked";
  if (f.from.user_id !== viewerId || !row) return "not_yours";
  return row.held ? "updating" : row.failed ? "failed" : "ok";
}

/** What the line says of the update, beside the button or instead of it. Null when the button says it all. */
export function roleHostUpdateWords(f: RoleFailover, state: HostUpdateState, nameOf: (userId: string) => string): string | null {
  if (state === "blocked") return `can't update itself: ${f.update_blocked}`;
  if (state === "not_yours") return `only ${nameOf(f.from.user_id)} can update it`;
  return state === "failed" ? "its update failed" : state === "updating" ? "updating" : null;
}

/** Who it now runs and bills under, for a move that changed the account, from
 *  the reader's side: "you" when the reader is the new runner. Null when the
 *  account did not change. */
export function roleFailoverBillsUnder(f: Pick<RoleFailover, "cross_user" | "to">, viewerId: string | null, nameOf: (userId: string) => string): string | null {
  if (!f.cross_user || !f.to) return null;
  return f.to.user_id === viewerId ? "you" : nameOf(f.to.user_id);
}

/** Why nothing moved, with no hold on the host itself. True with no always-on machine at all, and with ones
 *  this session may not run on (a template role pinned to its checkout's
 *  machine, a provider profile they lack). */
const ROLE_FAILOVER_NO_HOST = "no always-on machine can run it";

/** Why nothing moved: the hold that keeps the session where it is, else that no machine can take it. */
export const roleFailoverStays = (f: Pick<RoleFailover, "stays">): string => f.stays ?? ROLE_FAILOVER_NO_HOST;

/** Why nothing moved, for either kind of line with no `to`. */
export function roleFailoverHeldWords(f: Pick<RoleFailover, "kept" | "next" | "stays">): string {
  return f.kept ? `it is set to stay on its machine${f.next ? "" : `; ${roleFailoverStays(f)}`}` : roleFailoverStays(f);
}

/** The one word a line opens with: it moved, or how it is held up. */
export function roleFailoverTag(f: Pick<RoleFailover, "to" | "kept" | "idle">): string {
  return f.to ? "Moved" : f.idle ? "Can't work" : f.kept ? "Waiting" : "Stuck";
}

/** Who a Move now runs and bills it under, from the reader's side; null when the account stays the same. */
export function roleMoveNowBillsUnder(f: RoleFailover, viewerId: string | null, nameOf: (userId: string) => string): string | null {
  return f.next ? roleFailoverBillsUnder({ to: f.next, cross_user: f.next.user_id !== f.from.user_id }, viewerId, nameOf) : null;
}

/** The owner's one line. A move names from, to, why, and the account when it
 *  changed; no host names the old one and why nothing moved. */
export function roleFailoverLine(handle: string, f: RoleFailover, viewerId: string | null, nameOf: (userId: string) => string): string {
  const why = `${roleFailoverReasonOf(f.from.label, f.reason)}${f.reason === "below_floor" ? "," : ""} with work waiting`;
  const update = roleHostUpdateState(f, viewerId, { held: false, failed: false });
  const how = !update ? "" : update === "ok" ? " Update on its page brings it up to date." : ` It ${roleHostUpdateWords(f, update, nameOf)}.`.replace("It only", "Only");
  if (!f.to && f.kept) return `@${handle} is waiting: ${why}, and ${roleFailoverHeldWords(f)}.${how}${f.next ? ` Move now on its page takes it to ${f.next.label}.` : ""}`;
  if (!f.to) return `@${handle} is stuck: ${why}, and ${roleFailoverHeldWords(f)}.${how}`;
  const under = roleFailoverBillsUnder(f, viewerId, nameOf);
  return `@${handle} moved from ${f.from.label} to ${f.to.label}: ${why}.${under ? ` It now runs and bills under ${under}.` : ""}`;
}

/** A host quiet this long is still down: the sweep would move a session off
 *  it, so nothing moves one back onto it. */
export function roleHostQuiet(lastSeen: number, now: number): boolean {
  return now - lastSeen >= ROLE_FAILOVER_QUIET_MS;
}

/** A machine the viewer may start sessions on, as the move resolves it: one
 *  of their own (user_id is theirs), or a team machine they may use. */
export type MoveBackMachine = { device_id: string; user_id: string; last_seen: number };

/** Whether this viewer can move the role back to the host it left: `ok`; the
 *  host is theirs to use but still offline; or it is not a machine they may
 *  start sessions on, so only its own account can move it back. The server
 *  (roleFailover.moveBack) refuses the same two cases with moveBackRefusal. */
export type MoveBackState = "ok" | "offline" | "not_yours";

export function roleMoveBackState(f: RoleFailover, machines: readonly MoveBackMachine[], now: number): MoveBackState {
  const host = machines.find((m) => m.device_id === f.from.device_id && m.user_id === f.from.user_id);
  if (!host) return "not_yours";
  return roleHostQuiet(host.last_seen, now) ? "offline" : "ok";
}

/** The refusal for a move back this viewer cannot make, naming who can. */
export function moveBackRefusal(f: RoleFailover, state: Exclude<MoveBackState, "ok">, nameOf: (userId: string) => string): string {
  return state === "offline"
    ? `${f.from.label} is still offline`
    : `Only ${nameOf(f.from.user_id)} can move it back to ${f.from.label}`;
}
