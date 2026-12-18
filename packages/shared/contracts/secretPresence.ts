// Passkey presence (convex/passkeys.ts): what a grant unlocks, how long it lasts, and how a gate refuses.

/**
 * What a passkey presence grant unlocks (convex/passkeys.ts): one action on
 * one target, once. The target is the secret id for reveal, ask_first_off and touch_id_off,
 * the decision id for approve, the passkey id for remove_passkey, and the
 * user's own id for add_passkey, and for access (a widening of a Touch ID
 * secret, an admin's override, a group edit that reaches restricted secrets)
 * the secret id or the group id.
 */
export const PRESENCE_ACTIONS = ["reveal", "approve", "ask_first_off", "touch_id_off", "add_passkey", "remove_passkey", "access"] as const;
export type PresenceAction = (typeof PRESENCE_ACTIONS)[number];

/** How long a presence challenge waits for its assertion, and then how long the grant it earns stays usable. */
export const PRESENCE_TTL_MS = 2 * 60 * 1000;

/**
 * A grant is spent by the one who began it. presenceBegin answers a `grant`
 * string beside the challenge id, and the gated call takes it (`grant` on
 * reveal, setAskFirst, resolve, passkeys.remove and registrationBegin;
 * `presence` on a decision answer). It is in no query, no challenge and no
 * /confirm URL, so another caller holding the same sign-in cannot spend a
 * grant the person just earned.
 */
export type PresenceGrant = string;

/** The code every presence gate refuses with, first in its message, so a client knows to run the passkey ceremony and retry. */
export const PRESENCE_REQUIRED = "presence_required";

/** What each action does, as a clause after "to": the refusal and the confirm page both say it. */
export const PRESENCE_PHRASE: Record<PresenceAction, string> = {
  reveal: "reveal a Touch ID secret",
  approve: "approve this decision",
  ask_first_off: "turn Ask first off",
  touch_id_off: "turn Touch ID off",
  add_passkey: "add another passkey",
  remove_passkey: "remove a passkey",
  access: "change who can use this",
};

export function presenceRequiredMessage(action: PresenceAction): string {
  return `${PRESENCE_REQUIRED}: confirm with Touch ID or your security key to ${PRESENCE_PHRASE[action]}`;
}

/** Whether an error (thrown, or a returned `{ error }`) is a presence gate's refusal. */
export function isPresenceRequired(err: unknown): boolean {
  const text = typeof err === "string" ? err : err instanceof Error ? err.message : typeof (err as any)?.error === "string" ? (err as any).error : "";
  return text.includes(`${PRESENCE_REQUIRED}:`);
}

/** What a client's gated press answers when the person did not confirm with Touch ID, so nothing was sent. */
export const NOT_CONFIRMED = Symbol("not confirmed");
