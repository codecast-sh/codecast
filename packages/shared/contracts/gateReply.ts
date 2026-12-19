// How a run reads a person's reply at a human gate (cli workflow/runner.ts
// executeRemoteHumanGate). A reply chooses an option when it is that option's
// key, or opens with the key and a separator ("S", "S: ship it", "[S] go");
// anything else names no option. The server writes replies so that a person's
// own words, with no option picked, never open that way (convex
// lib/gateChoices.ts gateResponseOf), so both ends share this one reading.
/** Whether words with no option picked name a key outright: one bare token, "K: note" or "[K] note" (a dispatcher's
 *  routed note, a person's deliberate pick). "K words" does not count: "A few concerns" is a sentence, not Approve. */
export function namesGateKey(words: string): boolean {
  return /^(\S+|\[[^\]\s]+\].*|[^\s:]+:.*)$/s.test(words.trim());
}

export function matchGateChoice<C extends { key: string }>(reply: string, choices: readonly C[]): C | undefined {
  const r = reply.trim().toUpperCase();
  return choices.find((ch) => {
    const k = ch.key.toUpperCase();
    return r === k || r.startsWith(k + ":") || r.startsWith(k + " ") || r.startsWith(`[${k}]`);
  });
}
