// Ask first (docs/architecture/vault.md "Second round"): a read of a secret
// that needs a person's approval for this session comes back with no values
// and the decision that person answers. Every read path (get, run, env, otp,
// cast dev, the browser's sign-in) says it the same way and stops with
// NEEDS_APPROVAL_EXIT, so a script can tell "wait for a person" from a failure.
import { saysWhy } from "@codecast/shared/contracts/keyAccessCard";
import type { SecretNeedsApproval } from "@codecast/shared/contracts/secrets";

/** `--why` on every verb that reads a secret. */
export const WHY_OPTION = ["--why <text>", "One plain sentence: what you will do with it and why. It is the title of the card a person approves"] as const;

/** The exit code of a read held for a person's approval. */
export const NEEDS_APPROVAL_EXIT = 3;

export function isNeedsApproval(res: unknown): res is SecretNeedsApproval {
  return !!res && typeof res === "object" && "needs_approval" in res;
}

const WHY = '--why "<what you will do with it, and why>"';

/**
 * The decision ids and the dormant line naming them. Names and ids only, never
 * a value. A read's --why becomes the decision's title, and a later read with a
 * new why rewrites the open decision in place, so a read without one, or with
 * one too short to judge ("test"), is told how to give it. `takesWhy` is false for a
 * command with no --why of its own (cast dev, the browser's sign-in): a run of
 * `true` with the same secrets carries the reason and prints nothing.
 */
export function approvalLines(res: SecretNeedsApproval, why?: string, takesWhy = true): string[] {
  const held = res.approvals?.length ? res.approvals : [res.needs_approval];
  const ids = [...new Set(held.map((a) => a.decision))].join(", ");
  const names = held.map((a) => a.secret).join(", ");
  return [
    `Ask first: ${names} ${held.length > 1 ? "wait" : "waits"} on a person's approval for this session (${ids}). Nothing was read.`,
    ...(saysWhy(why) ? [] : [
      `The person now sees that you gave no ${why?.trim() ? "clear " : ""}reason. Before you end your turn, ${takesWhy ? "run it again with" : "give one with"} ${takesWhy ? WHY : `cast vault run ${held.map((a) => a.secret).join(" ")} ${WHY} -- true`}: one sentence saying what you will do with it and why, for someone who has not read this session. It updates the open decision.`,
    ]),
    `End your turn dormant naming it, and run this again once the answer wakes you: cast state --status dormant "Waiting on ${ids} to use ${names}"`,
  ];
}

/** Print the approval lines on stderr and exit NEEDS_APPROVAL_EXIT. */
export function exitForApproval(res: SecretNeedsApproval, why?: string, takesWhy = true): never {
  for (const line of approvalLines(res, why, takesWhy)) console.error(line);
  process.exit(NEEDS_APPROVAL_EXIT);
}
