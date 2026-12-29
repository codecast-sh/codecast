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
import { hostReservations, loginsTo, readHosts, reservationOf, takesOptInLogins, type CloudHost } from "../browser/cloudHost.js";
import type { AgentAuthPushOutcome } from "./agentAuthOutcome.js";
import { withoutOptInLogins, type AgentAuthBundle } from "./agentAuth.js";
import { countCopy } from "./recordsCounts.js";
import { keysForRecords, loginsForRecords, type RecordsBundles } from "./recordsLogins.js";
import type { RemoteHost } from "./session-move.js";

/** The registry entries at this host's address: a Scaleway Mac's RemoteHost, or one built by hand, carries no reservation of its own. */
const registered = (host: RemoteHost): CloudHost[] => readHosts().filter((h) => host.address === h.address || host.address === h.tailnet?.ip);

/** The registry's id for this host, which outlives its address. */
export const registeredId = (host: RemoteHost): string | undefined => registered(host)[0]?.id;

const RENEWED_ONLY = "only the Claude and Codex logins it already has are renewed there";

type Reservation = Pick<RemoteHost, "reservedFor" | "reservationKnown">;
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

function decide(known: Reservation[], isRegistered: boolean): CopiesTo {
  const labels = known.map((k) => k.reservedFor).filter((l): l is string => !!l);
  const records = labels.find((l) => isRecordsReservation({ reserved_for: l }));
  if (records) return { ...machineCopies({ reserved_for: records }), why: `it is kept for its records (${records}): ${RENEWED_ONLY}` };
  if (isRegistered && !known.some((k) => k.reservationKnown)) {
    return { ...machineCopies({ reserved_for: "records" }), unread: true, why: `its reservation could not be read yet, so it counts as kept for its records: ${RENEWED_ONLY}` };
  }
  return machineCopies({ reserved_for: labels[0] });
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

/** `bundle` narrowed for a machine that only gets renewals (recordsLogins.ts); logins left out of it count as one copy refused. */
export function agentsFor(host: RemoteHost, bundle: AgentAuthBundle): RecordsBundles {
  const sent = loginsForRecords(bundle);
  if (sent.leftOut) countRefused(copiesTo(host));
  return sent;
}

/** The same for the provider key store. */
export function keysFor(host: RemoteHost, blob: string): string {
  const sent = keysForRecords(blob);
  if (sent.leftOut) countRefused(copiesTo(host));
  return sent.blob;
}

/** `host` with its reservation as the server has it now, or the last known one while the server is out of reach, and its opt-in logins decided again from the same read. */
export async function withReservation(host: RemoteHost, rows?: Parameters<typeof hostReservations>[0]): Promise<RemoteHost> {
  const entries = registered(host);
  if (!entries.length) return host;
  const hosts = (await hostReservations(rows, Date.now(), entries)).map((r) => r.host);
  const read = hosts.map(reservationOf);
  const logins = !hosts.every(takesOptInLogins) ? withoutOptInLogins(host.logins) : host.fromRegistry && hosts.length === 1 ? loginsTo(hosts[0]!) : host.logins;
  const labels = read.map((r) => r.reservedFor).filter(Boolean);
  return {
    ...host,
    ...(logins ? { logins } : {}),
    reservedFor: labels.find((l) => isRecordsReservation({ reserved_for: l })) ?? labels[0],
    reservationKnown: read.some((r) => r.reservationKnown),
  };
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
