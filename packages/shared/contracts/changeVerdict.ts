// The three verdicts a change card's decision ends in, and how a gate option names one.
export type ChangeVerdict = "ship" | "revise" | "drop";

export const CHANGE_VERDICTS: readonly ChangeVerdict[] = ["ship", "revise", "drop"];

const optionWords = (label: string | undefined) => (label ?? "").replace(/^\[[^\]]*\]\s*/, "").trim().toLowerCase();

/** The verdict an option is tagged with at its end ("Agents may answer them, as built (Ship)", a presenter's own words, sd-7221), or null. */
export function taggedVerdict(label: string | undefined): ChangeVerdict | null {
  return (/[(\[]\s*(ship|revise|drop)\s*[)\]][.!\s]*$/.exec(optionWords(label))?.[1] as ChangeVerdict | undefined) ?? null;
}

/**
 * The verdict a gate option names, or null: the one it is tagged with at its end, else the one it leads with ("Revise",
 * "[R] Revise", "Drop the change"). The tag wins, since it is the presenter saying which edge the option takes. A card
 * asks Ship, No or Revise, so an option leading with "No" ("No, keep the last-note line") is a drop.
 */
export function verdictOfOption(label: string | undefined): ChangeVerdict | null {
  const word = optionWords(label);
  const leads = (w: string) => word.startsWith(w) && (word.length === w.length || /^[ :,.;]/.test(word.slice(w.length)));
  return taggedVerdict(label) ?? CHANGE_VERDICTS.find((v) => leads(v)) ?? (leads("no") ? "drop" : null);
}
