// Flags that attach something to option n of a decision: one grammar, n=value.

// `--option-body 2=body.md` and `--option-page 2=mockup.html`: n=file.
export function parseOptionFileArg(raw: string, flag: string, example: string): { index: number; file: string } {
  const m = raw.match(/^(\d+)\s*[=:]\s*(.+)$/);
  if (!m) throw new Error(`${flag} expects n=file (e.g. ${example}), got "${raw}"`);
  return { index: parseInt(m[1], 10) - 1, file: m[2].trim() };
}
export const parseOptionBodyArg = (raw: string) => parseOptionFileArg(raw, "--option-body", "2=why-b.md");
export const parseOptionPageArg = (raw: string) => parseOptionFileArg(raw, "--option-page", "2=mockup-b.html");

/**
 * `--option-route 1=ship`: the gate edge option n takes when a run's gate adopts the card, by verdict (ship, revise,
 * drop) or by the gate's own key (A, N). The gate routes an answer by it before it reads the option's words.
 */
export function applyOptionRoutes(optionList: Array<{ route?: string }> | undefined, raws: string[]): void {
  for (const raw of raws) {
    const m = raw.match(/^(\d+)\s*[=:]\s*(ship|revise|drop|[A-Za-z0-9]{1,3})$/i);
    if (!m) throw new Error(`--option-route expects n=ship|revise|drop or n=<gate key> (e.g. 1=ship), got "${raw}"`);
    const index = parseInt(m[1], 10) - 1;
    if (!optionList) throw new Error(`--option-route ${raw}: give the options it routes with -o (or --spec); an edit keeps the routes of options given again in the same words.`);
    if (index < 0 || index >= optionList.length) throw new Error(`--option-route ${raw}: no option ${index + 1}.`);
    optionList[index].route = m[2].length > 3 ? m[2].toLowerCase() : m[2];
  }
}
