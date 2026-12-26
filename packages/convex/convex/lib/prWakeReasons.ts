// Which wake reasons exist, and which of them are still true. A leaf: the trigger writes
// (lib/agentTaskRows) import it, so it takes nothing from the prompt builder.

import type { Doc } from "../_generated/dataModel";

type PR = Doc<"pull_requests">;

// The pull request is over. Nothing else is worth leading with, and if both
// somehow arrive the later one is the truth.
export const TERMINAL_REASONS = new Set(["merged", "closed"]);
export const QUIET_REASONS = new Set(["bound", "opened", "behind", "ready", "synchronize", "review_requested"]);
// What only the "everything" choice adds (shepherd_wakes). Nothing here needs work: it is news, and it is limited per hour (lib/prWakePlan).
export const NOISE_REASONS = new Set(["checks_green", "approved", "bot_activity", "words_edited"]);

export const isNoiseReason = (reason: string): boolean => NOISE_REASONS.has(reason);

export function isCurrentWakeReason(pr: PR, reason: string): boolean {
  if (QUIET_REASONS.has(reason) || TERMINAL_REASONS.has(reason)) return false;
  if (NOISE_REASONS.has(reason)) return pr.shepherd_wakes === "everything" && (reason !== "checks_green" || pr.checks_state === "success");
  if (reason === "check_failed") return pr.checks_state === "failure";
  if (reason === "conflict") return pr.mergeable === false || pr.mergeable_state === "dirty";
  if (reason === "changes_requested") return pr.review_decision === "changes_requested";
  return true;
}
