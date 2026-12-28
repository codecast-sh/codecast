// `cast decide` — the asking half of the decision queue.
//
// An agent hands its human ONE well-formed decision: the question, explicit
// options, and enough context (reasoning, tradeoff, consequences) to choose
// without opening the session. Optionally a full HTML report, published
// through the existing artifact pipeline so the queue can embed it.
//
// The row lands in session_decisions (convex) via /cli/decide. The human
// answers from the web queue; the chosen option arrives back in this session
// as a normal user message through the existing send pipeline — so after
// posting, the agent should END ITS TURN (blocking mode) or continue with the
// declared default (--advisory).
//
// A posted decision is not final. `cast decide edit [id]` changes the open
// question in place (the facts changed, the question changes with them);
// `cast decide cancel [id]` withdraws it; `cast decide ls` lists this session's
// decisions with their ids and how each was answered. With no id, edit and
// cancel act on the session's one open decision. Same first-word dispatch as
// `cast publish ls|rm|…`, so a question that happens to start with one of
// these words must be quoted — it always is.
//
// W2 (docs/architecture/decisions-as-documents.md D6): an ask may carry a
// kind (single|multi|rank|form), a category proposal, a markdown document,
// option bodies, a JSON spec, and bind to a task, station and stack. The
// hand-offs (decisionHandoff.ts): `pass <sd-N> --to <person> --note` gives it
// to a teammate, `escalate <sd-N> --note` sends it to the owner's manager, and
// `comment <sd-N> "words"` writes in its team thread (decideComment.ts). The race verbs:
// `recommend` for a role on the ladder, `answer` for a person the decision was asked of or the holder role under a grant,
// `show` to read one decision with its document and ladder. Ids are the
// `sd-N` short ids the server prints (raw Convex ids still work).
//
// Registered from index.ts via registerDecideCommand(program, deps), with the publish command's deps
// contract, so it reuses cliFetch auth and the artifact publish payload builder rather than its own plumbing.
import { RUN_OPTIONS, commandLine, parseRunCommand } from "@codecast/shared/contracts/commandRun";
import { invalidImpact } from "@codecast/shared/contracts/decisionImpact"; import { cardNeedsReaders, UNPASSED_LABEL, unpassedNote } from "@codecast/shared/contracts/decisionChecking";
import { invalidCategory } from "@codecast/shared/contracts/decisionCategory"; import { decisionAnswerLabel } from "@codecast/shared/contracts"; import { unconfirmedWords, type DecisionFormField } from "@codecast/shared/contracts/decisionForm";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { Option, type Command } from "commander";
import { apiPost, parseApiAnswer, type PublishDeps } from "./castApi.js";
import { commentOnDecision } from "./decideComment.js";
import { stdinText } from "./sendBody.js";
import { listenOwn } from "./portBlock.js";
import { DECISION_KIT_GUIDE, DECISION_KIT_LINE, previewDecisionPage, usesDecisionKit } from "./decisionKit.js";
import { READER_VERDICTS, repoAddendum, startReaders } from "./decideCheck.js";
import { formFieldLines, withAddendum } from "@codecast/shared/contracts/cardReaderBrief";
// What a decision put to a person is, on any line: the brief a presenting station reads first.
import presenterBrief from "./workflow/presenter.md" with { type: "text" };
import { cliFetch, cliFetchRead } from "./cliHttp.js";
import { loadWorkspaceRoster, resolveWorkspaceForRead } from "./resolveWorkspace.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import { addVerbHelp, type VerbHelpSpec } from "./verbHelp.js";
import { verbTypoNextStep } from "./commandSuggestion.js";
import { boundedCountOption, unknownVerbError, wrongKindIdError } from "./argChecks.js";
import { readTaskPulseFor } from "./taskPulse.js";
import { readCardFile } from "./cardFile.js";
import { CARD_DECISION_OPTIONS, cardVerdictIndexes, verdictOfOption, type ChangeCard, type ChangeVerdict } from "@codecast/shared/contracts/changeCard";
import { parseAnsweredSince, showStale } from "./decideStale.js";
import { describePark, type DecisionPark } from "./decidePark.js";
import { describeUntil, resolveUntil } from "./decideUntil.js"; import { untilTime, type DecisionUntil } from "@codecast/shared/contracts/decisionUntil";

export interface DecideOption {
  label: string;
  description?: string;
  body_md?: string;
  evidence?: { label: string; url: string }[];
  cost?: string;
  risk?: string;
  // A published page of its own (the-line.md L6); the server adds page_url
  // on the rows it returns. A spec may carry `page` instead: a file to
  // publish or an existing slug or url, resolved before the ask is sent.
  page_slug?: string;
  route?: string; // the gate edge the option takes: ship, revise, drop or a gate key (--option-route)
  page_url?: string;
  page?: string;
  shots?: ShotRef[]; // its pictures, on a design card (--design)
}

export type DecideKind = "single" | "multi" | "rank" | "form";
export const DECIDE_KINDS: DecideKind[] = ["single", "multi", "rank", "form"];

export type DecideFormField = DecisionFormField;

// `--spec decision.json`: the whole ask in one file. Every key is optional
// except options (or form fields for kind form); flags on the command line
// win over the spec.
export interface DecideSpec {
  question?: string;
  kind?: DecideKind;
  category?: string;
  context_md?: string;
  doc_md?: string;
  options?: DecideOption[];
  today_shots?: ShotRef[]; // the screen as it looks today, beside the options' shots (--design today=)
  form?: { fields: DecideFormField[] };
  task?: string;
  station?: string;
  stack?: string;
  advisory?: boolean;
  default?: number; // 1-based, as on the command line
  impact?: number;
  impact_reason?: string;
  until?: string; // as --until takes it: "<time> :: <what happens without an answer>"
}

export function parseDecideSpec(text: string): DecideSpec {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`--spec must be JSON: ${err instanceof Error ? err.message : err}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("--spec must be a JSON object");
  if (raw.kind !== undefined && !DECIDE_KINDS.includes(raw.kind)) throw new Error(`--spec kind must be one of ${DECIDE_KINDS.join("|")}`);
  const options: DecideOption[] | undefined = Array.isArray(raw.options)
    ? raw.options.map((o: any) => (typeof o === "string" ? parseDecideOption(o) : o))
    : undefined;
  for (const o of options ?? []) if (!o || typeof o.label !== "string" || !o.label.trim()) throw new Error("--spec: every option needs a label");
  if (raw.form !== undefined) {
    const fields = raw.form?.fields;
    if (!Array.isArray(fields) || fields.length === 0) throw new Error("--spec: form.fields must be a non-empty array");
    for (const f of fields) {
      if (typeof f?.key !== "string" || typeof f?.label !== "string" || !["text", "number", "select", "bool"].includes(f?.type)) {
        throw new Error("--spec: each form field needs key, label, and type text|number|select|bool");
      }
    }
  }
  return { ...raw, options };
}

// `cast decide answer <sd> <what>`: "3" for single (also the first pick of a
// multi), "1,3" for multi, "2>1>3" for rank; form answers come from --form
// k=v pairs. Indexes on the wire are 0-based.
export function parseAnswerSpec(
  kind: DecideKind,
  raw: string | undefined,
  formPairs: string[] = [],
  optionCount?: number,
  formFields: DecideFormField[] = [],
): { answer_index?: number; answer_json?: any } {
  const idx = (s: string) => {
    const n = parseInt(s.trim(), 10);
    if (isNaN(n) || n < 1 || (optionCount !== undefined && n > optionCount)) {
      throw new Error(`"${s.trim()}" is not an option number (1-${optionCount ?? 9})`);
    }
    return n - 1;
  };
  if (kind === "form") {
    if (formPairs.length === 0) throw new Error("A form decision is answered with --form key=value (repeat per field).");
    const values: Record<string, string | number | boolean> = {};
    for (const pair of formPairs) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new Error(`--form expects key=value, got "${pair}"`);
      const key = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1);
      // Coerce by the field's DECLARED type, so a text field keeps "42" and
      // "true" as text; an unknown key stays a string for the server to refuse.
      const type = formFields.find((f) => f.key === key)?.type ?? "text";
      if (type === "number") {
        if (v.trim() === "" || isNaN(Number(v))) throw new Error(`--form ${key} must be a number`);
        values[key] = Number(v);
      } else if (type === "bool") {
        if (v !== "true" && v !== "false") throw new Error(`--form ${key} must be true or false`);
        values[key] = v === "true";
      } else values[key] = v;
    }
    return { answer_json: values };
  }
  if (!raw) throw new Error("Say which option: a number, \"1,3\" for several, \"2>1>3\" for an order.");
  if (kind === "rank") {
    const list = raw.split(">").map(idx);
    if (list.length < 2) throw new Error("A rank answer orders at least two options: \"2>1>3\".");
    return { answer_json: list, answer_index: list[0] };
  }
  if (kind === "multi") {
    const list = raw.split(",").map(idx);
    return { answer_json: list, answer_index: list[0] };
  }
  if (raw.includes(",") || raw.includes(">")) throw new Error("This decision takes one option number.");
  return { answer_index: idx(raw) };
}

export { parseOptionBodyArg, parseOptionFileArg, parseOptionPageArg } from "./decideOptions";
import { applyOptionRoutes, parseOptionBodyArg, parseOptionPageArg } from "./decideOptions";
export { attachOptionPages, attachedPages, pageAccessLine, pageRefToSlug } from "./decidePages.js";
import { attachOptionPages, attachedPages, pageAccessLine, publishReport } from "./decidePages.js";
import { attachDesigns, shotUploader, type ShotRef } from "./decideDesign.js";
import { isDesignCard, type DesignShot } from "@codecast/shared/contracts/designCard";


// A markdown body from a file path, or the text itself when it arrived via
// '-' (stdin is expanded before the action runs).
function bodyFromArg(value: string, flag: string): string {
  const abs = path.resolve(value);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return fs.readFileSync(abs, "utf-8");
  const looksLikePath = !/\s/.test(value) && value.length < 300 && /\.(md|markdown|txt|html|json)$/i.test(value);
  if (looksLikePath) fail(`No such file for ${flag}: ${value}`);
  return value;
}

// "Label :: description" → { label, description }. A bare label stays a label.
export function parseDecideOption(raw: string): DecideOption {
  const idx = raw.indexOf("::");
  if (idx === -1) return { label: raw.trim() };
  const label = raw.slice(0, idx).trim();
  const description = raw.slice(idx + 2).trim();
  return description ? { label, description } : { label };
}

export interface DecisionRow {
  /** Who set this open decision aside and why: it is not waiting on an answer now, so do not ask it again. */
  parks?: DecisionPark[];
  id: string;
  short_id?: string;
  question: string;
  kind?: DecideKind;
  category?: string;
  options: DecideOption[];
  form?: { fields: DecideFormField[] };
  task_id?: string;
  station?: string;
  stack_id?: string;
  holder?: { kind: "user" | "role"; id: string };
  hops?: { role_id: string; recommendation?: number; note?: string; at: number; passed_at?: number }[];
  answered_by?: { kind: "user" | "role" | "policy"; id: string };
  answer_json?: any; answer_unconfirmed?: string[]; // form fields an older app may have sent untouched
  blocking: boolean;
  default_option?: number;
  impact?: number;
  impact_reason?: string;
  /** The time it is good until, moved_from and told included (decideUntil.ts describeUntil). */
  until?: DecisionUntil;
  /** The card's context, on `cast decide show` only (the list rows leave it out). */
  context_md?: string;
  status: "pending" | "answered" | "dismissed" | "withdrawn" | "checking";
  /** The card's page, and where its independent read stands (sessionDecisions.readState). */
  report_slug?: string;
  report_url?: string;
  today_shots?: DesignShot[];
  read?: { version: number; passed: number; of: number; started: number; verdicts: Array<{ angle: string; verdict: string }>; unpassed?: "unread" | "refused" };
  answer_index?: number;
  answer_text?: string;
  answer_label?: string;
  created_at: number;
  updated_at?: number;
  resolved_at?: number;
  // Pending rows only: how many messages the conversation has produced since
  // the ask — the server computes it from a message-count snapshot taken at
  // ask time.
  messages_since?: number;
}

/** A duration with no direction, "5m", "3h", "2d"; under a minute is "under 1m". */
/** A span in its largest unit. Ages round down ("6d ago" until a full 7d);
 *  a time ahead passes Math.round, so a 7-day keep starting now reads 7d. */
export function formatSpan(ms: number, round: (n: number) => number = Math.floor): string {
  if (ms < 60000) return "under 1m";
  const m = round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = round(m / 60);
  if (h < 24) return `${h}h`;
  return `${round(h / 24)}d`;
}

export function formatAge(ms: number): string {
  return ms < 60000 ? "just now" : `${formatSpan(ms)} ago`;
}

// An open ask the session has visibly moved past. Either signal alone marks
// it: hours of wall clock, or enough conversation that the question likely no
// longer matches the work.
const STALE_AGE_MS = 2 * 60 * 60 * 1000;
const STALE_MESSAGES_SINCE = 30;

export function isStaleDecision(row: DecisionRow, now: number = Date.now()): boolean {
  if (row.status !== "pending") return false;
  return now - row.created_at >= STALE_AGE_MS || (row.messages_since ?? 0) >= STALE_MESSAGES_SINCE;
}

const DECIDE_SUBCOMMANDS = new Set(["edit", "cancel", "rm", "withdraw", "ls", "list", "show", "recommend", "pass", "escalate", "answer", "comment", "read", "check"]);

// An `sd-N` short id, or a raw Convex id (opaque lowercase alphanumerics of
// 20+ chars); nothing else an agent types here (a question, a subcommand)
// looks like either.
const DECISION_ID = { kind: "decision", example: "sd-123", find: "cast decide ls lists this session's, cast decide ls --mine every one you hold" };

export function looksLikeDecisionId(value: string | undefined): boolean {
  return !!value && (/^sd-\d+$/.test(value) || /^[a-z0-9]{20,}$/i.test(value));
}

// The handle to print for a row: the short id when the server minted one.
export function decisionHandle(row: { id: string; short_id?: string }): string {
  return row.short_id ?? row.id;
}

// Which row `edit`/`cancel` acts on. An explicit id wins. Otherwise the
// session's single open decision — and if there are several, refuse rather
// than guess: editing the wrong question is worse than asking for the id.
export function pickDecisionTarget(
  rows: DecisionRow[],
  explicitId?: string
): { id: string } | { error: string } {
  if (explicitId) return { id: explicitId };
  const open = rows.filter((r) => r.status === "pending" || r.status === "checking");
  if (open.length === 1) return { id: decisionHandle(open[0]) };
  if (open.length === 0) {
    const last = rows[0];
    return {
      error: last
        ? `No open decision in this session. The latest one is ${describeResolution(last)}; run \`cast decide ls\`.`
        : "No open decision in this session. Post one with `cast decide \"<question>\" -o … -o … --context …`.",
    };
  }
  return {
    error:
      `${open.length} open decisions in this session; say which one:\n` +
      open.map((r) => `  ${decisionHandle(r)}  ${r.question}`).join("\n"),
  };
}

export function describeResolution(row: DecisionRow): string {
  if (row.status === "pending") return "still open";
  if (row.status === "checking") return `with its readers, nobody asked yet (${describeRead(row)})`;
  if (row.status === "answered") {
    const answer =
      row.answer_label ??
      (row.answer_index !== undefined ? row.options[row.answer_index]?.label : undefined) ??
      decisionAnswerLabel(row, row) ?? "an answer";
    return [`answered: ${answer}`, unconfirmedWords(row)].filter(Boolean).join(". ");
  }
  if (row.status === "dismissed") return "dismissed by your human without an answer";
  return "withdrawn";
}

/** Where a card's independent read stands: "read: 1 of 2 passed (version 2; cold pass, record revise)". */
export function describeRead(row: Pick<DecisionRow, "read">): string {
  const r = row.read;
  if (!r) return "not read";
  const verdicts = r.verdicts.length ? `; ${r.verdicts.map((v) => `${v.angle} ${v.verdict}`).join(", ")}` : r.started ? "; reading" : "; no readers started";
  return `read: ${r.passed} of ${r.of} passed (version ${r.version}${verdicts})${r.unpassed ? `. ${UNPASSED_LABEL}: ${unpassedNote({ why: r.unpassed })}` : ""}`;
}

export function formatDecisionList(rows: DecisionRow[], now: number = Date.now(), empty = "No decisions posted from this session."): string {
  if (rows.length === 0) return empty;
  const body = rows
    .map((r) => {
      const head = `${r.status === "pending" ? "●" : "○"} ${decisionHandle(r)}  ${r.question}${r.kind && r.kind !== "single" ? `  [${r.kind}]` : ""}${r.category ? `  (${r.category})` : ""}${r.impact ? `  impact ${r.impact}` : ""}`;
      const age =
        r.status === "pending"
          ? `, asked ${formatAge(now - r.created_at)}${r.messages_since !== undefined ? `, ${r.messages_since} message${r.messages_since === 1 ? "" : "s"} since` : ""}`
          : "";
      const lines = [head, `    ${describeResolution(r)}${age}${r.blocking ? "" : "  (advisory)"}`];
      for (const p of r.parks ?? []) lines.push(`    ${describePark(p)}`);
      if (r.report_url) lines.push(`    page: ${r.report_url}`);
      if (r.until && (r.status === "pending" || r.status === "checking")) lines.push(`    ${describeUntil(r.until, now)}`);
      if (r.read && r.status !== "checking") lines.push(`    ${describeRead(r)}`);
      if (r.holder?.kind === "role") lines.push(`    held by role ${r.holder.id}`);
      const picked = new Set<number>(Array.isArray(r.answer_json) ? r.answer_json : r.answer_index !== undefined ? [r.answer_index] : []);
      r.options.forEach((o, i) => {
        const mark = picked.has(i) ? "✓" : r.default_option === i && r.status === "pending" ? "→" : " ";
        const recs = (r.hops ?? []).filter((h) => h.recommendation === i).length;
        lines.push(`    ${mark} ${i + 1}. ${o.label}${o.description ? `: ${o.description}` : ""}${recs ? `  (${recs} recommend${recs === 1 ? "s" : ""})` : ""}`);
        if (o.shots?.length) lines.push(`         ${o.shots.length} picture${o.shots.length === 1 ? "" : "s"}`);
        if (o.page_url ?? o.page_slug) lines.push(`         ${o.shots ? "prototype" : "page"}: ${o.page_url ?? o.page_slug}`);
      });
      for (const field of formFieldLines(r)) lines.push(`      ${field}`);
      return lines.join("\n");
    })
    .join("\n");
  const stale = rows.filter((r) => isStaleDecision(r, now));
  if (stale.length === 0) return body;
  return (
    body +
    `\n\nThe work has likely moved past ${stale.length === 1 ? "an open decision" : `${stale.length} open decisions`}. ` +
    `Withdraw the ones that no longer apply (cast decide cancel <id>), or bring them up to date (cast decide edit <id>), ` +
    `a stale question in your human's queue costs attention and earns nothing.`
  );
}

export function fail(message: string): never {
  console.error(fmt.error(message));
  process.exit(1);
}

/** `--impact "4 :: two runs wait on it"`: the 1-5 score and its one-line why, the same "a :: b" shape as an option. */
export function parseImpact(raw: string): { impact: number; impact_reason?: string } {
  const [score, ...why] = raw.split("::");
  const impact = Number(score.trim());
  const error = invalidImpact(impact);
  if (error) throw new Error(`--impact: ${error}, then optionally " :: why" (got "${raw}")`);
  const reason = why.join("::").trim();
  return { impact, ...(reason ? { impact_reason: reason } : {}) };
}

/** The impact a flag or a spec gives, flag first. */
function resolveImpact(flag: string | undefined, spec: DecideSpec | null | undefined): { impact?: number; impact_reason?: string } {
  try {
    if (flag !== undefined) return parseImpact(flag);
    if (spec?.impact === undefined) return {};
    return parseImpact(spec.impact_reason ? `${spec.impact} :: ${spec.impact_reason}` : String(spec.impact));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

// Validates the advisory/default pair the same way for ask and edit.
function resolveDefault(options: any, optionCount: number | undefined): number | undefined {
  if (options.advisory) {
    if (!options.default) fail("--advisory requires --default <n>: say which option you are proceeding with.");
    const n = parseInt(options.default, 10) - 1;
    if (isNaN(n) || n < 0 || (optionCount !== undefined && n >= optionCount)) {
      fail(`--default must be 1-${optionCount ?? 9}.`);
    }
    return n;
  }
  if (options.default) fail("--default only makes sense with --advisory (a blocking ask has no default).");
  return undefined;
}

/** Why a write to a decision that is not open was refused. A resolved row answers the attempt itself, so the agent learns the
 *  verdict instead of a bare "cannot change"; a card still with its readers refused someone it does not ask, so nothing was recorded. */
export function notOpenMessage(result: Pick<DecisionRow, "status"> & Partial<DecisionRow>): string {
  if (result.status === "checking") {
    return "This decision is still with its readers, and until they pass it only the people it asks can answer it, so nothing was recorded. Send your direction to the session that asked it (cast decide show names it), or have one of its people answer it.";
  }
  return `This decision is already ${describeResolution(result as DecisionRow)}. Act on that answer; it is in the conversation.`;
}

function explainResolved(err: unknown, result: any): never {
  if (result?.status && result.status !== "pending") fail(notOpenMessage(result));
  fail(err instanceof Error ? err.message : String(err));
}

/** One line per answered card: when, which card, the answer, the task it rules on. */
export function formatAnsweredList(rows: AnsweredRow[]): string {
  if (rows.length === 0) return "No cards answered in that window.";
  return rows
    .map((r) => {
      const answer = [r.answer_label, r.answer_text].filter(Boolean).join(": ");
      const by = r.answered_by?.name ? ` (${r.answered_by.name})` : "";
      return `${new Date(r.resolved_at ?? 0).toISOString()}  ${r.short_id ?? r.id}  ${r.question}\n    → ${answer || "(answered)"}${by}\n    ${r.task.short_id}  ${r.task.title}${r.task.project ? `  [${r.task.project}]` : ""}`;
    })
    .join("\n");
}

/** The confidence bands a calibration readout groups answered cards into. */
const CONFIDENCE_BANDS: ReadonlyArray<[number, number]> = [[0, 49], [50, 69], [70, 79], [80, 89], [90, 99], [100, 100]];

/** The route an answer took: a card's answer that opens with neither Ship nor Drop goes back to the build, as a Revise. */
export const answeredVerdict = (r: AnsweredRow): ChangeVerdict => r.answer_verdict ?? verdictOfOption(r.answer_label) ?? "revise";

/**
 * Whether the cards' confidence can be trusted: answered cards grouped by the
 * confidence their author gave, each band with how many people answered as
 * recommended. A band whose rate sits near its confidence is calibrated.
 */
export function formatCalibration(rows: AnsweredRow[]): string {
  const scored = rows.filter((r) => typeof r.recommended?.confidence === "number");
  const unscored = rows.filter((r) => r.recommended && typeof r.recommended.confidence !== "number").length;
  if (scored.length === 0) return `No answered card carries a confidence yet${unscored ? ` (${unscored} recommended without one)` : ""}.`;
  const lines = ["confidence  cards  answered as recommended"];
  for (const [lo, hi] of CONFIDENCE_BANDS) {
    const band = scored.filter((r) => r.recommended!.confidence! >= lo && r.recommended!.confidence! <= hi);
    if (!band.length) continue;
    const agreed = band.filter((r) => answeredVerdict(r) === r.recommended!.verdict).length;
    const label = lo === hi ? `${lo}%` : `${lo}-${hi}%`;
    lines.push(`${label.padEnd(10)}  ${String(band.length).padStart(5)}  ${agreed} (${Math.round((100 * agreed) / band.length)}%)`);
  }
  const agreed = scored.filter((r) => answeredVerdict(r) === r.recommended!.verdict).length;
  const said = Math.round(scored.reduce((n, r) => n + r.recommended!.confidence!, 0) / scored.length);
  lines.push(`all         ${String(scored.length).padStart(5)}  ${agreed} (${Math.round((100 * agreed) / scored.length)}%), against ${said}% said on average`);
  if (unscored) lines.push(`${unscored} more recommended without a confidence.`);
  return lines.join("\n");
}

export interface AnsweredRow {
  id: string;
  short_id?: string;
  question: string;
  options: string[];
  answer_label?: string;
  answer_verdict?: ChangeVerdict; // the chosen option's verdict, by its route else its words (optionVerdict)
  answer_text?: string;
  answered_by?: { kind: string; name?: string };
  resolved_at?: number;
  /** The card's recommendation and its author's confidence, on cards that carry one. */
  recommended?: { verdict: ChangeVerdict; confidence?: number };
  task: { short_id: string; title: string; status: string; project?: string };
}

// `cast decide ls --answered-since`: needs no session, so a plain shell (a
// product's box reading rulings into its own agent) can page through a
// team's answers with the cursor the reply carries.
async function listAnsweredSince(deps: PublishDeps, options: any): Promise<void> {
  const since = parseAnsweredSince(String(options.answeredSince));
  if (since === null) fail(`--answered-since ${options.answeredSince}: give epoch ms, an ISO time, or 30m/24h/7d.`);
  const roster = await loadWorkspaceRoster(() => decideApi(deps, {}, "/cli/teams"));
  let ws: ReturnType<typeof resolveWorkspaceForRead>;
  try {
    ws = resolveWorkspaceForRead(roster, typeof options.team === "string" ? options.team : undefined);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (ws.kind !== "team") fail("--answered-since reads a team's cards: pass --team <name|id>.");
  const limit: number | undefined = options.limit;
  if (options.calibration) {
    // Every answer in the window, page by page on the reply's cursor.
    const rows: AnsweredRow[] = [];
    for (let cursor = since; ;) {
      const page = await decideApi(deps, { action: "ls", answered_since: cursor, team_id: ws.teamId, limit: 100 });
      const got: AnsweredRow[] = page.decisions ?? [];
      rows.push(...got);
      if (!got.length || page.cursor === undefined || page.cursor === cursor) break;
      cursor = page.cursor;
    }
    if (options.json) console.log(JSON.stringify({ decisions: rows }, null, 2));
    else console.log(formatCalibration(rows));
    return;
  }
  const result = await decideApi(deps, { action: "ls", answered_since: since, team_id: ws.teamId, limit });
  const rows: AnsweredRow[] = result.decisions ?? [];
  if (options.json) console.log(JSON.stringify({ decisions: rows, cursor: result.cursor ?? since }, null, 2));
  else console.log(formatAnsweredList(rows));
}

// A person hands a decision on: `pass --to` to one teammate, `escalate` to the
// owner's manager (else the workspace's admins). Both carry the note to them.
async function handOff(deps: PublishDeps, verb: "pass" | "escalate", target: string, options: any): Promise<void> {
  const note: string | undefined = options.note?.trim() || undefined;
  const to: string[] = options.to;
  if (verb === "pass" && to.length > 1) fail("cast decide pass gives a decision to one person: one --to.");
  if (verb === "escalate" && !note) fail('cast decide escalate needs --note: say why it goes up (--note - reads it from stdin).');
  const result = verb === "pass"
    ? await decideApi(deps, { decision_id: target, to: to[0], ...(note ? { note } : {}) }, "/cli/decide/pass-to")
    : await decideApi(deps, { decision_id: target, note }, "/cli/decide/escalate");
  if (options.json) return void console.log(JSON.stringify(result, null, 2));
  const who = verb === "pass" ? result.to?.name ?? to[0] : (result.to ?? []).join(", ");
  console.log(`${fmt.success(verb === "pass" ? "Passed:" : "Escalated:")} ${result.short_id ?? target} to ${who}${note ? ", with your note" : ""}.`);
  console.log(fmt.muted(verb === "pass" ? "  It is in their queue now, and they are told." : "  It is first in their queue now, and they are told why."));
}

// POST to /cli/decide (the ask/edit/cancel/ls verbs) or one of the
// /cli/decide/<verb> routes.
async function decideApi(deps: PublishDeps, body: Record<string, unknown>, route = "/cli/decide"): Promise<any> {
  // exitOnError false so a resolved row's summary (rides along with `error`)
  // is readable here; apiPost throws only the message.
  const { siteUrl, apiToken } = deps.getCliEndpoint();
  // show is a read: one retry on a timeout or 5xx, and a deadline short enough to say so instead of hanging.
  const read = route === "/cli/decide/show" || route === "/cli/decide/stale";
  const response = await (read ? cliFetchRead : cliFetch)(`${siteUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...body }),
  });
  const parsed = parseApiAnswer(route, response, await response.text(), { read });
  if ("failure" in parsed) fail(parsed.failure);
  const result = parsed.result;
  if (result?.error) explainResolved(new Error(String(result.error)), result);
  return result;
}

/** Post a Yes / Not now card in this session that runs `command` as the person on Yes (the `--run` ask), for a command that is theirs to start. Null outside a session. */
export async function askPersonToRun(deps: PublishDeps, ask: { question: string; command: string; on?: string }): Promise<string | null> {
  const sessionId = deps.detectCurrentSessionId();
  if (!sessionId) return null;
  const result = await decideApi(deps, {
    session_id: sessionId,
    question: ask.question,
    options: RUN_OPTIONS.map((o) => ({ ...o })),
    run: ask.command,
    ...(ask.on ? { run_on: ask.on } : {}),
    blocking: true,
    kind: "single",
  });
  return decisionHandle(result);
}

/** What posting or editing a read card started, and what the writer does next. */
function readersLine(readers: Array<{ angle: string; session: string }> | { error: string } | null, handle: string, version: number | undefined): string {
  if (!readers || "error" in readers) {
    return fmt.warning(`\nThe card waits on its readers (version ${version ?? "?"}), but they did not start: ${readers && "error" in readers ? readers.error : "unknown"}.\nStart them: cast decide check ${handle}. Nobody is asked until both pass it.`);
  }
  return fmt.muted(`\nNobody is asked yet. Two fresh readers read version ${version ?? "?"} first: ${readers.map((r) => `${r.angle} (${r.session})`).join(", ")}.\nWhen both pass, it goes to its people; when either does not, you get their findings. Either way you hear: end your turn now.`);
}

// What the human will see, printed back to the one party that can still fix a
// thin payload. Shared by ask and edit.
export function printPreview(question: string | undefined, optionList: DecideOption[], defaultOption: number | undefined, contextMd: string | undefined, reportUrl: string | undefined, reportSlug: string | undefined, pageUrls: Record<number, string | undefined> = {}, runCard = false) {
  for (let i = 0; i < optionList.length; i++) {
    const opt = optionList[i];
    const marker = defaultOption === i ? "  (your default)" : "";
    const extras = [opt.cost ? `cost: ${opt.cost}` : "", opt.risk ? `risk: ${opt.risk}` : "", opt.body_md ? `${opt.body_md.length} chars body` : "", opt.evidence?.length ? `${opt.evidence.length} evidence` : ""].filter(Boolean);
    console.log(fmt.muted(`  ${i + 1}. ${opt.label}${opt.description ? `: ${opt.description}` : ""}${marker}${extras.length ? `  [${extras.join(", ")}]` : ""}`));
    if (opt.shots?.length) console.log(fmt.muted(`     pictures: ${opt.shots.map((s) => (typeof s === "string" ? s : s.label ?? s.alt)).join(", ")}`));
    if (pageUrls[i] ?? opt.page_slug) console.log(fmt.muted(`     ${opt.shots ? "prototype" : "page"}: ${pageUrls[i] ?? opt.page_slug}`));
  }
  if (reportUrl) console.log(fmt.muted(`  report: ${reportUrl}`));
  if (contextMd) {
    const preview = contextMd.length > 400 ? `${contextMd.slice(0, 400)}…` : contextMd;
    console.log(fmt.muted("\n  ── what they will see ──"));
    for (const line of preview.split("\n")) console.log(fmt.muted(`  ${line}`));
  }
  // A decision they cannot resolve from the card costs them a session open,
  // which is the whole thing the queue exists to avoid.
  const contextChars = (contextMd ?? "").trim().length;
  // A --run card's command is its substance, and its options are fixed.
  if (runCard) return;
  // The question is the one line a person reads in a queue of dozens before
  // deciding whether to open the card, so it is read back whenever it is set.
  if (question) console.log(fmt.muted(`\n  They see this line first, alone, among dozens: "${question}"\n  Could someone busy who never saw this session read it once and answer? A built change asks "Ship <what it does for people>?"; keep the downside in the context. If it names anything this work coined (a test, a check, a run, a file), rewrite it in terms of the product and its people: cast decide edit --question.`));
  // A design card is its pictures: no page, and a few words of background at most.
  if (isDesignCard({ options: optionList as never })) {
    if (contextChars > 400) console.log(fmt.muted(`\n  Note: ${contextChars} characters of background on a card that is its designs. They see the pictures first and the words behind one button: two sentences at most.`));
    return;
  }
  if (!reportSlug) {
    console.log(
      fmt.muted(
        `\n  Note: no page. A card that waits on a person carries one they can decide from alone (${contextChars} characters of context here).\n  Read cast decide brief, build it with cast decide kit, and attach it: cast decide edit --report page.html.`
      )
    );
  }
  if (optionList.every((o) => !o.description)) {
    console.log(
      fmt.muted("  Note: no option carries a consequence. \"Label :: what happens if chosen\" is what makes a choice decidable at a glance; a built change answers Ship, No and Revise, each with a short clause.")
    );
  }
}

// `cast decide kit` prints the guide to the decision page kit; `cast decide kit
// page.html [out.html]` writes that page with the kit and codecast's colour
// tokens inline, the way the published page is served, to open before posting.
// With --serve it serves that preview over http instead, rebuilt from the file
// on every load, since the browser refuses file:// pages.
function runDecisionKit(args: string[], serve = false): void {
  const [file, out] = args;
  if (!file) {
    console.log(DECISION_KIT_GUIDE.trimEnd());
    return;
  }
  const absPath = path.resolve(file);
  if (!fs.existsSync(absPath)) fail(`No such page: ${file}`);
  const html = fs.readFileSync(absPath, "utf-8");
  if (!usesDecisionKit(html)) fail(`${file} does not ask for the kit. Put this line in its <head>:\n  ${DECISION_KIT_LINE}`);
  if (serve) {
    const server = http.createServer((req, res) => {
      if ((req.url ?? "/").split("?")[0] !== "/") { res.writeHead(404).end(); return; }
      const page = previewDecisionPage(fs.readFileSync(absPath, "utf-8"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(page);
    });
    void listenOwn(server).then((port) => console.log(`http://127.0.0.1:${port}/`), (err: Error) => fail(err.message));
    return;
  }
  const target = path.resolve(out ?? absPath.replace(/\.html?$/i, "") + ".preview.html");
  if (target === absPath) fail("The preview would overwrite the page. Name another output file.");
  fs.writeFileSync(target, previewDecisionPage(html));
  console.log(target);
}

/** What `cast decide <verb> --help` prints: each verb's usage and only the flags it reads. */
export const DECIDE_VERB_HELP: Record<string, VerbHelpSpec> = {
  ls: { usage: "cast decide ls [--mine | --stack <ds-N> | --answered-since <time>] [--json]", summary: "This session's decisions with their answers; --mine every pending one you hold; --answered-since a team's answered cards", flags: ["--mine", "--stack", "--answered-since", "--team", "--limit", "--calibration", "--session", "--json"] },
  show: { usage: "cast decide show <sd-N> [--json]", summary: "One decision with its document, ladder and answer", flags: ["--json"] },
  edit: { usage: "cast decide edit [sd-N] [--question …] [--context …] [-o … ] [--reply -]", summary: "Rewrite this session's open decision in place, keeping its spot in the queue (default: the open one); a read card is read again", flags: ["--question", "--context", "--option", "--option-body", "--option-page", "--design", "--option-route", "--report", "--public", "--doc", "--category", "--kind", "--impact", "--until", "--no-until", "--advisory", "--default", "--blocking", "--reply", "--session", "--json"] },
  cancel: { usage: "cast decide cancel [sd-N] [--note -]", summary: "Withdraw this session's open decision when it no longer applies (default: the open one); another session's, with --note saying why, and that session is told", flags: ["--note", "--session", "--json"] },
  answer: { usage: 'cast decide answer <sd-N> <n | "1,3" | "2>1>3"> [--note -] [--form k=v]', summary: "Answer a decision: as a person at a plain shell, as the holder role under a grant, or for your human at their explicit word; a Ship that merges a change is pressed on the web or the phone", flags: ["--note", "--form", "--for-human", "--json"] },
  recommend: { usage: "cast decide recommend <sd-N> <n> [--note -]", summary: "As a role on the decision's ladder, recommend an option to the people who decide", flags: ["--note", "--session", "--json"] },
  pass: { usage: "cast decide pass <sd-N> [--to <person>] [--note -]", summary: "Pass a decision up the ladder, or to a named teammate", flags: ["--to", "--note", "--session", "--json"] },
  escalate: { usage: "cast decide escalate <sd-N> --note -", summary: "Hand a decision up to the owner's manager, saying why", flags: ["--note", "--json"] },
  comment: { usage: 'cast decide comment <sd-N> "<words>"', summary: "Comment in a decision's team thread (- reads the words from stdin)", flags: ["--session"] },
  kit: { usage: "cast decide kit [page.html [out.html]] [--serve]", summary: "The decision page kit: its guide, or a page rendered the way the card serves it", flags: ["--serve"] },
  brief: { usage: "cast decide brief", summary: "The presenter brief: how to write a decision a person answers without opening the session, with this repository's addendum" },
  read: { usage: "cast decide read <sd-N> --version <n> --verdict pass|revise|stand_down --findings -", summary: "As a card's reader, record your verdict on the version you read", flags: ["--version", "--verdict", "--findings", "--session", "--json"] },
  check: { usage: "cast decide check [sd-N]", summary: "Start fresh readers on your card's current version (when they failed to start or died)", flags: ["--session", "--json"] },
  stale: { usage: "cast decide stale [--since 7d] [--user <person>] [--json]", summary: "Per day, your cards that were stale (re-asked after approval with no new reason, dismissed after they were settled elsewhere, waiting on a closed task, hidden while their run waits), with their ids", flags: ["--since", "--user", "--json"] },
};

/** Every top-level verb and alias the root knows, lazy groups included (their stubs carry the names). */
export function castCommandNames(program: Command): Set<string> {
  return new Set(program.commands.flatMap((c) => [c.name(), ...c.aliases()]));
}

export function registerDecideCommand(program: Command, deps: PublishDeps): void {
  addVerbHelp(program.command("decide"), DECIDE_VERB_HELP)
    .description(commandGroup("decide").description)
    .argument("[question]", "The decision as one plain question a busy person answers cold, in terms of the product and the people it reaches; or a subcommand: ls | show | edit | cancel | answer | recommend | pass | brief | kit | stale")
    .argument("[args...]", "subcommand arguments: a decision id (sd-N) for show, answer, recommend and pass; optional for edit and cancel")
    .option(
      "-o, --option <label>",
      'An option; repeat 1-9 times (one option is a single course the person takes or answers in their own words). "Label :: what happens if chosen" adds a description',
      (val: string, acc: string[]) => [...acc, val],
      [] as string[]
    )
    .option("--question <text>", stdinText("edit: replace the question"))
    .option("--context <text>", stdinText("Markdown context for someone who never saw this session, read on a phone that folds it after about 150px. Short labelled parts: what happened (who or what found it, when, and why it is a problem), before and after (the words or screen a person got, quoted, and the same moment after the change), how many it reaches out of how many, the main downside, and who recommends what. Every sentence carries a fact; anything more goes on the page. No ids, file paths or names this work coined"))
    .option("--report <file|slug|url>", "The decision's page, built with cast decide kit (cast decide brief says what it holds), published as its body; a slug or codecast url attaches an existing page with the access it has. Every card that waits on a person needs one: two fresh readers read the card and page before anyone is asked")
    .option("--public", "Open the card's page, and its option pages, to anyone who has the link, signed in or not. Without it a new page opens only for you, the signed-in members of the card's team (a personal card has none) and anyone it asks. For someone outside them who must see it, and nothing private on it")
    .option("--proposal <xp-N>", "The expectations proposal this decision settles: an answer opening with Apply lands it, one opening with Keep closes it, any other course leaves it open for you")
    .option("--run <command>", "Ask permission for any cast command only your person may run (a grant, a spend, a publish, a pairing, a setting on their laptop): the question says in plain words what will happen, the card asks Yes or Not now with the command only as a small terminal line at its foot, and Yes runs it as theirs; its output comes back as the answer. Never ask them to type a cast command instead")
    .option("--on <machine>", "With --run: where it runs. laptop is their own computer (from a cloud host, the laptop that manages it); or a machine's label or id. Default: this session's machine")
    .option("--card <card.json>", "A change card (cast card build) the decision is about; the queue draws it natively. Without -o the options are Ship, Revise, Drop")
    .option("--advisory", "Don't block: proceed with --default. Only when the default is cheap to undo: the answer often lands an hour later and may override you")
    .option("--default <n>", "1-based option you proceed with when --advisory (required with it)")
    .option("--blocking", "edit: turn an advisory decision into a blocking one (clears the default)")
    .option("--session <id>", "Session to attribute the decision to (default: detect current)")
    .option("--task <ct-N>", "The task this decision blocks or informs (default: the task this session is bound to)")
    .option("--no-task", "Do not bind the decision to the session's task")
    .option("--station <s>", "The task status (category or team status id) the task is held at until answered")
    .option("--stack <ds-N>", "Append to a decision stack (cast stack create); ls: list that stack's members")
    .option("--impact <n :: why>", 'How much getting this answered matters, 1-5, with a one-line why: "4 :: the release waits on it". 1 little rides on it; 3 ordinary; 5 work or money is stuck or at risk until it is answered. Orders the queue inside blocked and advisory')
    .option("--until <time :: what happens>", 'The time the card is good until and what happens without an answer: "2026-12-28 17:00 ET :: the booking lapses". Name the zone, or give a span (3h). The card shows both in its reader\'s own time; once it passes, the card stays open, says so, and you are told to update it. edit: a time alone moves the time and leaves the card in the queue')
    .option("--no-until", "edit: take the time off the card")
    .option("--category <c>", "Whose call it is. A person's alone: production|billing|data|access|external|product|limit. A role may answer under a grant: approach|scope|priority|retry|review|allocation (default review)")
    .option("--kind <k>", `single|multi|rank|form (default single)`)
    .option("--line <label>", "Ask for one line of text instead of a choice: a form with one text field (sets --kind form)")
    .option("--to <who>", "Who answers: a person's name, email or @handle in the session's workspace (repeatable; default: whoever the session reports to). pass: the one teammate it goes to", (val: string, acc: string[]) => [...acc, val], [] as string[])
    .option("--doc <file>", stdinText("Markdown document as the decision's long body (creates a decision doc)"))
    .option("--spec <file>", "JSON spec: { question, kind, category, options[{label,description,body_md,evidence,cost,risk,page,shots[{src,label}]}], today_shots, form{fields}, doc_md, task, station, stack, advisory, default, impact, impact_reason, until }")
    .option("--option-route <n=route>", "The gate edge option n takes, ship|revise|drop or a gate's key (repeatable): --option-route 1=ship. A run's gate routes the answer by it", (val: string, acc: string[]) => [...acc, val], [] as string[])
    .option(
      "--option-body <n=file>",
      "Markdown body for option n (repeatable): --option-body 2=why-b.md",
      (val: string, acc: string[]) => [...acc, val],
      [] as string[]
    )
    .option(
      "--option-page <n=file|slug|url>",
      "A page for option n (repeatable): a file publishes like --report, a slug or codecast url attaches an existing page",
      (val: string, acc: string[]) => [...acc, val],
      [] as string[]
    )
    .option(
      "--design <n=picture|page :: label>",
      'Show option n as a design (repeatable): a picture file or address (1=new.png, 1=new-phone.png :: Phone), or its clickable prototype, an html file or a published page (1=prototype.html). today=now.png is the same screen as it looks today. The card draws the designs themselves, large, each with its answer under it, and needs no --report and no more than two sentences of --context. For a choice between versions of something people see, or whether to build or ship one. Its pictures open for the people who may read the card, signed in, never for whoever holds a link; a page already published keeps the access it has. edit: an option given pictures loses its old ones; today=none takes that one off',
      (val: string, acc: string[]) => [...acc, val],
      [] as string[]
    )
    .option("--since <time>", "stale: the first day counted (epoch ms, ISO time, or 7d/24h ago; default 7d)")
    .option("--user <person>", "stale: a member of a team you administer, by name, email or @handle (default: you)")
    .option("--mine", "ls: every pending decision you hold, across sessions")
    .option("--answered-since <time>", "ls: the cards answered on a team's tasks after a time (epoch ms, ISO time, or 30m/24h/7d ago), oldest first; no session needed")
    .option("--team <name|id>", "ls --answered-since: the team (default: the active one)")
    .option("-n, --limit <n>", "ls --answered-since: rows per page (default 50, at most 100)", boundedCountOption(100))
    .option("--calibration", "ls --answered-since: whether the cards' confidence holds, every answer in the window grouped by the confidence its card gave")
    .option("--note <text>", stdinText("cancel: why another session's card no longer applies (its session is told). recommend / pass / escalate: one or two plain sentences the person needs that the card does not already say; never retell the card, never cite ids (escalate needs one). answer: your words with the pick, delivered with it"))
    .addOption(new Option("--reason <text>", stdinText("same as --note")).hideHelp())
    .option("--form <k=v>", "answer: a form field value (repeatable)", (val: string, acc: string[]) => [...acc, val], [] as string[])
    .option("--for-human", "answer: from a session, answer as your human. Only when they explicitly told you in this conversation to answer this decision, or agreed to this choice; never on your own judgment. A Ship that lands a change may be theirs alone to press: it is refused, and they answer on the card")
    .option("--json", "Machine-readable output. ls: {decisions: [...], cursor?} (every ls); show: {decision, doc, task, ladder, ...}; ask, edit, answer: the row as the server returns it")
    .option("--serve", "kit: serve the page as it will be published on a local http address, until stopped")
    .option("--reply <text>", stdinText("edit: your answer to each of the last readers' findings, handed to the next readers with the new version"))
    .option("--verdict <v>", `read: ${READER_VERDICTS.join(" | ")}`)
    .option("--findings <text>", stdinText("read: your restatement and numbered findings"))
    .option("--version <n>", "read: the card version you read (a verdict on an older version is refused)")
    .action(async (question: string | undefined, rest: string[], options: any) => {
      if (options.reason !== undefined) {
        if (options.note !== undefined) fail("--reason is the same as --note; give one");
        options.note = options.reason;
      }
      // `answer` is the one verb a person runs from a plain shell: without a
      // session the server treats the caller as the person; with one, only
      // the holder role under a grant may answer, or the session's human at
      // their explicit word (--for-human).
      // The decision page kit needs no session: it prints its guide, or writes a page as it will be served.
      if (question === "kit") return runDecisionKit(rest, !!options.serve);
      if (question === "stale") return showStale((body) => decideApi(deps, body, "/cli/decide/stale"), options).catch((err) => fail(err.message));
      if (question === "brief") return void console.log(withAddendum(presenterBrief, repoAddendum()));
      if ((question === "ls" || question === "list") && options.answeredSince !== undefined) return listAnsweredSince(deps, options);
      // A one-word lowercase "question" near a verb is a typo of the verb
      // (`cast decide shwo sd-1`), never a question a person could answer.
      if (question && !DECIDE_SUBCOMMANDS.has(question) && /^[a-z]+$/.test(question) && (options.option as string[]).length === 0) {
        const verbs = [...DECIDE_SUBCOMMANDS, "kit", "brief", "stale"];
        if (verbTypoNextStep(["decide"], verbs, question)) {
          fail(unknownVerbError("decide", question, verbs, {
            shown: ["ls", "edit", "cancel", "show", "recommend", "pass", "escalate", "answer", "comment", "read", "check", "kit", "brief", "stale"],
            bare: "or a question in quotes to ask one",
          }));
        }
      }
      const sessionId: string | null = options.session || deps.detectCurrentSessionId();
      // A person hands a decision on from a plain shell too: pass --to and escalate need no session.
      const handoff = question === "escalate" || question === "comment" || (question === "pass" && (options.to as string[]).length > 0);
      // show only reads: a trigger's precheck runs it under the daemon, outside any session.
      if (!sessionId && question !== "answer" && question !== "show" && !handoff) fail("No session detected. Run inside a codecast session or pass --session <id>.");

      const sub = question && DECIDE_SUBCOMMANDS.has(question) ? question : null;
      const spec: DecideSpec | null = options.spec ? parseDecideSpec(bodyFromArg(options.spec, "--spec")) : null;
      const rawOptions = options.option as string[];
      // LE11: a change card decides Ship, Revise or Drop unless -o says otherwise.
      const card: ChangeCard | undefined = options.card ? (() => { const r = readCardFile(options.card); return "error" in r ? fail(r.error) : r.card; })() : undefined;
      // --run: a permission ask, answered Yes or Not now; Yes runs the command (commandRun.ts).
      const runLine: string | undefined = typeof options.run === "string" ? options.run : undefined;
      if (options.on && runLine === undefined) fail("--on says where a --run command runs: pass --run with it.");
      if (runLine !== undefined) {
        const parsedRun = parseRunCommand(runLine, castCommandNames(program));
        if ("error" in parsedRun) fail(parsedRun.error);
        if (sub) fail("--run asks a new decision; to change the command, cancel the decision and ask again.");
        if (rawOptions.length || card || options.advisory || options.kind || options.line || options.spec) fail("--run sets the answers itself (Yes, Not now) and always blocks: drop -o, --card, --advisory, --kind, --line and --spec.");
      }
      // An edit cannot set these and once dropped them in silence; `pass` moves who answers and keeps the card's place.
      if (sub === "edit" && options.to?.length) fail("cast decide edit cannot change who answers. Hand the open card to one person with cast decide pass <sd-N> --to <person>; it keeps its place in the queue.");
      if (sub === "edit" && options.proposal) fail('cast decide edit cannot change --proposal: only a new ask sets it. Cancel the card (cast decide cancel <sd-N> --note "<why>") and ask again with --proposal.');
      let optionList: DecideOption[] | undefined = runLine !== undefined ? RUN_OPTIONS.map((o) => ({ ...o })) : rawOptions.length > 0 ? rawOptions.map(parseDecideOption) : spec?.options ?? (card && !sub ? CARD_DECISION_OPTIONS.map((o) => ({ ...o })) : undefined);
      // An advisory card proceeds with what the card recommends unless --default names another.
      if (card && options.advisory && !options.default && optionList) {
        const at = cardVerdictIndexes(optionList)?.[card.recommend.verdict];
        if (at !== undefined) options.default = String(at + 1);
      }
      // --line is the one-field form a person answers in a line (the morning
      // agenda, org-staffing.md S33): the label is the field's.
      const lineForm = options.line ? { fields: [{ key: "answer", label: String(options.line), type: "text" as const }] } : undefined;
      const kind: DecideKind = options.kind ?? spec?.kind ?? (lineForm ? "form" : "single");
      if (!DECIDE_KINDS.includes(kind)) fail(`--kind must be one of ${DECIDE_KINDS.join("|")}.`);
      if (kind === "form" && !optionList) optionList = [];
      if (optionList && !sub && ((kind !== "form" && optionList.length < 1) || optionList.length > 9)) {
        fail("Provide 1-9 options (-o), they map to keys 1-9 in the queue.");
      }
      for (const raw of options.optionBody as string[]) {
        const { index, file } = parseOptionBodyArg(raw);
        if (!optionList || index < 0 || index >= optionList.length) fail(`--option-body ${raw}: no option ${index + 1}.`);
        optionList[index] = { ...optionList[index], body_md: bodyFromArg(file, "--option-body") };
      }
      try { if ((options.optionRoute as string[]).length) applyOptionRoutes(optionList, options.optionRoute as string[]); } catch (err) { fail(err instanceof Error ? err.message : String(err)); }

      const contextMd: string | undefined = options.context?.trim() || spec?.context_md?.trim() || undefined;
      let terms: ReturnType<typeof resolveUntil> = {};
      try { if (!sub || sub === "edit") terms = resolveUntil(options.until, spec?.until, sub === "edit"); } catch (err) { fail(err instanceof Error ? err.message : String(err)); }

      // ── ls ──
      if (sub === "ls" || sub === "list") {
        const result = await decideApi(deps, { action: "ls", session_id: sessionId, stack: options.stack, task: typeof options.task === "string" ? options.task : undefined, mine: options.mine ? true : undefined });
        const rows: DecisionRow[] = result.decisions ?? [];
        // The same envelope as ls --answered-since, so a script reads .decisions whichever ls it ran.
        if (options.json) console.log(JSON.stringify({ decisions: rows }, null, 2));
        else console.log(formatDecisionList(rows, Date.now(), options.mine ? "No pending decisions held by you." : undefined));
        return;
      }

      // ── read: a reader's verdict on the card version it read ──
      if (sub === "read") {
        const target = rest[0];
        if (!looksLikeDecisionId(target)) fail("Usage: cast decide read <sd-N> --version <n> --verdict pass|revise|stand_down --findings -");
        if (!(READER_VERDICTS as readonly string[]).includes(options.verdict)) fail(`--verdict is one of ${READER_VERDICTS.join(", ")}.`);
        const findings: string = options.findings?.trim() ?? "";
        if (options.verdict !== "pass" && !findings) fail("A verdict other than pass says why: --findings - with your numbered findings.");
        const version = options.version !== undefined ? parseInt(options.version, 10) : undefined;
        if (version !== undefined && (isNaN(version) || version < 1)) fail("--version is the card version you read, a whole number.");
        const result = await decideApi(deps, { decision_id: target, session_id: sessionId, verdict: options.verdict, findings, ...(version !== undefined ? { version } : {}) }, "/cli/decide/read");
        if (options.json) return void console.log(JSON.stringify(result, null, 2));
        console.log(`${fmt.success("Recorded:")} ${options.verdict} on ${decisionHandle(result)} version ${result.check_version} as its ${result.recorded} reader.`);
        console.log(fmt.muted(result.passed ? "  Both readers passed it: it is with its people now. You are done; end." : "  The writer hears when both readers are in. You are done; end."));
        return;
      }

      // ── show / recommend / answer: the race verbs, by sd-N ──
      if (sub === "show" || sub === "recommend" || sub === "pass" || sub === "escalate" || sub === "answer" || sub === "comment") {
        const target = rest[0];
        if (target && !looksLikeDecisionId(target)) fail(wrongKindIdError(target, DECISION_ID));
        if (!looksLikeDecisionId(target)) fail(`Usage: cast decide ${sub} <sd-N> ${sub === "recommend" ? "<n> [--note -]" : sub === "pass" ? "[--to <person>] [--note -]" : sub === "escalate" ? "--note -" : sub === "answer" ? '<n | "1,3" | "2>1>3" | --form k=v>' : sub === "comment" ? '"<words>"' : ""}`.trim());
        if (handoff) return sub === "comment" ? commentOnDecision((body, route) => decideApi(deps, body, route), target, rest.slice(1), options, sessionId) : handOff(deps, sub as "pass" | "escalate", target, options);
        if (sub === "show") {
          const result = await decideApi(deps, { decision_id: target }, "/cli/decide/show");
          if (options.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          const d: DecisionRow & { checks?: Array<{ angle: string; verdict: string; findings: string }> } = result.decision;
          console.log(formatDecisionList([d]));
          const asked = (result.asked_users ?? []).map((u: { name: string }) => u.name).join(", ");
          if (asked) console.log(`  ${d.status === "pending" || d.status === "checking" ? "asks" : "asked"}: ${asked}`);
          if (d.read && d.status === "checking") for (const c of d.checks ?? []) {
            console.log(fmt.muted(`  ── ${c.angle} reader: ${c.verdict} ──`));
            for (const line of (c.findings || "(no findings)").split("\n")) console.log(fmt.muted(`  ${line}`));
          }
          if (d.context_md?.trim()) for (const line of d.context_md.trim().split("\n")) console.log(`  ${line}`);
          if (result.decision.asked_in) console.log(fmt.muted(`  asked in session ${result.decision.asked_in}: only it can edit this card${result.decision.yours && d.status === "pending" ? `; any of your sessions can withdraw it: cast decide cancel ${d.short_id} --note "<why>"` : ""}`));
          if (result.task) console.log(fmt.muted(`  task: ${result.task.short_id} ${result.task.title} (${result.task.status})`));
          if (result.stack) console.log(fmt.muted(`  stack: ${result.stack.short_id} ${result.stack.title}`));
          if (result.holder_role) console.log(fmt.muted(`  holder: role ${result.holder_role.name} (@${result.holder_role.handle}) under a grant`));
          for (const hop of result.ladder ?? []) {
            const who = hop.role ? `${hop.role.name} (@${hop.role.handle})` : hop.role_id;
            const note = hop.note ? `: ${hop.note}` : "";
            const what = hop.recommendation !== undefined ? `recommends ${hop.recommendation + 1}${note}` : hop.passed_at ? `passed it up${note}` : hop.note ?? "no recommendation yet";
            console.log(fmt.muted(`  ladder: ${who}: ${what}`));
          }
          if (result.doc?.content) {
            console.log(fmt.muted("\n  ── document ──"));
            for (const line of String(result.doc.content).split("\n")) console.log(fmt.muted(`  ${line}`));
          }
          for (const s of d.today_shots ?? []) console.log(fmt.muted(`  today: ${s.label ?? s.alt} ${s.src}`));
          for (let i = 0; i < d.options.length; i++) {
            const o = d.options[i];
            if (!o.body_md && !o.evidence?.length && !o.cost && !o.risk && !o.page_url && !o.shots?.length) continue;
            console.log(fmt.muted(`\n  ── option ${i + 1}: ${o.label} ──`));
            if (o.page_url) console.log(fmt.muted(`  ${o.shots ? "prototype" : "page"}: ${o.page_url}`));
            for (const s of (o.shots ?? []) as DesignShot[]) console.log(fmt.muted(`  picture: ${s.label ?? s.alt} ${s.src}`));
            if (o.cost) console.log(fmt.muted(`  cost: ${o.cost}`));
            if (o.risk) console.log(fmt.muted(`  risk: ${o.risk}`));
            for (const e of o.evidence ?? []) console.log(fmt.muted(`  evidence: ${e.label} ${e.url}`));
            if (o.body_md) for (const line of o.body_md.split("\n")) console.log(fmt.muted(`  ${line}`));
          }
          return;
        }
        // recommend and pass both hand the same card up to its people; a
        // pass carries only the role's note.
        if (sub === "recommend" || sub === "pass") {
          const n = sub === "recommend" ? parseInt(rest[1] ?? "", 10) : undefined;
          if (n !== undefined && (isNaN(n) || n < 1 || n > 9)) fail("Usage: cast decide recommend <sd-N> <n> [--note -]");
          const result = await decideApi(deps, { decision_id: target, session_id: sessionId, ...(n !== undefined ? { recommendation: n - 1 } : {}), note: options.note?.trim() || undefined }, "/cli/decide/recommend");
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else {
            const as = result.role?.name ?? "your role";
            console.log(n !== undefined
              ? `${fmt.success("Recommended:")} option ${n} on ${decisionHandle(result)} as ${as}.`
              : `${fmt.success("Passed up:")} ${decisionHandle(result)} as ${as}${options.note?.trim() ? ", with your note" : ""}.`);
            if (result.late && n !== undefined) console.log(fmt.muted("  Past the 5 minute hop deadline; the recommendation still lands on the card."));
            console.log(fmt.muted("  The card is in its people's queue now; they decide. If your role holds a grant for this category here, answer instead: cast decide answer."));
          }
          return;
        }
        // answer: the kind decides how the argument is read.
        const shown = await decideApi(deps, { decision_id: target }, "/cli/decide/show");
        const row: DecisionRow = shown.decision;
        let parsed: { answer_index?: number; answer_json?: any };
        try {
          parsed = parseAnswerSpec(row.kind ?? "single", rest[1], options.form as string[], row.options.length, row.form?.fields ?? []);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
        // No session means a person at a plain shell: omit the key rather
        // than send null, which the route's validator refuses.
        if (options.forHuman && !sessionId) fail("--for-human answers from a session for its human; at a plain shell you are the person, so drop it.");
        const words = options.note?.trim();
        const result = await decideApi(deps, { decision_id: target, ...(sessionId ? { session_id: sessionId } : {}), ...(options.forHuman ? { for_human: true } : {}), ...parsed, ...(words ? { answer_text: words } : {}) }, "/cli/decide/answer");
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else if (result.already_resolved) console.log(fmt.muted(`${decisionHandle(result)} was already resolved; the first answer stands.`));
        else {
          console.log(`${fmt.success("Answered:")} ${decisionHandle(result)} → ${result.answer_label ?? "recorded"} (as ${result.answered_by?.kind === "role" ? "the holder role under a grant" : result.answered_by?.via ? "your human, at their word" : "a person"}).`);
          if (result.resumed_run) console.log(fmt.muted("  The paused run takes this answer and resumes."));
          else if (result.delivered !== false) console.log(fmt.muted("  The answer is delivered to the asking session as a message."));
        }
        return;
      }

      // Every remaining verb acts on this session's own decisions.
      if (!sessionId) fail("No session detected. Run inside a codecast session or pass --session <id>.");
      const published: Array<{ slug?: string; url?: string; card_only?: boolean }> = [];
      const publishPage = async (file: string) => {
        const page = await publishReport(deps, file, sessionId, !!options.public);
        published.push(page);
        return page;
      };
      const pageAccess = (result: { open_pages?: string[] }, given: Array<string | undefined>) => {
        const { open, shut } = attachedPages(result, given, published);
        return pageAccessLine(published, !!options.public, open, shut);
      };

      const designArgs = options.design as string[];
      const putDesigns = (list: DecideOption[], today?: ShotRef[]) => attachDesigns(list, designArgs, today, shotUploader(deps), publishPage).catch((err) => fail(err instanceof Error ? err.message : String(err)));
      // ── edit / cancel: resolve the target first ──
      if (sub) {
        const explicitId = rest[0];
        if (explicitId && !looksLikeDecisionId(explicitId)) {
          fail(wrongKindIdError(explicitId, DECISION_ID));
        }
        let target = explicitId;
        if (!target) {
          const listed = await decideApi(deps, { action: "ls", session_id: sessionId });
          const picked = pickDecisionTarget(listed.decisions ?? [], undefined);
          if ("error" in picked) fail(picked.error);
          target = picked.id;
        }

        if (sub === "check") {
          const readers = await startReaders((body, route) => decideApi(deps, body, route), target, sessionId).catch((err) => fail(`Could not start the readers: ${err instanceof Error ? err.message : err}`));
          if (options.json) return void console.log(JSON.stringify({ decision: target, readers }, null, 2));
          console.log(`${fmt.success("Readers started:")} ${readers.map((r) => `${r.angle} ${r.session}`).join(", ")} on ${target}.`);
          console.log(fmt.muted("  Nobody is asked until both pass it. You hear when both are in: end your turn."));
          return;
        }

        if (sub === "cancel" || sub === "rm" || sub === "withdraw") {
          const reason: string | undefined = options.note?.trim() || undefined;
          const result = await decideApi(deps, { action: "cancel", session_id: sessionId, decision_id: target, ...(reason ? { reason } : {}) });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else console.log(`${fmt.success("Decision withdrawn:")} ${target}. It leaves the queue; the conversation shows it as withdrawn.`);
          return;
        }

        // edit: every ask field (the-line.md L10), each passed only when given.
        const changes: Record<string, unknown> = {};
        if (options.question) changes.question = options.question;
        if (typeof options.reply === "string" && options.reply.trim()) changes.check_reply = options.reply.trim();
        let pageUrls: Record<number, string | undefined> = {};
        // Designs attach by option number, so an edit that names only them starts from the card's options as they stand.
        if (!optionList && designArgs.length) optionList = ((await decideApi(deps, { decision_id: target }, "/cli/decide/show")).decision.options as DecideOption[]).map(({ page_url: _url, ...o }) => o);
        if (optionList) {
          pageUrls = await attachOptionPages(optionList, options.optionPage as string[], publishPage).catch((err) => fail(err instanceof Error ? err.message : String(err)));
          const designs = await putDesigns(optionList, spec?.today_shots);
          Object.assign(pageUrls, designs.urls);
          if (designs.today_shots) changes.today_shots = designs.today_shots;
          changes.options = optionList;
        } else if ((options.optionPage as string[]).length > 0) {
          fail("--option-page needs the option list: pass every -o (or --spec) with it, pages attach by option number.");
        }
        if (contextMd !== undefined) changes.context_md = contextMd;
        if (options.kind ?? spec?.kind ?? lineForm) changes.kind = kind;
        if (lineForm ?? spec?.form) changes.form = lineForm ?? spec?.form;
        if (options.doc ?? spec?.doc_md) changes.doc_md = options.doc ? bodyFromArg(options.doc, "--doc") : spec?.doc_md;
        if (typeof options.task === "string" || spec?.task) changes.task = typeof options.task === "string" ? options.task : spec?.task;
        if (options.station ?? spec?.station) changes.station = options.station ?? spec?.station;
        if (options.stack ?? spec?.stack) changes.stack = options.stack ?? spec?.stack;
        if (options.category ?? spec?.category) {
          const badCategory = invalidCategory(options.category ?? spec?.category);
          if (badCategory) fail(badCategory);
          changes.category = options.category ?? spec?.category;
        }
        Object.assign(changes, resolveImpact(options.impact, spec), terms);
        if (options.report) {
          const report = await publishPage(options.report);
          changes.report_slug = report.slug;
          changes.report_url = report.url;
        }
        if (card) changes.card = card;
        if (options.blocking && options.advisory) fail("--blocking and --advisory contradict each other.");
        if (options.blocking) {
          changes.blocking = true;
          changes.clear_default = true;
        } else if (options.advisory) {
          changes.blocking = false;
          changes.default_option = resolveDefault(options, optionList?.length);
        } else if (options.default) {
          fail("--default only makes sense with --advisory (a blocking ask has no default).");
        }
        const { report_url: reportUrl, ...payload } = changes as any;
        if (Object.keys(payload).length === 0) {
          fail("Nothing to change. Pass --question, -o, --context, --report, --card, --doc, --kind, --task, --station, --stack, --category, --impact, --until, --option-page, --design, --advisory --default <n>, or --blocking.");
        }
        const result = await decideApi(deps, { action: "edit", session_id: sessionId, decision_id: target, check: true, ...payload });
        const access = pageAccess(result, [payload.report_slug, ...(optionList ?? []).map((o) => o.page_slug)]);
        // A read card that changed is a new version, and one given its page now gets its first read: this CLI starts the readers.
        const readers = result.reread ? await startReaders((body, route) => decideApi(deps, body, route), target, sessionId).catch((err) => ({ error: err instanceof Error ? err.message : String(err) })) : null;
        if (options.json) {
          console.log(JSON.stringify({ ...result, ...(reportUrl ? { report_url: reportUrl } : {}), ...(readers ? { readers } : {}) }, null, 2));
          return;
        }
        console.log(`${fmt.success("Decision updated:")} ${target}`);
        if (access) console.log(fmt.muted(access));
        console.log(fmt.muted(`  changed: ${Object.keys(payload).filter((k) => k !== "clear_default").join(", ")}`));
        if (terms.until) console.log(fmt.muted(`  good until ${untilTime(terms.until.at)}`));
        if (result.task) console.log(fmt.muted(`  task: ${result.task.short_id} held at ${result.task.station}`));
      if (result.proposal) console.log(fmt.muted(`  proposal: ${result.proposal}${result.replaced ? ` (its earlier decision ${result.replaced} is withdrawn)` : ""}`));
        if (result.stack) console.log(fmt.muted(`  stack: ${result.stack.short_id}`));
        if (optionList || contextMd !== undefined) {
          printPreview(options.question, optionList ?? [], payload.default_option, contextMd, reportUrl, payload.report_slug ?? "kept", pageUrls);
        }
        if (result.reread) {
          console.log(readersLine(readers, target, result.check_version));
          return;
        }
        console.log(fmt.muted("The card in the conversation and the queue now show the new text. Do not restate it in prose."));
        return;
      }

      // ── ask ──
      question = question ?? spec?.question ?? card?.cause.title;
      if (!question) fail('Usage: cast decide "<question>" -o … -o … --context …, or: ls | show | edit [id] | cancel [id] | recommend | answer');
      if (!optionList) fail("Provide 1-9 options (-o), they map to keys 1-9 in the queue.");
      const docMd: string | undefined = options.doc ? bodyFromArg(options.doc, "--doc") : spec?.doc_md;
      // A design card is decided by looking: its pictures are the reasoning, so it may come bare.
      const designed = designArgs.length > 0 || optionList.some((o) => o.shots);
      if (!contextMd && !options.report && !docMd && !card && runLine === undefined && !designed) {
        fail("A bare question is not decidable. Pass --context (or --report, --doc or --card) with the reasoning and the tradeoff, or --design with what it looks like.");
      }
      if (options.blocking) fail("--blocking is for `cast decide edit`; a new decision blocks unless you pass --advisory.");
      if (spec?.advisory && !options.advisory) {
        options.advisory = true;
        options.default = options.default ?? (spec.default !== undefined ? String(spec.default) : undefined);
      }
      const defaultOption = resolveDefault(options, optionList.length);
      // --task defaults to the task this session is bound to (D3); --no-task
      // opts out. A spec's task is used when no flag was passed.
      const task: string | undefined =
        options.task === false ? undefined : typeof options.task === "string" ? options.task : spec?.task ?? readTaskPulseFor(sessionId)?.task;
      const category: string | undefined = options.category ?? spec?.category;
      const badCategory = invalidCategory(category);
      if (badCategory) fail(badCategory);

      // Publish the report first (existing artifact pipeline) so the decision
      // row carries only the slug.
      let reportSlug: string | undefined;
      let reportUrl: string | undefined;
      if (options.report) {
        const report = await publishPage(options.report);
        reportSlug = report.slug;
        reportUrl = report.url;
      }
      // Option pages (the-line.md L6): one publish per option, same path.
      const pageUrls = await attachOptionPages(optionList, options.optionPage as string[], publishPage).catch((err) => fail(err instanceof Error ? err.message : String(err)));
      const designs = await putDesigns(optionList, spec?.today_shots);
      Object.assign(pageUrls, designs.urls);

      const result = await decideApi(deps, {
        session_id: sessionId,
        question,
        options: optionList,
        context_md: contextMd,
        report_slug: reportSlug,
        ...(designs.today_shots?.length ? { today_shots: designs.today_shots } : {}),
        ...(card ? { card } : {}),
        ...(runLine !== undefined ? { run: runLine, ...(options.on ? { run_on: String(options.on) } : {}) } : {}),
        blocking: !options.advisory,
        default_option: defaultOption,
        kind,
        category,
        ...resolveImpact(options.impact, spec),
        ...terms,
        doc_md: docMd,
        form: lineForm ?? spec?.form,
        task,
        station: options.station ?? spec?.station,
        stack: options.stack ?? spec?.stack,
        ...(options.to?.length ? { to: options.to } : {}),
        ...(options.proposal ? { proposal: options.proposal } : {}),
        // A card with a page is read by two fresh readers before anyone is asked; this CLI starts them below.
        ...(cardNeedsReaders({ report_slug: reportSlug, run: runLine !== undefined }) ? { check: true } : {}),
      });
      const readers = result.checking ? await startReaders((body, route) => decideApi(deps, body, route), decisionHandle(result), sessionId).catch((err) => ({ error: err instanceof Error ? err.message : String(err) })) : null;

      if (options.json) {
        console.log(JSON.stringify({ ...result, ...(readers ? { readers } : {}), report_slug: reportSlug, report_url: reportUrl, option_pages: optionList.map((o, i) => (o.page_slug ? { index: i, slug: o.page_slug, url: pageUrls[i] } : null)).filter(Boolean) }, null, 2));
        return;
      }

      console.log(`${fmt.success(result.updated ? "Decision updated:" : "Decision posted:")} ${question}`);
      // The short id is the handle for edit/cancel/answer; the web renders
      // the row as a card keyed by the id, so both appear in the transcript.
      console.log(fmt.muted(`  id: ${decisionHandle(result)}`));
      // Asked again, the card may keep a sentence and a move this ask did not send.
      if (terms.until) console.log(fmt.muted(`  ${result.updated ? `good until ${untilTime(terms.until.at)}` : describeUntil(terms.until)}`));
      if (result.category) {
        console.log(fmt.muted(`  category: ${result.category}${category && category !== result.category ? ` (proposed ${category})` : ""}`));
      }
      if (result.task) console.log(fmt.muted(`  task: ${result.task.short_id} held at ${result.task.station}`));
      if (result.stack) console.log(fmt.muted(`  stack: ${result.stack.short_id}`));
      if (result.holder?.kind === "role") console.log(fmt.muted(`  holder: a role under a grant may answer this before a person does`));
      const ladder: Array<{ role_id: string; skipped?: string; woken: boolean }> = result.ladder ?? [];
      if (ladder.length) {
        console.log(fmt.muted(`  ladder: ${ladder.length} role${ladder.length === 1 ? "" : "s"} (${ladder.filter((h) => h.woken).length} woken${ladder.some((h) => h.skipped) ? `, ${ladder.filter((h) => h.skipped).length} skipped` : ""}); people: ${result.people ?? 1}`));
      }
      printPreview(question, optionList, defaultOption, contextMd, reportUrl, reportSlug, pageUrls, runLine !== undefined);
      const access = pageAccess(result, [reportSlug, ...optionList.map((o) => o.page_slug)]);
      if (access) console.log(fmt.muted(access));

      if (runLine !== undefined) {
        const parsed = parseRunCommand(runLine);
        if ("argv" in parsed) console.log(fmt.muted(`  runs: ${commandLine(parsed.argv)}${options.on ? ` on ${options.on}` : ""}`));
        console.log(fmt.muted(`\nThe card asks your question with Yes and Not now. Do not run it yourself and do not paste it for them: end your turn. Yes runs it ${options.on ? `on ${options.on}` : "on this machine"} as theirs, and the answer arrives with its output.`));
        return;
      }
      if (result.checking) console.log(readersLine(readers, decisionHandle(result), result.check_version));
      else console.log(fmt.muted("\nThis renders as a card in the conversation and in their queue. Do not repeat the question, options, or reasoning in prose."));
      console.log(fmt.muted("If the facts change: cast decide edit, never a second decision. If it no longer applies: cast decide cancel."));

      // Earlier asks still open in this session: only the poster can tell
      // which ones the work has moved past, so say them here, at the moment
      // it is thinking about its decisions anyway.
      const otherOpen: Array<{ id: string; short_id?: string; question: string; created_at: number; messages_since?: number }> = result.other_open ?? [];
      if (otherOpen.length > 0) {
        console.log(fmt.muted(`\nStill open from this session (${otherOpen.length} earlier):`));
        for (const o of otherOpen) {
          const drift = o.messages_since !== undefined ? `, ${o.messages_since} message${o.messages_since === 1 ? "" : "s"} since` : "";
          console.log(fmt.muted(`  ${decisionHandle(o)}  ${o.question}  (asked ${formatAge(Date.now() - o.created_at)}${drift})`));
        }
        console.log(fmt.muted("If the work has moved past any of these, withdraw them: cast decide cancel <id>."));
      }
      if (options.advisory) {
        console.log(fmt.muted("Advisory: continue with your default. The human's answer arrives as a message and may override you."));
      } else {
        console.log(fmt.muted("Blocking: end your turn now. The answer arrives as a user message."));
      }
    });
}
