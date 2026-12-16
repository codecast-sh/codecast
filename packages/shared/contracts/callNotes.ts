// A call's full notes, as the server writes them (convex lib/callNotes) and
// every client reads them: the call page, the phone and `cast call`.

export type CallNotes = {
  brief: string;
  overview: string;
  topics: Array<{ title: string; gist: string; points: string[]; from: number; to: number }>;
  decisions: Array<{ text: string; by?: string; at?: number }>;
  open_questions: Array<{ text: string; raised_by?: string; at?: number }>;
  disagreements: Array<{ topic: string; positions: Array<{ who: string; view: string }>; at?: number }>;
  facts: Array<{ label: string; value: string; at?: number }>;
};

/** The notes as plain text, for a reader with no page: `cast call` and an
 *  agent's digest. Line numbers stay as `cl-N:15` refs when the call has one. */
export function formatCallNotes(n: CallNotes, ref: string | null): string {
  const cite = (from?: number, to?: number) =>
    ref && from !== undefined ? ` (${ref}:${to !== undefined && to !== from ? `${from}-${to}` : from})` : "";
  const out: string[] = [n.overview];
  if (n.topics.length) {
    out.push("", "Topics");
    for (const t of n.topics) {
      out.push(`  ${t.title}${cite(t.from, t.to)}`, `    ${t.gist}`, ...t.points.map((p) => `    - ${p}`));
    }
  }
  if (n.decisions.length) out.push("", "Decisions", ...n.decisions.map((d) => `  - ${d.text}${d.by ? ` (${d.by})` : ""}${cite(d.at)}`));
  if (n.disagreements.length) {
    out.push("", "Disagreements");
    for (const d of n.disagreements) out.push(`  ${d.topic}${cite(d.at)}`, ...d.positions.map((x) => `    ${x.who}: ${x.view}`));
  }
  if (n.open_questions.length) out.push("", "Open questions", ...n.open_questions.map((q) => `  - ${q.text}${q.raised_by ? ` (${q.raised_by})` : ""}${cite(q.at)}`));
  if (n.facts.length) out.push("", "Facts", ...n.facts.map((f) => `  - ${f.label}: ${f.value}${cite(f.at)}`));
  return out.join("\n");
}
