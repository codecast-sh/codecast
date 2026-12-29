// A proposal that edits a role's charter quotes it, and one that made the role
// holds its first draft. When that charter is limited to its owner, whoever
// can't open it gets those changes, and every other sentence of the proposal
// that quotes them, with fixed words in place of the text. Nothing stored
// changes: the server closes a proposal as it is read (convex
// lib/closedProposals), and the client closes the copies it already holds.
import { describeOrgChange, type OrgAsk, type OrgChange } from "./orgProposal";

export const CLOSED_PROPOSAL_TEXT = "This text is limited to its owner";
export const CLOSED_PROPOSAL_TITLE = "A change to a document limited to its owner";

/** The change in its own shape, so a client that knows nothing of limits draws it. */
export function closedOrgChange(change: OrgChange): OrgChange {
  if (change.kind === "charter_edit") {
    const text = CLOSED_PROPOSAL_TEXT;
    return { ...change, edits: change.edits.map((e) => (e.op === "replace" ? { op: e.op, before: text, after: text } : e.op === "add" ? { op: e.op, line: text } : { op: e.op, before: text })) };
  }
  if (change.kind === "role") return { ...change, charter: CLOSED_PROPOSAL_TEXT, evidence: undefined };
  return change;
}

/** What may be read of a closed change: what it is about, where it stands and who decided it. No field that holds free words is named here. */
export function closedOrgChangeRow<R extends { change: OrgChange; [key: string]: any }>(row: R): R {
  const { _id, _creationTime, proposal_id, seq, status, decided_by, decided_at, applied_at, revision, reply } = row;
  const kept = {
    _id, _creationTime, proposal_id, seq, status, decided_by, decided_at, applied_at,
    change: closedOrgChange(row.change),
    rationale: CLOSED_PROPOSAL_TEXT,
    evidence: [],
    ...(revision ? { revision: { kind: revision.kind, at: revision.at, note: CLOSED_PROPOSAL_TEXT } } : {}),
    ...(reply ? { reply: { verdict: reply.verdict, at: reply.at, by: reply.by } } : {}),
  };
  return Object.fromEntries(Object.entries(kept).filter(([, value]) => value !== undefined)) as unknown as R;
}

const RUN = 5;
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether a sentence quotes one of these texts: five words of it in a row, or the whole of a shorter one. */
export function quoterOf(texts: ReadonlyArray<string>): (text: string) => boolean {
  const runs = new Set<string>();
  const lengths = new Set<number>();
  for (const words of texts.map(wordsOf)) {
    const n = Math.min(RUN, words.length);
    if (n < 2) continue;
    lengths.add(n);
    for (let i = 0; i + n <= words.length; i++) runs.add(words.slice(i, i + n).join(" "));
  }
  return (text) => {
    if (!runs.size) return false;
    const words = wordsOf(text);
    return [...lengths].some((n) => words.some((_, i) => i + n <= words.length && runs.has(words.slice(i, i + n).join(" "))));
  };
}

const textsOf = (change: any): string[] =>
  !change ? [] : [change.charter, ...(change.edits ?? []).flatMap((e: any) => [e?.before, e?.after, e?.line])].filter((t): t is string => typeof t === "string" && t !== CLOSED_PROPOSAL_TEXT);

/** The texts a closed change holds, those a revise replaced and those a person edited in included. */
const heldBy = (row: any): string[] => [...textsOf(row.change), ...textsOf(row.revision?.before), ...textsOf(row.edits)];

/** Every sentence in `value` that quotes, replaced by the fixed words. */
function withoutQuotes<T>(value: T, quotes: (text: string) => boolean): T {
  if (typeof value === "string") return (quotes(value) ? CLOSED_PROPOSAL_TEXT : value) as T;
  if (Array.isArray(value)) return value.map((v) => withoutQuotes(v, quotes)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutQuotes(v, quotes)])) as T;
  return value;
}

/**
 * A proposal and its changes with `closed` (seqs) closed. `texts` is what else
 * must not be quoted: the documents themselves. When nothing else is left on
 * it, its own title and summary speak of those changes alone and go too.
 */
export function closeOrgProposal<P extends { title: string; [key: string]: any }, R extends { seq: number; change: OrgChange; [key: string]: any }>(
  proposal: P, rows: R[], closed: ReadonlySet<number>, texts: ReadonlyArray<string>,
): { proposal: P; rows: R[]; words: (text: string) => string } {
  const quotes = quoterOf([...texts, ...rows.filter((r) => closed.has(r.seq)).flatMap(heldBy)]);
  const all = rows.every((r) => closed.has(r.seq));
  const lineOf = new Map(rows.map((r) => [r.seq, describeOrgChange(closedOrgChange(r.change))]));
  const open = withoutQuotes({ title: proposal.title, summary_md: proposal.summary_md, reply: proposal.reply, asks: proposal.asks, revisions: proposal.revisions }, quotes);
  const asks = (open.asks as OrgAsk[] | undefined)?.map((a) => (a.seqs.some((seq) => closed.has(seq)) ? { ...a, title: CLOSED_PROPOSAL_TITLE, why: CLOSED_PROPOSAL_TEXT, effect: CLOSED_PROPOSAL_TEXT } : a));
  const askTitles = new Map(((proposal.asks as OrgAsk[] | undefined) ?? []).map((a, i) => [a.title, asks![i].title]));
  return {
    proposal: {
      ...proposal,
      title: all || open.title !== proposal.title ? CLOSED_PROPOSAL_TITLE : proposal.title,
      ...(proposal.summary_md !== undefined ? { summary_md: all ? CLOSED_PROPOSAL_TEXT : open.summary_md } : {}),
      ...(open.reply ? { reply: all ? { ...open.reply, text: undefined } : open.reply } : {}),
      ...(asks ? { asks } : {}),
      ...(open.revisions ? { revisions: open.revisions.map((j: any) => (closed.has(j.seq) ? { op: j.op, seq: j.seq, at: j.at, by: j.by, line: lineOf.get(j.seq) ?? CLOSED_PROPOSAL_TEXT } : j)) } : {}),
    },
    rows: rows.map((r) => (closed.has(r.seq) ? closedOrgChangeRow(r) : withoutQuotes(r, quotes))),
    words: (text) => askTitles.get(text) ?? (text === proposal.title && all ? CLOSED_PROPOSAL_TITLE : withoutQuotes(text, quotes)),
  };
}
