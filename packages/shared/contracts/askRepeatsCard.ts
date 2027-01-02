// Whether what a blocked session asks is what its decision card already asks,
// so a person's phone says it once (convex lib/blockedAsk).

const ASK_FILLER = new Set("a an the this that it its them their your you we i me my our to of for in on at by from with as so and or not only just please may can could should shall would will do does is are be been if whether than instead yes no approve ok okay say pick recommend".split(" "));
/** Words in brackets, and "the release waits on it": said about the ask, never a request of their own. */
const ASK_ASIDES = /\([^)]*\)|[^,?.!;:\n]*\bwaits? on (it|this)\b/gi;

function askWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !ASK_FILLER.has(w)).map((w) => w.replace(/(?<=\p{L}{3})(ing|ed|es|s|e)$/u, ""));
}

/**
 * Whether a blocked session's ask only repeats what its card's text already
 * asks. Agents pin the card's question nearly word for word and add their own
 * pick or what waits on it. Every other sentence has to be in the card, give or
 * take one word, so a second request beside the question is never lost: when
 * unsure this says no, and the person hears twice.
 */
export function askRepeatsCard(ask: string, card: { question: string; options: Array<{ label: string }> }): boolean {
  const known = new Set(askWords([card.question, ...card.options.map((o) => o.label)].join(" ")));
  let repeats = false;
  for (const clause of ask.replace(ASK_ASIDES, " ").split(/[?.!;:](?:\s|$)|[·\n]/)) {
    const words = askWords(clause);
    const unknown = words.filter((w) => !known.has(w)).length;
    if (unknown <= 1 && words.length - unknown >= 2) repeats = true;
    else if (unknown) return false;
  }
  return repeats;
}
