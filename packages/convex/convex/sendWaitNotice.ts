// A send kept for a busy, offline or stuck target is delivered when the target can take it, so
// its sender hears about it only after a long wait, and once.
export const STUCK_SEND_WAIT_NOTIFY_MS = 60 * 60_000;

export type WaitReach = "busy" | "offline" | "stuck";

export function isWaitReach(reach: string): reach is WaitReach {
  return reach === "busy" || reach === "offline" || reach === "stuck";
}

function waitedPhrase(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`;
}

// The receipt for a send still waiting past STUCK_SEND_WAIT_NOTIFY_MS.
export function sendWaitNoticeBody(targetLabel: string, reach: WaitReach, waitedMs: number, preview: string): string {
  return `Your message to session ${targetLabel} has waited ${waitedPhrase(waitedMs)} and is not delivered yet: that session reads as ${reach}. The message stays queued and goes in when it can. cast send ${targetLabel} --status shows where it stands.\n\n> ${preview}`;
}
