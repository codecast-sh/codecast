// The stored shape of a call's full notes (lib/callNotes), and their plain
// text. A leaf, so the schema, the apps and the CLI read it without loading
// the model client.

import { v, type Infer } from "convex/values";

const cited = { at: v.optional(v.number()) };
export const callNotesValidator = v.object({
  brief: v.string(),
  overview: v.string(),
  topics: v.array(
    v.object({ title: v.string(), gist: v.string(), points: v.array(v.string()), from: v.number(), to: v.number() }),
  ),
  decisions: v.array(v.object({ text: v.string(), by: v.optional(v.string()), ...cited })),
  open_questions: v.array(v.object({ text: v.string(), raised_by: v.optional(v.string()), ...cited })),
  disagreements: v.array(
    v.object({ topic: v.string(), positions: v.array(v.object({ who: v.string(), view: v.string() })), ...cited }),
  ),
  facts: v.array(v.object({ label: v.string(), value: v.string(), ...cited })),
});
export type CallNotes = Infer<typeof callNotesValidator>;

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
