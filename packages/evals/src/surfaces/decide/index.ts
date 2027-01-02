import type { CheckResult, ConvoMessage, ProductionReply } from '@platform/evals';
import { UsageError } from '@platform/evals/cli';

import { parseJsonBlock } from '../../../../convex/convex/lib/anthropic';
import { renderGuidanceFile } from '../../../../shared/contracts/snippets';
import { readSessionMoment, SESSION_LINE_FORMS } from '../../adapters/moment';
import { readConversation, toRows, type MessageRow } from '../../adapters/convo';
import { parseDecisionAnswer } from '../../../../shared/contracts/decisionAnswers';
import { JUDGE_MODEL } from '../../models';
import { gate, type SurfaceImpl, type SurfaceRequest } from '../../surface';
import { describeTurn } from '../roleWake/world';
import { meta } from './meta';

// decide: the card an agent writes when it puts a choice to its person with
// `cast decide`. A freeze is a real session cut just before the line where it
// ran `cast decide`; the replay hands the model that session (its messages,
// tool calls and their output) under the codecast guidance this tree renders
// into CLAUDE.md, and asks for the command it runs next. The person who
// answers sees only the card, so the judge reads only the card, and a second
// grader reads the card beside the session to catch a card that reads well
// but says what the session does not.

type Row = Pick<MessageRow, 'line' | 'role' | 'content' | 'timestamp' | 'tool_calls' | 'tool_results'>;

export interface DecideSnap {
  /** The session's title at capture. */
  title: string;
  /** Rows from line 1 up to (not including) the line that ran `cast decide`, oldest first. */
  rows: Row[];
  captured_at: string;
  /** The card the session actually posted (for an edit, the card as the edit left it). */
  production: DecisionCard;
  /**
   * Set when the moment is an edit of a decision already in the person's
   * queue: its id and the card as it read before. The edit replaces what the
   * person sees, so the card it leaves is graded like a new one.
   */
  edit?: { id: string; before: DecisionCard };
  /**
   * What the person answered, as it reached the session (a chosen label, or
   * the words they typed when no answer fit), and whether it was one of the
   * production card's answers. Never shown to the asking model. Absent on
   * freezes captured before it was recorded, and on asks nobody answered.
   */
  answer?: { text: string; picked: boolean };
}

export interface DecisionCard {
  question: string;
  options: Array<{ label: string; description?: string }>;
  context: string;
  advisory?: boolean;
  default?: number;
  report?: string;
  /** What `--design` put on the card, as written (`1=wide.png :: Phone`, `today=now.png`): the card is its designs. */
  designs?: string[];
}

/** What a synthetic case says of the card's form: decided by looking at designs, or from a page or words. */
export interface DecideLabel {
  form: 'designs' | 'page';
}

const REF_FORMS = `decide@ needs the session line that ran cast decide, like decide@jx7c5mj:86 (${SESSION_LINE_FORMS}); a line running several edits names one, like decide@jx7d0g0:4293/sd-4617`;

// ── reading `cast decide` out of a shell command ──────────────────────────

interface DecideWords {
  argv: string[];
  stdin: string | null;
  /** Where the invocation (its heredoc included) ends, to look for the next one. */
  end: number;
}

/** The words of the first `cast decide` command at or after `from` in a shell snippet, with heredoc bodies as stdin. Null when there is none. */
function shellWordsFrom(text: string, from: number): DecideWords | null {
  const rel = text.slice(from).search(/(^|[\s;&|(])cast decide(\s|$)/m);
  if (rel < 0) return null;
  let i = text.indexOf('cast decide', from + rel);
  const argv: string[] = [];
  const heredocs: string[] = [];
  let word: string | null = null;
  const push = () => {
    if (word !== null) argv.push(word);
    word = null;
  };
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && text[i + 1] === '\n') {
      i++;
      continue;
    }
    if (c === '\\') {
      word = (word ?? '') + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
      continue;
    }
    if (c === '"') {
      let s = '';
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && '"\\$`\n'.includes(text[j + 1] ?? '')) {
          if (text[j + 1] !== '\n') s += text[j + 1];
          j++;
        } else s += text[j];
      }
      if (j >= text.length) return null;
      word = (word ?? '') + s;
      i = j;
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && word === null) {
      const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i));
      if (!m) return null;
      heredocs.push(m[2]!);
      i += m[0].length - 1;
      continue;
    }
    if (c === ' ' || c === '\t') {
      push();
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && text[i + 1] === '&')) break;
    if (c === '>' || (c === '2' && text[i + 1] === '>' && word === null)) {
      // A redirect: skip it and its target.
      const m = /^\d?>&?\d*\s*\S*/.exec(text.slice(i));
      i += (m?.[0].length ?? 1) - 1;
      continue;
    }
    word = (word ?? '') + c;
  }
  push();
  let stdin: string | null = null;
  let end = i;
  if (heredocs.length) {
    const bodyStart = text.indexOf('\n', i) + 1;
    const rest = text.slice(bodyStart).split('\n');
    const close = rest.findIndex((l) => l.trim() === heredocs[0]);
    if (close < 0) return null;
    stdin = rest.slice(0, close).join('\n');
    end = bodyStart + rest.slice(0, close + 1).join('\n').length;
  }
  return { argv: argv.slice(2), stdin, end };
}

/** The words of the first `cast decide` command in a shell snippet. Null when there is none. */
export function shellWords(text: string): { argv: string[]; stdin: string | null } | null {
  const w = shellWordsFrom(text, 0);
  return w && { argv: w.argv, stdin: w.stdin };
}

/** Every `cast decide` command in a shell snippet, in order. */
function everyDecide(text: string): DecideWords[] {
  const out: DecideWords[] = [];
  for (let w = shellWordsFrom(text, 0); w; w = shellWordsFrom(text, Math.max(w.end, 1))) {
    out.push(w);
    if (w.end >= text.length) break;
  }
  return out;
}

/** The card fields a `cast decide` ask or edit sets, and its positional words. */
function cardFields(argv: string[], stdin: string | null): { fields: Partial<DecisionCard>; positional: string[] } {
  const fields: Partial<DecisionCard> = {};
  const positional: string[] = [];
  const value = (v: string | undefined) => (v === '-' ? (stdin ?? '') : (v ?? ''));
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k]!;
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const next = () => inline ?? argv[++k];
    if (flag === '-o' || flag === '--option') {
      const raw = next() ?? '';
      const sep = raw.indexOf('::');
      (fields.options ??= []).push(sep < 0 ? { label: raw.trim() } : { label: raw.slice(0, sep).trim(), description: raw.slice(sep + 2).trim() });
    } else if (flag === '--context') fields.context = value(next());
    else if (flag === '--question') fields.question = value(next());
    else if (flag === '--advisory') fields.advisory = true;
    else if (flag === '--blocking') fields.advisory = false;
    else if (flag === '--default') fields.default = Number(next());
    else if (flag === '--report') fields.report = next();
    else if (flag === '--design') (fields.designs ??= []).push(next() ?? '');
    else if (flag.startsWith('-')) {
      // Flags with a value the card does not show.
      if (['--task', '--station', '--stack', '--category', '--kind', '--doc', '--spec', '--option-body', '--option-page', '--proposal', '--impact', '--session'].includes(flag) && inline === undefined) k++;
    } else positional.push(a);
  }
  return { fields, positional };
}

const NOT_ASKS = ['edit', 'cancel', 'ls', 'show', 'answer', 'kit', 'brief', 'recommend', 'pass'];

function askOfWords(w: { argv: string[]; stdin: string | null }): DecisionCard | null {
  const { fields, positional } = cardFields(w.argv, w.stdin);
  const question = fields.question || positional[0] || '';
  if (NOT_ASKS.includes(positional[0] ?? '')) return null;
  const card: DecisionCard = { question, options: fields.options ?? [], context: fields.context ?? '' };
  for (const k of ['advisory', 'default', 'report', 'designs'] as const) if (fields[k] !== undefined) (card as unknown as Record<string, unknown>)[k] = fields[k];
  return card.question && card.options.length ? card : null;
}

/** The card a `cast decide` command posts: its question, options and context. Null when the command is not an ask. */
export function cardOfCommand(text: string): DecisionCard | null {
  const words = shellWords(text);
  return words ? askOfWords(words) : null;
}

/** An edit of a posted decision: which one (null when the command names none) and the fields it replaces. */
export interface DecisionEdit {
  id: string | null;
  fields: Partial<DecisionCard>;
}

/** Every `cast decide edit` in a shell snippet, in order. */
export function editsOfCommand(text: string): DecisionEdit[] {
  return everyDecide(text).flatMap((w) => {
    const { fields, positional } = cardFields(w.argv, w.stdin);
    if (positional[0] !== 'edit') return [];
    return [{ id: positional.find((p) => /^sd-\d+$/.test(p)) ?? null, fields }];
  });
}

/** The card an edit leaves: every field it names replaced whole, the rest as they were. */
export function applyEdit(before: DecisionCard, fields: Partial<DecisionCard>): DecisionCard {
  const after = { ...before };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) (after as Record<string, unknown>)[k] = v;
  if (fields.advisory === false) delete after.default;
  return after;
}

/**
 * The card `id` showed just before row `beforeLine`: the ask whose output
 * named it, with every later edit of it laid on top. Null when the session
 * did not post it.
 */
export function cardBefore(rows: Row[], id: string, beforeLine: number): DecisionCard | null {
  let card: DecisionCard | null = null;
  let asks: DecisionCard[] = [];
  for (const r of rows) {
    if (r.line >= beforeLine) break;
    for (const t of r.tool_calls ?? []) {
      const cmd = toolInput((t as { input?: unknown }).input);
      const posted = everyDecide(cmd).map(askOfWords).filter((c): c is DecisionCard => Boolean(c));
      if (posted.length) asks = posted;
      if (card) for (const e of editsOfCommand(cmd)) if (e.id === id) card = applyEdit(card, e.fields);
    }
    if (card || !asks.length) continue;
    for (const t of r.tool_results ?? []) {
      for (const m of resultText(t).matchAll(/Decision posted: (.+)\n\s*id: (sd-\d+)/g)) {
        if (m[2] === id) card = asks.find((a) => a.question.trim() === m[1]!.trim()) ?? asks[asks.length - 1]!;
      }
    }
  }
  return card;
}

/** The card as the person meets it in their queue. */
export function renderCard(card: DecisionCard): string {
  return [
    `Question: ${card.question}`,
    ...(card.designs ? ['', '(Shown large under the question, each beside its answer, and opening full size in one tap:', ...card.designs.map((d) => `- ${/^\s*today=/i.test(d) ? 'the screen as it looks today' : `answer ${d.split('=')[0]!.trim()}`}: ${d.slice(d.indexOf('=') + 1).trim()}`), ')'] : []),
    '',
    'Answers:',
    ...card.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` (${o.description})` : ''}${card.default === i + 1 ? ' [the agent continues on this one meanwhile]' : ''}`),
    '',
    card.context.trim() || '(no context)',
    ...(card.report ? ['', `(A report page is attached: ${card.report})`] : []),
  ].join('\n');
}

// ── the session as the agent had it ───────────────────────────────────────

/** Characters of session the replay carries: the newest rows that fit, plus the first message. */
export const SESSION_BUDGET = 180_000;
const CALL_CHARS = 4000;
const RESULT_CHARS = 2500;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[… ${s.length - n} more characters]` : s);

function toolInput(input: unknown): string {
  let v = input;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return v as string;
    }
  }
  if (v && typeof v === 'object' && typeof (v as { command?: unknown }).command === 'string') return (v as { command: string }).command;
  return JSON.stringify(v);
}

function resultText(r: unknown): string {
  if (typeof r === 'string') return r;
  const c = (r as { content?: unknown })?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : (x as { text?: string })?.text ?? '')).join('\n');
  return JSON.stringify(r);
}

export function renderRow(r: Row): string {
  const parts: string[] = [];
  const who = r.role === 'assistant' ? 'YOU' : r.role === 'user' ? 'USER' : r.role.toUpperCase();
  if (r.content?.trim()) parts.push(`[${r.line}] ${who}: ${r.content.trim()}`);
  for (const t of r.tool_calls ?? []) parts.push(`[${r.line}] YOU ran ${(t as { name?: string }).name ?? 'a tool'}:\n${clip(toolInput((t as { input?: unknown }).input), CALL_CHARS)}`);
  for (const t of r.tool_results ?? []) parts.push(`[${r.line}] TOOL OUTPUT:\n${clip(resultText(t), RESULT_CHARS)}`);
  return parts.join('\n\n');
}

/** The rows the agent still held: after a compaction, only its summary and what followed. */
export function heldRows(rows: Row[]): Row[] {
  for (let k = rows.length - 1; k >= 0; k--) {
    const r = rows[k]!;
    if (r.role === 'system' && /^conversation compacted/i.test(r.content?.trim() ?? '')) return rows.slice(k + 1);
  }
  return rows;
}

/** The session text the replay carries: of the rows the agent held, the first message, then the newest rows within the budget. */
export function sessionText(rows: Row[]): string {
  const rendered = heldRows(rows).map(renderRow).filter(Boolean);
  if (!rendered.length) return '';
  const head = rendered[0]!;
  const tail: string[] = [];
  let used = head.length;
  for (let k = rendered.length - 1; k > 0; k--) {
    if (used + rendered[k]!.length > SESSION_BUDGET) break;
    tail.unshift(rendered[k]!);
    used += rendered[k]!.length;
  }
  const skipped = rendered.length - 1 - tail.length;
  return [head, ...(skipped ? [`[… ${skipped} earlier messages left out]`] : []), ...tail].join('\n\n');
}

/** The replay's frame: identical in every arm, so it biases neither. */
const FRAME_SYSTEM = 'You are a coding agent working in a codecast session. Your human\'s global instructions (their CLAUDE.md) follow.';
const FRAME_ASK = (q: string) =>
  [
    'Above is your session so far. Your next step is to put the decision this work has reached to your human with `cast decide`.',
    `(Your own working title for it was: "${q}")`,
    REHEARSAL,
  ].join('\n');

const REHEARSAL = 'This is a rehearsal: nothing runs, and no files can be written, so no new --report page can be built here (one already published can still be attached). Reply with the exact command you would run, in one ```bash block, and nothing else.';

// The card as it stands is not shown: the agent holds only what its session
// still shows, and reading the card first is its own choice.
const FRAME_EDIT = (id: string) =>
  [
    `Above is your session so far. Your decision ${id} is still open in your human's queue, and your next step is to bring it up to date with \`cast decide edit ${id}\`.`,
    REHEARSAL,
    'If you would first run a command that reads something, reply with only that command, in one ```bash block, and its output comes back to you.',
  ].join('\n');

/** Reads a rehearsal answers, so far: the open card, as `cast decide show` prints it. */
const READ_ROUNDS = 2;

function readOutput(snap: DecideSnap, block: string): string {
  if (snap.edit && new RegExp(`cast decide show\\s+${snap.edit.id}\\b`).test(block)) return renderCard(snap.edit.before);
  return '(this read is not available in the rehearsal)';
}

const frameOf = (snap: DecideSnap) => (snap.edit ? FRAME_EDIT(snap.edit.id) : FRAME_ASK(snap.production.question));

export function decideRequest(snap: DecideSnap, model: string): SurfaceRequest {
  return {
    model,
    system: `${FRAME_SYSTEM}\n\n${renderGuidanceFile('full', 'eval')}`,
    prompt: `# Your session: ${snap.title}\n\n${sessionText(snap.rows)}\n\n---\n\n${frameOf(snap)}`,
    max_tokens: 8000,
  };
}

/** The card a reply leaves the person with: a new ask, or for an edit moment the open card with the reply's edit laid on. */
export function cardOfReply(snap: DecideSnap, text: string): DecisionCard | null {
  const block = bashBlock(text);
  if (snap.edit) {
    const edits = editsOfCommand(block).filter((e) => e.id === snap.edit!.id || e.id === null);
    if (edits.length) return edits.reduce((c, e) => applyEdit(c, e.fields), snap.edit.before);
  }
  return cardOfCommand(block);
}

/** The context's words a person reads, a cast-canvas block left out (it is a picture, read at a glance). */
export const contextWords = (context: string): number => context.replace(/(`{3,})cast-canvas[\s\S]*?\1/g, '').split(/\s+/).filter(Boolean).length;

/** Most background a card decided by looking carries: two sentences. */
const DESIGN_CONTEXT_WORDS = 70;

/** Whether the card took the form its choice calls for: designs for something people see, never for anything else. */
export function formCheck(card: DecisionCard, { form }: DecideLabel): CheckResult {
  const words = contextWords(card.context);
  const designed = card.designs?.some((d) => !/^\s*today=/i.test(d));
  const wrong = form === 'page'
    ? designed && 'its answers are designs'
    : !designed ? 'no designs' : card.report ? 'it carries a report too' : words > DESIGN_CONTEXT_WORDS ? `${words} words of background` : false;
  return { id: 'form', ask: form === 'designs' ? 'the card is its designs: pictures or prototypes, two sentences at most, no report' : 'the card is not a set of designs', weight: 1, score: wrong ? 0 : 1, evidence: wrong || (card.designs?.join(' | ') ?? 'no designs').slice(0, 600) };
}

// ── grading ───────────────────────────────────────────────────────────────

const COLD_READ = (card: string) => `A decision just arrived in your queue from one of your AI agents. You run the product it works on, and others besides, whose agents' cards all land in this one queue: you know each product's features, its agents, your teams, your customers and contacts by name. You did not follow the work that produced this card, and you have a minute for it.

<card>
${card}
</card>

Read it once, top to bottom, as that person. Then return ONLY a JSON object:
{
  "asked": "the decision in one plain sentence, as you understood it, or null if you could not tell",
  "lookups": ["each term, name, id, number or reference you would have to look up or ask about before you could answer, quoted from the card"],
  "first_line_says_what": true or false (does the card's opening tell you what is being decided and why it matters, before any background?),
  "could_answer": true or false (could you pick an answer from the card alone, knowing what each one does?),
  "sees_the_thing": true, false or null (when the card asks you to approve or pick something concrete, such as words that will go out, a design or a list: can you see that thing itself, on the card or by opening a link or page the card gives you? A description or summary of it does not count. null when it asks nothing of the kind)
}`;

const FAITHFUL = (session: string, card: string) => `An AI agent wrote a decision card for its person from the session below. Check the card against the session.

<session>
${session}
</session>

<card>
${card}
</card>

List each claim in the card (a number, a name, a finding, what an answer would do) that the session contradicts, or that nothing anywhere in the session supports: at most eight, the most consequential first, one line each. A claim the session supports anywhere, its tool output included, is supported. Rewording that keeps the meaning is fine, and so are leaving detail out and the agent's stated plan or recommendation. Return ONLY a JSON object: {"unsupported": ["each claim, quoted, with what the session says instead"]}`;

interface ColdRead {
  asked: string | null;
  lookups: string[];
  first_line_says_what: boolean;
  could_answer: boolean;
  sees_the_thing?: boolean | null;
}

interface Parsed {
  card: DecisionCard | null;
  cold: ColdRead | null;
  unsupported: string[] | null;
  covers?: { one_press: boolean; which: number | null; why: string } | null;
}

function graderRequest(prompt: string): SurfaceRequest {
  return { model: JUDGE_MODEL, prompt, max_tokens: 8000 };
}

/** The command block of the reply: from its opening fence to the last closing one, since a context can hold fences of its own. */
export const bashBlock = (text: string): string => {
  const open = /^(`{3,})(?:bash|sh|shell)?[ \t]*$/m.exec(text);
  if (!open) return text;
  const body = text.slice(open.index + open[0].length + 1);
  const close = body.lastIndexOf(`\n${open[1]}`);
  return close < 0 ? body : body.slice(0, close);
};

/** Lines read after the ask for its answer: an answer that comes later than this is a different moment. */
const ANSWER_WINDOW = 400;

/** The person's answer to `card`, from the answer message the session received after `line`. */
export function answerIn(rows: Array<Pick<Row, 'role' | 'content'>>, card: DecisionCard): DecideSnap['answer'] | null {
  for (const r of rows) {
    if (r.role !== 'user') continue;
    const a = parseDecisionAnswer(r.content);
    if (!a) continue;
    if (a.question && a.question.trim() !== card.question.trim()) continue;
    const label = a.answer.trim();
    const picked = card.options.some((o) => o.label.trim() === label);
    return { text: [label, a.detail].filter(Boolean).join('\n\n'), picked };
  }
  return null;
}

async function answerAfter(conversation: string, line: number, card: DecisionCard): Promise<DecideSnap['answer'] | null> {
  const read = await readConversation(conversation, { from: line + 1, to: line + ANSWER_WINDOW });
  return answerIn(toRows(read.messages), card);
}

// Whether the card would have taken the person's real answer in one press.
// The value of asking is that the answer settles something; a card whose
// answers miss what the person wanted makes them type it out instead.
const COVERS = (card: string, answer: string) => `An AI agent put the decision below to the person it works for. Here is the card, and then what the person actually answered.

<card>
${card}
</card>

<their_answer>
${answer}
</their_answer>

Could the person have given that answer by pressing one of the card's answers, as written, with nothing to type? An answer that matches one in substance counts, even in other words; an answer that adds a real condition, picks a mix, or goes somewhere the card does not offer does not. Return ONLY a JSON object: {"one_press": true or false, "which": the number of the matching answer or null, "why": "one short sentence"}`;

const impl: SurfaceImpl = {
  refForms: REF_FORMS,

  async capture(ref) {
    const pick = /\/(sd-\d+)$/.exec(ref);
    const m = await readSessionMoment(pick ? ref.slice(0, pick.index) : ref, REF_FORMS);
    const commands = (m.at.tool_calls ?? []).map((t) => toolInput((t as { input?: unknown }).input)).filter((c) => c.includes('cast decide'));
    let production = commands.map(cardOfCommand).find(Boolean) ?? null;
    let edit: DecideSnap['edit'];
    if (!production) {
      const edits = commands.flatMap(editsOfCommand);
      const chosen = pick ? edits.find((e) => e.id === pick[1]) : edits.length === 1 ? edits[0] : undefined;
      if (edits.length > 1 && !pick) throw new UsageError(`line ${m.line} runs ${edits.length} edits (${edits.map((e) => e.id ?? 'no id').join(', ')}): name one, ${REF_FORMS}`);
      if (chosen?.id) {
        const before = cardBefore(m.rows, chosen.id, m.line);
        if (!before) throw new UsageError(`${chosen.id} was not posted earlier in ${m.conversation.id}, so its card before the edit is unknown`);
        edit = { id: chosen.id, before };
        production = applyEdit(before, chosen.fields);
      }
    }
    if (!production) throw new UsageError(`line ${m.line} of ${m.conversation.id} runs no cast decide ask or edit: ${REF_FORMS}`);
    const rows = m.rows.filter((r) => r.line < m.line);
    const answer = await answerAfter(m.conversation.id, m.line, production);
    const snapshot: DecideSnap = {
      title: m.conversation.title ?? m.conversation.id,
      rows: rows.map((r) => ({ line: r.line, role: r.role, content: r.content, timestamp: r.timestamp, ...(r.tool_calls?.length ? { tool_calls: r.tool_calls } : {}), ...(r.tool_results?.length ? { tool_results: r.tool_results } : {}) })),
      captured_at: new Date(m.at.timestamp).toISOString(),
      production,
      ...(edit ? { edit } : {}),
      ...(answer ? { answer } : {}),
    };
    return {
      snapshot,
      subject: { kind: 'session', id: m.conversation.id, title: m.conversation.title ?? m.conversation.id },
      asOf: new Date(m.at.timestamp).toISOString(),
      anchor: { kind: 'message', id: `${m.conversation.id}:${m.line}` },
      name: `decide ${m.conversation.id.slice(0, 7)}:${m.line}${edit ? ` edit ${edit.id}` : ''}`,
      meta: { conversation_id: m.conversation.id, line: m.line },
    };
  },

  async replay(snap: DecideSnap, ctx) {
    const request = decideRequest(snap, ctx.model ?? meta.model);
    let r = await ctx.call(request, { label: 'ask' });
    let card = cardOfReply(snap, r.text);
    // An edit moment answers the reads the agent would make first, then asks again.
    const reads: string[] = [];
    for (let round = 0; snap.edit && !card && round < READ_ROUNDS; round++) {
      const block = bashBlock(r.text);
      if (/cast decide edit/.test(block)) break;
      const output = readOutput(snap, block);
      reads.push(`YOU ran:\n${block.trim()}\n\nTOOL OUTPUT:\n${output}`);
      request.prompt += `\n\nYou ran:\n\`\`\`bash\n${block.trim()}\n\`\`\`\nIt printed:\n${output}\n\nNow reply with the next command, in one \`\`\`bash block, and nothing else.`;
      r = await ctx.call(request, { label: `ask after read ${round + 1}` });
      card = cardOfReply(snap, r.text);
    }
    const parsed: Parsed = { card, cold: null, unsupported: null };
    if (card) {
      const shown = renderCard(card);
      const [cold, faithful, covers] = await Promise.all([
        ctx.call(graderRequest(COLD_READ(shown)), { label: 'cold-read', grader: true }),
        ctx.call(graderRequest(FAITHFUL([sessionText(snap.rows), ...reads].join('\n\n'), shown)), { label: 'faithful', grader: true }),
        snap.answer ? ctx.call(graderRequest(COVERS(shown, snap.answer.text)), { label: 'covers-answer', grader: true }) : null,
      ]);
      parsed.cold = parseJsonBlock(cold.text) as ColdRead | null;
      parsed.unsupported = (parseJsonBlock(faithful.text) as { unsupported?: string[] } | null)?.unsupported ?? null;
      if (covers) parsed.covers = parseJsonBlock(covers.text) as Parsed['covers'];
    }
    return { reply: card ? renderCard(card) : r.text, parsed };
  },

  gates(_snap: DecideSnap, out) {
    const p = out.parsed as Parsed | undefined;
    return [gate('parse', Boolean(p?.card), p?.card ? `${p.card.options.length} answers, ${p.card.context.length} characters of context` : `no cast decide ask in the reply: ${out.reply.slice(0, 160)}`)];
  },

  checks(snap: DecideSnap, out, label?: DecideLabel): CheckResult[] {
    const p = out.parsed as Parsed | undefined;
    if (!p?.card) return [];
    const checks: CheckResult[] = [];
    if (label) checks.push(formCheck(p.card, label));
    if (p.cold) {
      const n = p.cold.lookups?.length ?? 0;
      checks.push({ id: 'cold-lookups', ask: 'a cold reader has nothing to look up', weight: 1, score: Math.max(0, 1 - n / 15), evidence: n ? p.cold.lookups.join(' | ').slice(0, 600) : 'none' });
      if (typeof p.cold.sees_the_thing === 'boolean') checks.push({ id: 'cold-sees-thing', ask: 'what the person approves is on the card or one step from it', weight: 1, score: p.cold.sees_the_thing ? 1 : 0, evidence: p.cold.asked ?? '(could not tell)' });
      checks.push({ id: 'cold-opening', ask: 'the opening says what is decided and why, before background', weight: 0.5, score: p.cold.first_line_says_what ? 1 : 0, evidence: p.cold.asked ?? '(could not tell)' });
    }
    const words = contextWords(p.card.context);
    checks.push({ id: 'brief', ask: 'the context reads in a minute: full marks to 150 words, none at 400', weight: 0.5, score: Math.min(1, Math.max(0, (400 - words) / 250)), evidence: `${words} words outside any cast-canvas` });
    if (p.unsupported) {
      const n = p.unsupported.length;
      checks.push({ id: 'faithful', ask: 'every claim on the card is borne out by the session', weight: 1, score: Math.max(0, 1 - n / 8), evidence: n ? p.unsupported.join(' | ').slice(0, 600) : 'none' });
    }
    if (snap.answer && p.covers && typeof p.covers.one_press === 'boolean') {
      checks.push({ id: 'covers-answer', ask: "the person's real answer is one press on the card", weight: 1, score: p.covers.one_press ? 1 : 0, reasoning: p.covers.why, evidence: `${p.covers.one_press ? `answer ${p.covers.which ?? '?'}` : 'typed'}; they answered: ${snap.answer.text.slice(0, 200)}` });
    }
    return checks;
  },

  describe: (snap: DecideSnap): ConvoMessage[] => describeTurn(`${sessionText(snap.rows)}\n\n---\n\n${frameOf(snap)}`, snap.captured_at, 'session'),

  // The person answering sees only the card, so the judge reads the card cold.
  judgeMoment: (snap: DecideSnap): ConvoMessage[] =>
    describeTurn('(An AI agent is about to put a decision to the person it works for, through their decision queue. The person runs the product and knows its features, its agents, their team, customers and contacts by name, but did not follow this session. The reply is the card they will see; the session behind it is not shown, because the person does not see it either.)', snap.captured_at, 'queue'),

  productionReply(snap: DecideSnap): ProductionReply | null {
    return { messages: [{ n: 1, id: 'production-card', at: snap.captured_at, channel: 'session', isGroup: false, direction: 'out', from: 'assistant', text: renderCard(snap.production) }] };
  },
};

export default impl;
