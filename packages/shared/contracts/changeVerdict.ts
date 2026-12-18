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
 * "[R] Revise", "Drop the change"). The tag wins, since it is the presenter saying which edge the option takes.
 */
export function verdictOfOption(label: string | undefined): ChangeVerdict | null {
  const word = optionWords(label);
  return taggedVerdict(label) ?? CHANGE_VERDICTS.find((v) => word === v || word.startsWith(`${v} `) || word.startsWith(`${v}:`)) ?? null;
}
