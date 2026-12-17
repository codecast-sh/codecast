import {
  CALL_REACTION_BADGE_MS,
  CALL_REACTION_FLOAT_MS,
  callReactionLane,
  callReactionScatter,
} from "@codecast/shared/contracts/callReactions";

// Where a reaction flies on the phone, in numbers, so the tile that draws it
// (components/calls/CallReactions) holds no arithmetic and this holds no
// React Native. The web does the same in CSS over container units
// (packages/web/components/calls/reactions.css); the proportions match.

export type TileBox = { width: number; height: number };

const clamp = (lo: number, v: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type ReactionFlight = {
  /** Emoji size, in points. */
  size: number;
  /** Where its left edge starts, and how far up from the tile's foot. */
  left: number;
  bottom: number;
  /** How far it climbs, the drift it settles into, and its lean, in degrees. */
  rise: number;
  sway: number;
  tilt: number;
  /** How far along it already is (a tile remounted mid flight picks it up
   *  there), and what is left of it. */
  progress: number;
  msLeft: number;
};

/**
 * One reaction's flight over a tile of this size, or null once it has flown:
 * a tile that mounts late draws only the badge.
 */
export function reactionFlight(r: { id: string; at: number }, box: TileBox, now: number): ReactionFlight | null {
  const progress = clamp(0, (now - r.at) / CALL_REACTION_FLOAT_MS, 1);
  if (progress >= 1 || box.width <= 0 || box.height <= 0) return null;
  const size = clamp(16, Math.min(box.width, box.height) * 0.17, 52);
  // Up a side of the tile, clear of the face in the middle and of the edge.
  const x = box.width * (0.5 + callReactionLane(r.id) * 0.34);
  return {
    size,
    left: clamp(0, x - size / 2, Math.max(0, box.width - size)),
    bottom: box.height * 0.14,
    rise: clamp(24, box.height * 0.58, 260),
    sway: (callReactionScatter(r.id, 2) * 2 - 1) * Math.min(22, box.width * 0.12),
    tilt: Math.round((callReactionScatter(r.id, 3) * 2 - 1) * 16),
    progress,
    msLeft: Math.round((1 - progress) * CALL_REACTION_FLOAT_MS),
  };
}

/** How far through its stay a badge is: it pops at 0 and has faded by 1. */
export function badgeLife(at: number, now: number): { progress: number; msLeft: number } {
  const progress = clamp(0, (now - at) / CALL_REACTION_BADGE_MS, 1);
  return { progress, msLeft: Math.round((1 - progress) * CALL_REACTION_BADGE_MS) };
}

/**
 * Whether a reaction is said aloud, given the last one that was: never one
 * older than the last (the newest leaving the list makes an older one
 * "last"), and a run of one person's same emoji once, not once a clap. My
 * own never gets here: callReactionToSay picks what is asked about.
 */
export function shouldAnnounceReaction(
  r: { identity: string; emoji: string; at: number },
  said: { identity: string; emoji: string; at: number } | null,
  since: number,
): boolean {
  if (r.at <= since || r.at <= (said?.at ?? 0)) return false;
  return !(said && said.identity === r.identity && said.emoji === r.emoji && r.at - said.at < CALL_REACTION_BADGE_MS);
}

/** Seven controls across the narrowest phone: the circle gives way before
 *  the row overflows. */
export const CALL_CONTROL_SLOTS = 7;
export function callControlSize(screenWidth: number): number {
  return Math.min(54, Math.floor((screenWidth - 24) / CALL_CONTROL_SLOTS) - 8);
}
