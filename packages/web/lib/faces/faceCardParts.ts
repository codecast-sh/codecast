import type { FaceCard, FaceEntry, FaceRowInput } from "./faceRow";
import { idOf } from "./faceRowSigs";

/** The people a burst's Call rings: the teammates it links, never an agent or
 *  a guest (neither can be rung). Nobody to ring offers no Call. */
export function callTargets(others: FaceEntry[]): { callTo?: string[] } {
  const ids = others.filter((e) => !e.bot && !e.guest && !e.me).map((e) => e.id);
  return ids.length ? { callTo: ids } : {};
}

export function ringOutCard(r: FaceRowInput["rings"]["outgoing"][number], hangUp: boolean): Extract<FaceCard, { kind: "ring-out" }> {
  return {
    kind: "ring-out",
    roomKey: r.room_key,
    to: idOf(r.to_user),
    name: r.to_name ?? "Teammate",
    cancel: true,
    status: r.status ?? "ringing",
    hangUp,
  };
}
