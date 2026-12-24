// What wakes a shepherd, as `cast pr shepherd` says it and checks it.

export type WakeChoice = "work" | "everything";

const WORDS: Record<WakeChoice, string> = { work: "what needs work", everything: "everything" };

/** The choice as a person reads it. A server that sends none is an older one: it wakes on what needs work. */
export const wakesText = (wakes: string | null | undefined): string => WORDS[wakes === "everything" ? "everything" : "work"];

/**
 * Did the server take the choice that was asked for? An older server drops an
 * option it does not know and still answers ok, so the answer is read, not
 * assumed. Null when it did, else what to tell the person.
 */
export function wakesNotTaken(requested: WakeChoice | undefined, shepherd: { wakes?: string | null } | undefined): string | null {
  if (!requested || shepherd?.wakes === requested) return null;
  return shepherd?.wakes == null
    ? `the server does not know --wake yet, so it still wakes on ${wakesText(undefined)}. Update the server and run this again`
    : `the server answered ${wakesText(shepherd.wakes)}, not ${wakesText(requested)}`;
}
