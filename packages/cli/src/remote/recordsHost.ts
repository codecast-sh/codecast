/**
 * What this laptop's copies may do on the machine a RemoteHost names
 * (contracts/machineCopies), and the push that only renews.
 *
 * The copy functions ask `copiesTo` themselves (session-move.ts, mirror/push.ts),
 * so a new caller cannot go round it. Whoever is about to push refreshes the
 * reservation first (`withReservation`, or reachableCredentialHosts for the
 * daemon's loops); one that does not is answered from the registry.
 */

import { machineCopies, isRecordsReservation, type MachineCopies } from "@codecast/shared/contracts";
import { copiesFor, hostForDevice, hostReservations, readHosts, reservationOf, reservationsThatCount, takesOptInLogins, type CloudHost } from "../browser/cloudHost.js";
import type { AgentAuthPushOutcome } from "./agentAuthOutcome.js";
import { hostLoginTravels, OPT_IN_LOGINS, OPT_IN_PATHS, withoutOptInLogins, type AgentAuthBundle } from "./agentAuth.js";
import { countCopy } from "./recordsCounts.js";
import { claudeForRecords, keysForRecords, loginsForRecords } from "./recordsLogins.js";
import type { RemoteHost } from "./session-move.js";

/** The registry entries at this host's address: a Scaleway Mac's RemoteHost, or one built by hand, carries no reservation of its own. */
const registered = (host: RemoteHost): CloudHost[] => readHosts().filter((h) => host.address === h.address || host.address === h.tailnet?.ip);

/** The registry's id for this host, which outlives its address. */
export const registeredId = (host: RemoteHost): string | undefined => registered(host)[0]?.id;

const RENEWED_ONLY = "only the Claude and Codex logins it already has are renewed there";

type Reservation = Pick<RemoteHost, "reservedFor" | "alsoForCi" | "reservationKnown">;
const labelsThatCount = (known: Reservation[]) => reservationsThatCount(known.flatMap((k) => [k.reservedFor, k.alsoForCi]));
/** `unread`: nothing says it is kept for its records, its reservation just could not be read. */
export type CopiesTo = MachineCopies & { why?: string; unread?: true };

/**
 * What this laptop may copy to `host`, and `why` when that is less than usual. The last known reservation counts,
 * however old. A registered machine whose reservation the server has never told this laptop is treated as one kept for
 * its records until the server answers; one that is not registered here has no reservation to read and gets everything.
 * A host toRemoteHost made stays a registered one, whatever the registry says by now (fromRegistry).
 * Two entries at one address count as kept for its records when either is: an address in the registry can be stale.
 */
export function copiesTo(host: RemoteHost): CopiesTo {
  const entries = registered(host).map(reservationOf);
  return decide([host, ...entries], !!host.fromRegistry || entries.length > 0);
}

/** copiesTo for a registry entry, asleep or not. */
export const copiesToEntry = (h: CloudHost): CopiesTo => decide([reservationOf(h)], true);

/** Pass as `rows` to be answered from the registry alone, without asking the server. */
export const LAST_KNOWN = async (): Promise<never> => { throw new Error("not asked"); };

/**
 * Why this laptop changes nothing on a registered host, in one line, or undefined when it may: asked before the host is
 * woken or dialed. Any entry that may be the same machine counts, by id, device or address.
 */
export async function writesRefused(h: CloudHost, rows?: Parameters<typeof hostReservations>[0]): Promise<string | undefined> {
  const same = readHosts().filter((e) => e.id === h.id || (!!h.deviceId && e.deviceId === h.deviceId) || (!!h.address && (e.address === h.address || e.tailnet?.ip === h.address)));
  const read = (await hostReservations(rows, Date.now(), same.length ? same : [h])).map((r) => copiesToEntry(r.host));
  const kept = read.find((c) => !c.home);
  return kept && `${h.id} is left as it is: ${kept.why}`;
}

/** writesRefused for the host whose daemon is this device; one that is not registered here has no answer, and no way in either. */
export async function deviceWritesRefused(deviceId: string, rows?: Parameters<typeof hostReservations>[0]): Promise<string | undefined> {
  const h = hostForDevice(deviceId);
  return h && writesRefused(h, rows);
}

function decide(known: Reservation[], isRegistered: boolean): CopiesTo {
  const labels = labelsThatCount(known), label = labels.reservedFor;
  if (labels.alsoForCi) return { ...copiesFor(labels), why: `it is kept for its records (${label}) and for CI (${labels.alsoForCi}): nothing is sent there` };
  if (isRecordsReservation({ reserved_for: label })) return { ...copiesFor(labels), why: `it is kept for its records (${label}): ${RENEWED_ONLY}` };
  if (isRegistered && !known.some((k) => k.reservationKnown)) {
    return { ...machineCopies({ reserved_for: "records" }), unread: true, why: `its reservation could not be read yet, so it counts as kept for its records: ${RENEWED_ONLY}` };
  }
  return copiesFor(labels);
}

/** Counts one copy refused for `to` (recordsCounts.ts). For whoever refuses it: copiesTo is asked several times per copy. */
export const countRefused = (to: CopiesTo): void => countCopy(to.unread ? "unread" : "refused");

/** Why `host` gets no copy of the home, counted as one refused; undefined when it gets one. */
export function homeRefused(host: RemoteHost): string | undefined {
  const to = copiesTo(host);
  if (to.home) return undefined;
  countRefused(to);
  return to.why;
}

/** The answer of a copy that is left out on a machine that only gets renewals, counted as refused. */
export function leftOut(host: RemoteHost, said: string): { pushed: true; said: string } {
  countRefused(copiesTo(host));
  return { pushed: true, said };
}

/** A machine that takes no sign-ins at all is counted once, where the push is refused (leftOut). */
const countNarrowed = (host: RemoteHost): void => { const to = copiesTo(host); if (to.signIns === "renewals") countRefused(to); };

/** `bundle` narrowed for a machine that only gets renewals (recordsLogins.ts); logins left out of it count as one copy refused. */
export function agentsFor(host: RemoteHost, bundle: AgentAuthBundle): AgentAuthBundle {
  const sent = loginsForRecords(bundle);
  if (sent.leftOut) countNarrowed(host);
  return sent.bundle;
}

/** The same for the Claude login. */
export function claudeFor(host: RemoteHost, cred: string): string {
  const sent = claudeForRecords(cred);
  if (sent.leftOut) countNarrowed(host);
  return sent.cred;
}

/** The same for the provider key store. */
export function keysFor(host: RemoteHost, blob: string): string {
  const sent = keysForRecords(blob);
  if (sent.leftOut) countNarrowed(host);
  return sent.blob;
}

/** `host` with its reservation as the server has it now, or the last known one while the server is out of reach, and its opt-in logins decided again from the same read, which must have been answered. */
export async function withReservation(host: RemoteHost, rows?: Parameters<typeof hostReservations>[0]): Promise<RemoteHost> {
  const entries = registered(host);
  // Nobody answers for a host the registry no longer has at this address.
  if (!entries.length) return host.logins ? { ...host, logins: withoutOptInLogins(host.logins) } : host;
  const hosts = (await hostReservations(rows, Date.now(), entries)).map((r) => r.host);
  const read = hosts.map(reservationOf);
  const { logins: inHand, ...rest } = host;
  // The registry again, after the wait for the server: a login turned off, or a host moved or removed, meanwhile counts.
  // The same entries must still be at this address, each the same device the answer was read for, with the opt-in logins on, and take them.
  const current = registered(host);
  const setting = host.fromRegistry && current.length === 1 ? current[0]!.logins : inHand;
  const optIn = [...OPT_IN_LOGINS].filter((n) => hostLoginTravels(setting, n));
  const takes = (h: CloudHost): boolean => {
    const entry = current.find((c) => c.id === h.id);
    return !!entry && entry.deviceId === h.deviceId && takesOptInLogins({ ...h, shared: entry.shared }) && optIn.every((n) => hostLoginTravels(entry.logins, n));
  };
  const logins = current.length === hosts.length && hosts.every(takes) ? setting : withoutOptInLogins(setting);
  return {
    ...rest,
    ...(logins ? { logins } : {}),
    ...labelsThatCount(read),
    reservationKnown: read.some((r) => r.reservationKnown),
  };
}

/**
 * `bundle` as it may go to `host` this moment, asked right before every copy: a round of pushes, or the setup before one,
 * can take minutes. Unless the server confirms the host now, its opt-in logins are left out whole: neither written there
 * nor, for one this laptop no longer has, removed.
 */
export async function bundleToSend(host: RemoteHost, bundle: AgentAuthBundle, rows?: Parameters<typeof hostReservations>[0]): Promise<AgentAuthBundle> {
  if (![...bundle.files.map((f) => f.path), ...bundle.absent].some((p) => OPT_IN_PATHS.has(p))) return bundle;
  const { logins } = await withReservation(host, rows);
  if ([...OPT_IN_LOGINS].some((n) => hostLoginTravels(logins, n))) return bundle;
  return { ...bundle, files: bundle.files.filter((f) => !OPT_IN_PATHS.has(f.path)), absent: bundle.absent.filter((p) => !OPT_IN_PATHS.has(p)) };
}

export type RenewalKind = "claude" | "keys" | "agents";
const WHAT: Record<RenewalKind, string> = { claude: "the Claude login", keys: "the provider keys", agents: "the agent logins" };

/**
 * The receiver's outcome of a renewal, with `said`: what happened there, for the log. One that changed something there is
 * counted; a sign-in found in step is not, nor is one on a machine whose reservation could not be read.
 */
export function renewalOutcome(host: RemoteHost, kind: RenewalKind, r: AgentAuthPushOutcome): AgentAuthPushOutcome {
  if (!r.pushed) return r;
  if ((r.files || r.env?.length) && !copiesTo(host).unread) countCopy("renewed");
  const count = r.files ? `${r.files} file${r.files === 1 ? "" : "s"}` : "";
  const parts = [
    r.files ? `renewed ${WHAT[kind]} (${[count, r.env?.length ? r.env.join(", ") : ""].filter(Boolean).join(": ")})` : "",
    r.kept.some((k) => k.endsWith(" not-there")) ? `${WHAT[kind]} not there, so not added` : "",
    kind !== "agents" && r.errors?.length ? `${WHAT[kind]} left as it is there (${r.errors.join("; ")})` : "",
  ].filter(Boolean);
  return { ...r, said: parts.join("; ") || `${WHAT[kind]} in step` };
}

/** What a push of no keys at all does on such a machine: nothing, and it is not dialed. */
export const KEYS_STAY = "no provider keys here, and the ones there stay";
export const KEYS_HELD = "provider keys kept: the host keeps its records (its never-touch list, cast ws hold), so a push deletes nothing there";

/** Whether a key store's text holds a key. None at all (null) and an emptied one clear the store on the hosts. */
export function hasKeys(blob: string | null): blob is string {
  if (blob === null) return false;
  try { return Object.keys(JSON.parse(blob)).length > 0; } catch { return true; }
}
