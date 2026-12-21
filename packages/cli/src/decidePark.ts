// How `cast decide ls`/`show` print a park on an open decision, so an agent reading it knows not to ask again.
/** A person's park of an open decision (convex decisionParks): set aside until a time or until a thing finishes, and why. */
export type DecisionPark = { by: string; until?: number; on?: { kind: string; ref: string; title?: string }; note?: string };

/** "parked by Ada until ct-12 finishes (Pricing experiment): waiting for the pricing experiment" */
export function describePark(p: DecisionPark): string {
  const until = p.on ? `until ${p.on.ref} finishes${p.on.title ? ` (${p.on.title})` : ""}` : p.until ? `until ${new Date(p.until).toLocaleString()}` : "";
  return `parked by ${p.by}${until ? ` ${until}` : ""}${p.note ? `: ${p.note}` : ""}`;
}
