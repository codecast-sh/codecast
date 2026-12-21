// Asking again for a secret that has a value (docs/architecture/vault.md
// "Renewals"): the stored value stopped working for an agent. The ask rides
// on the secret itself rather than a second name, so the person replaces the
// value in place and every agent keeps one name for it. A leaf: secrets.ts
// writes it, its rotate or fill answers it, a decline drops it.
import type { Doc, Id } from "../_generated/dataModel";

/** Sessions one renewal wakes at most; a later asker past it is still told by the person. */
export const MAX_RENEWAL_ASKERS = 20;

/** The renewal after one more ask: the newest why and asker, and every session waiting on it. */
export function renewalOf(row: Doc<"secrets">, userId: Id<"users">, conversation: Id<"conversations"> | undefined, why: string, now: number): NonNullable<Doc<"secrets">["renewal"]> {
  const from = [...(row.renewal?.from ?? [])];
  if (conversation && !from.some((c) => String(c) === String(conversation)) && from.length < MAX_RENEWAL_ASKERS) from.push(conversation);
  return { why, by: userId, at: row.renewal?.at ?? now, from };
}
