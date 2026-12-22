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

// An edge out of a gate is an option (the-line.md L4): "[A] Approve :: what happens if chosen". The key is the
// bracketed letter (else the first character), the label is what precedes "::" with its key kept, the description
// follows "::". The runner reports a gate's choices this way, and the server reads them back from a run's pinned graph.
export function parseGateEdgeLabel(label: string): { key: string; label: string; description?: string } {
  const sep = label.indexOf("::");
  const head = (sep >= 0 ? label.slice(0, sep) : label).trim();
  const description = sep >= 0 ? label.slice(sep + 2).trim() : "";
  return { key: gateEdgeKey(head), label: head, ...(description ? { description } : {}) };
}

/** A gate edge's key: the bracketed letter ("[S] Ship" is S), else the label's first character. */
export function gateEdgeKey(label: string): string {
  return /^\[(.)\]/.exec(label)?.[1] ?? label[0];
}

/** A gate's choices from its graph: one per labelled edge out of the gate node, in the graph's order. */
export function gateEdgeChoices(edges: ReadonlyArray<{ from: string; to: string; label?: string }>, nodeId: string): Array<{ key: string; label: string; description?: string; target: string }> {
  return edges.filter((e) => e.from === nodeId && e.label).map((e) => ({ ...parseGateEdgeLabel(e.label!), target: e.to }));
}
