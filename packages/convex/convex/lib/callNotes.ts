// A call's full notes: the deeper read under its short summary. The summary
// (transcripts.callSummaryRequest) is a cheap few sentences that refresh while
// the call runs; the notes are written once the call ends, by a stronger
// model over the whole transcript, and every topic, decision and question in
// them names the transcript lines it came from, so the call page can open the
// moment itself.

import { v, type Infer } from "convex/values";
import { STRONG_MODEL, type SurfaceRequest } from "./anthropic";

export type CallSummaryKind = "huddle" | "recording" | "diarized";

/** What the transcript is, said to the model the same way for the summary and
 *  the notes: a huddle's speakers are exact, a recording's are not. */
export function callTranscriptPreamble(call: { kind: CallSummaryKind; started_at: number; ended_at?: number; rolling?: boolean }): string {
  const durationMin = call.ended_at ? Math.max(1, Math.round((call.ended_at - call.started_at) / 60_000)) : null;
  const about = durationMin ? `, about ${durationMin} min` : "";
  return call.kind === "recording"
    ? `This is the transcript of a meeting recorded on ONE microphone in the room${about}. Voices are NOT separated and nobody is identified: attribute something to a person only when the words themselves name them, and otherwise write about what was said, not who said it.`
    : call.kind === "diarized"
      ? `This is the transcript of a meeting recorded on ONE microphone in the room${about}, with the voices separated afterwards. Each line is labeled with its voice: a person's name where they were identified, "Speaker N" where nobody has said who that voice is. Attribute to a named speaker freely; never guess a name for a "Speaker N", unless the words themselves name them.`
      : `This is the transcript of a team huddle (voice call)${about}${call.rolling ? ", still going: summarize what has been said so far" : ""}. Speakers are exactly attributed.`;
}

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

// The notes read the whole call: a long call's middle is where most of its
// topics are, so the cap is set for a two-to-three hour huddle, not a recap.
export const NOTES_MAX_CHARS = 320_000;
export const NOTES_MIN_WORDS = 250;

/** The transcript as the notes prompt reads it: consecutive lines of one
 *  speaker folded into a turn, each turn led by its line numbers (the `cl-N:15`
 *  numbers a reader links by). An undiarized recording names nobody. A call
 *  over the cap keeps its tail. Null when too little was said to need notes. */
export function callNotesSource(lines: Array<{ seq: number; speaker: string; text: string }>, kind: CallSummaryKind): string | null {
  const words = lines.reduce((n, l) => n + l.text.split(/\s+/).filter(Boolean).length, 0);
  if (words < NOTES_MIN_WORDS) return null;
  const turns: Array<{ from: number; to: number; speaker: string; text: string[] }> = [];
  for (const l of lines) {
    const last = turns[turns.length - 1];
    if (last && kind !== "recording" && last.speaker === l.speaker) {
      last.to = l.seq;
      last.text.push(l.text);
    } else turns.push({ from: l.seq, to: l.seq, speaker: l.speaker, text: [l.text] });
  }
  const text = turns
    .map((t) => `[${t.from === t.to ? t.from : `${t.from}-${t.to}`}] ${kind === "recording" ? "" : `${t.speaker}: `}${t.text.join(" ")}`)
    .join("\n");
  if (text.length <= NOTES_MAX_CHARS) return text;
  const tail = text.slice(-NOTES_MAX_CHARS);
  return tail.slice(tail.indexOf("\n") + 1);
}

const str = { type: "string" };
const num = { type: "integer" };
const obj = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  additionalProperties: false,
});
const list = (items: unknown) => ({ type: "array", items });

export const CALL_NOTES_SCHEMA = obj({
  brief: str,
  overview: str,
  topics: list(obj({ title: str, gist: str, points: list(str), from: num, to: num })),
  decisions: list(obj({ text: str, by: str, at: num }, ["by", "at"])),
  open_questions: list(obj({ text: str, raised_by: str, at: num }, ["raised_by", "at"])),
  disagreements: list(obj({ topic: str, positions: list(obj({ who: str, view: str })), at: num }, ["at"])),
  facts: list(obj({ label: str, value: str, at: num }, ["at"])),
});

export function callNotesRequest(
  source: string,
  call: { kind: CallSummaryKind; started_at: number; ended_at?: number },
): SurfaceRequest {
  return {
    model: STRONG_MODEL,
    max_tokens: 8000,
    output_schema: CALL_NOTES_SCHEMA,
    prompt: `${callTranscriptPreamble(call)}

Write the full notes of this call, for a teammate who missed it and has to act as if they had been there. Each transcript line starts with its line numbers in brackets; cite them in from, to and at.

- brief: the one thing to know, in at most 16 words. The outcome or the state things were left in, not a list of subjects.
- overview: one paragraph of 4 to 7 sentences: what the call was for, how it moved, and where it landed, naming who pushed for what.
- topics: the subjects in the order they came up, covering the call from its first line to its last, each a real stretch of conversation; leave out small talk, logistics and asides that went nowhere. title: 2 to 6 words. gist: 2 to 4 sentences on what was said about it and where it ended up. points: 2 to 6 of the specifics that carried it, each one line: the claim and the reason given for it, an example, a number, a name, a plan. from and to: the first and last line numbers of the stretch; stretches follow one another and never overlap.
- decisions: each thing actually settled, written as the decision itself ("Ship Thursday behind a flag"), with who made or agreed it and the line where it was settled. A leaning, a maybe or "let's think about it" is not a decision; it is an open question.
- open_questions: what was raised and left unresolved, each written as a question, with who raised it.
- disagreements: where people held different views, each person's position in one sentence in their own terms, with the line where it came to a head. Empty when nobody disagreed.
- facts: the concrete numbers, dates, amounts, counts and named things stated as fact (label: what it is, value: the figure), each where it was said.

Read the whole transcript before writing: the decisions and the hardest questions usually come late in a call. Be specific and concrete: "Only 3 to 5 of the deals in the deal book are real" says what "they discussed the deal book" does not. Use people's first names. Keep each line short. Never invent anything that was not said, and leave a list empty rather than pad it.

Transcript:
${source}`,
  };
}

const s = (x: unknown, max: number) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined);
const seqIn = (x: unknown, lastSeq: number) => (typeof x === "number" && Number.isFinite(x) && x >= 1 && x <= lastSeq ? Math.round(x) : undefined);
const arr = (x: unknown, max: number): any[] => (Array.isArray(x) ? x.filter((e) => e && typeof e === "object").slice(0, max) : []);

/** The notes reply as the transcript row stores them: every field clipped,
 *  every line number kept only when it names a line of this call. Throws when
 *  the reply has no brief or overview, which records a failed run. */
export function parseCallNotesReply(raw: string, lastSeq: number): CallNotes {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("No JSON in notes reply");
  const p = JSON.parse(match[0]);
  const brief = s(p.brief, 200);
  const overview = s(p.overview, 3000);
  if (!brief || !overview) throw new Error("Notes reply has no brief or overview");
  const at = (x: unknown) => {
    const n = seqIn(x, lastSeq);
    return n === undefined ? {} : { at: n };
  };
  return {
    brief,
    overview,
    topics: arr(p.topics, 14).flatMap((t) => {
      const title = s(t.title, 80);
      const gist = s(t.gist, 1200);
      const from = seqIn(t.from, lastSeq);
      const to = seqIn(t.to, lastSeq) ?? from;
      if (!title || !gist || from === undefined || to === undefined) return [];
      const points = (Array.isArray(t.points) ? t.points : []).map((x: unknown) => s(x, 400)).filter(Boolean).slice(0, 8) as string[];
      return [{ title, gist, points, from: Math.min(from, to), to: Math.max(from, to) }];
    }),
    decisions: arr(p.decisions, 12).flatMap((d) => {
      const text = s(d.text, 400);
      const by = s(d.by, 80);
      return text ? [{ text, ...(by ? { by } : {}), ...at(d.at) }] : [];
    }),
    open_questions: arr(p.open_questions, 12).flatMap((q) => {
      const text = s(q.text, 400);
      const raised_by = s(q.raised_by, 80);
      return text ? [{ text, ...(raised_by ? { raised_by } : {}), ...at(q.at) }] : [];
    }),
    disagreements: arr(p.disagreements, 8).flatMap((d) => {
      const topic = s(d.topic, 200);
      const positions = arr(d.positions, 6).flatMap((x) => {
        const who = s(x.who, 80);
        const view = s(x.view, 500);
        return who && view ? [{ who, view }] : [];
      });
      return topic && positions.length >= 2 ? [{ topic, positions, ...at(d.at) }] : [];
    }),
    facts: arr(p.facts, 16).flatMap((f) => {
      const label = s(f.label, 120);
      const value = s(f.value, 120);
      return label && value ? [{ label, value, ...at(f.at) }] : [];
    }),
  };
}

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
