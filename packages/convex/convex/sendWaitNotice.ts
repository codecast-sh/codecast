// A send kept for a busy, sleeping, offline or stuck target is delivered when the target can take it.
// A machine that works wakes a session within a minute, so one still waiting after this long waits on
// something its sender may have to go around: they are told once.
export const STUCK_SEND_WAIT_NOTIFY_MS = 10 * 60_000;

export type WaitReach = "busy" | "asleep" | "offline" | "stuck";

const WHY: Record<WaitReach, string> = {
  busy: "that session reads as busy",
  asleep: "that session is asleep and its machine has not woken it yet",
  offline: "that session reads as offline",
  stuck: "that session reads as stuck",
};

export function isWaitReach(reach: string): reach is WaitReach {
  return Object.keys(WHY).includes(reach);
}

function waitedPhrase(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`;
}

// The receipt for a send still waiting past STUCK_SEND_WAIT_NOTIFY_MS. `held`: why its machine holds it, when it said so.
export function sendWaitNoticeBody(targetLabel: string, reach: WaitReach, waitedMs: number, preview: string, held?: string): string {
  return `Your message to session ${targetLabel} has waited ${waitedPhrase(waitedMs)} and is not delivered yet: ${WHY[reach]}${held ? ` (its machine holds the message: ${held})` : ""}. The message is kept and goes in when it can. cast send ${targetLabel} --status shows where it stands.\n\n> ${preview}`;
}
