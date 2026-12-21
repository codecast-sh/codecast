// Pure checks on summary prose, a leaf so callers need not load idleSummary.ts.

// Refusal prose in a TITLE or SUBTITLE (fields idleSummary never writes but
// the same model-refusal class polluted before the write guards existed):
// first-person opener. Legit subtitles are "- " bullets and legit titles are
// noun phrases, so /^I /-shaped text is unambiguous refusal residue.
export function isRefusalProse(text: string): boolean {
  return /^i['\s]/i.test(text.trim());
}
