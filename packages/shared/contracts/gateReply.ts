// How a run reads a person's reply at a human gate (cli workflow/runner.ts
// executeRemoteHumanGate). A reply chooses an option when it is that option's
// key, or opens with the key and a separator ("S", "S: ship it", "[S] go");
// anything else names no option. The server writes replies so that a person's
// own words, with no option picked, never open that way (convex
// lib/gateChoices.ts gateResponseOf), so both ends share this one reading.
/** Whether words with no option picked name a key outright: one bare token, "K: note" or "[K] note" (a dispatcher's
 *  routed note, a person's deliberate pick). "K words" does not count: "A few concerns" is a sentence, not Approve. */
export function namesGateKey(words: string): boolean {
  return /^(\S+|\[[^\]\s]+\][\s\S]*|[^\s:]+:[\s\S]*)$/.test(words.trim());
}

/** What the server puts before a person's own words that name no key, so no key matcher reads them as an option
 *  (convex lib/gateChoices.ts gateResponseOf). It is wire encoding: the runner takes it off (ownWordsOf) before the
 *  words reach a station or a card. */
export const OWN_WORDS_LEAD = "(in their own words) ";

/** A reply with the lead taken off: the words as the person wrote them. */
export function ownWordsOf(reply: string): string {
  const r = reply.trim();
  return r.startsWith(OWN_WORDS_LEAD) ? r.slice(OWN_WORDS_LEAD.length).trim() : r;
}

export function matchGateChoice<C extends { key: string }>(reply: string, choices: readonly C[]): C | undefined {
  const r = reply.trim().toUpperCase();
  return choices.find((ch) => {
    const k = ch.key.toUpperCase();
    return r === k || r.startsWith(k + ":") || r.startsWith(k + " ") || r.startsWith(`[${k}]`);
  });
}
