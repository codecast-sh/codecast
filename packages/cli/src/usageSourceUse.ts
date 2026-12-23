// Which registered usage sources are read, and why one is not. The one place
// the daemon's poll, the rows, `cast usage source ls` and `source add` agree:
// a source that is not read is never asked, so its key never leaves the machine
// for it, and what lists it says so.
//
// A source is not read when:
// - the entry cannot be used (a URL the policy refuses, a bad mapping or key),
// - its agent client is unknown to this build, or its profile is not on this machine,
// - its profile has a usage key of its own (`cast usage key set`), which wins,
// - another source, first by name, already reads that profile.

import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import type { SourceMapping } from "./usageSources.js";

export const isKnownAgentClient = (id: string): boolean => Object.hasOwn(LOCAL_AGENT_CLIENTS, id);
export const knownAgentClients = (): string[] => Object.keys(LOCAL_AGENT_CLIENTS);

/** Why a source's mapping points at nothing on this machine, or null when it points at something. */
export function mappingProblem(s: { maps_to: SourceMapping }, profileIds: ReadonlySet<string>): string | null {
  const { kind, id } = s.maps_to;
  if (kind === "agent") return isKnownAgentClient(id) ? null : `unknown agent client "${id}" (known: ${knownAgentClients().join(", ")})`;
  return profileIds.has(id) ? null : `provider profile "${id}" is not on this machine`;
}

export interface SourceNotRead {
  reason: string;
  /** The entry or its mapping is unusable, as opposed to a source that is fine and set aside for another reader. */
  unusable: boolean;
}

/** For each source by name: null when it is read, or why it is not. `sources` is in the order the first-by-name rule needs. */
export function sourceUse(
  sources: { name: string; maps_to: SourceMapping; problem?: string }[],
  profileIds: ReadonlySet<string>,
  keyedProfiles: ReadonlySet<string>,
): Map<string, SourceNotRead | null> {
  const out = new Map<string, SourceNotRead | null>();
  const claimed = new Set<string>();
  for (const s of sources) {
    const broken = s.problem ?? mappingProblem(s, profileIds);
    if (broken) { out.set(s.name, { reason: broken, unusable: true }); continue; }
    const profile = s.maps_to.kind === "profile" ? s.maps_to.id : null;
    if (profile && keyedProfiles.has(profile)) {
      out.set(s.name, { reason: `profile "${profile}" is read through its own usage key, which wins: it is not used while that key is set`, unusable: false });
      continue;
    }
    if (profile && claimed.has(profile)) {
      out.set(s.name, { reason: `another source already reads profile "${profile}"`, unusable: false });
      continue;
    }
    if (profile) claimed.add(profile);
    out.set(s.name, null);
  }
  return out;
}
