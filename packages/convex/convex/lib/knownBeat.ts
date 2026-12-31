import { v } from "convex/values";
import { daemonHeartbeatArgs } from "./deviceBeat";
import { knownFields } from "./knownFields";
import type { DaemonBeat } from "./recordHeartbeat";

// Loaded only for a refused beat (lib/recordHeartbeat.ts), never statically
// from users.ts or http.ts.

const beatValidator = v.object(daemonHeartbeatArgs);

/** A beat without the fields this server does not know, and the path of each one left out. */
export function knownBeat(beat: DaemonBeat): { beat: DaemonBeat; dropped: string[] } {
  const dropped = new Set<string>();
  const known = knownFields(beatValidator, beat, dropped) as DaemonBeat;
  return { beat: known, dropped: [...dropped] };
}
