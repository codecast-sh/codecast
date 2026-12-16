import type { ParticipantTile } from "./callMedia";

/** The share the float tells you about: someone else's screen share you have
 *  not dismissed. A tile's key carries its track id, so a new share after a
 *  dismissed one is news again. Your own share never is. */
export function shareToJoin(tiles: ParticipantTile[], dismissed: ReadonlySet<string>): ParticipantTile | null {
  return tiles.find((t) => t.kind === "screen" && !t.isLocal && !dismissed.has(t.key)) ?? null;
}

/** Shares jumped to, dismissed or watched on the stage. The float unmounts its
 *  card while the stage is open, so this lives for the window's life. */
export const seenShares = new Set<string>();

/** Every share on the stage while it is open: watched there, so not news on
 *  the float after. */
export function markSharesSeen(tiles: ParticipantTile[]): void {
  for (const t of tiles) if (t.kind === "screen") seenShares.add(t.key);
}
