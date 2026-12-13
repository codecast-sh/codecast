// The independent read of a decision card (convex sessionDecisions.readVerdictCore).
//
// A card a session posts with a page waits in `checking` until two fresh
// reader sessions have passed its current version: the cold reader sees only
// the card and its page, as the person will; the record reader checks the
// claims against the record and whether a person is needed at all. `cast
// decide` starts them here right after it posts or edits the card, nested
// under the asking session, and returns without waiting. Each reader ends
// with `cast decide read`. The asker is told once a round is complete: the
// card reached its people, or the findings to fix before it can.
import * as fs from "fs";
import * as path from "path";
import { spawn } from "./proc.js";
import coldBrief from "./workflow/readers/cold.md" with { type: "text" };
import recordBrief from "./workflow/readers/record.md" with { type: "text" };
import { castArgv } from "./ciPoolHost.js";
import { repoRootOf } from "./reviewCommand.js";

/** The readers, in the order their briefs are spawned; the server holds the same list (READER_ANGLES). */
export const READER_ANGLES = ["cold", "record"] as const;
export type ReaderAngle = (typeof READER_ANGLES)[number];
export const READER_VERDICTS = ["pass", "revise", "stand_down"] as const;
const BRIEFS: Record<ReaderAngle, string> = { cold: coldBrief, record: recordBrief };

/** Where a repository keeps what its presenters and readers add to codecast's briefs: who owns which call, how its record is read. */
export const PRESENTER_ADDENDUM = ".codecast/presenter.md";

/** The repository's presenter addendum for a checkout, or null when it has none. */
export function repoAddendum(cwd: string = process.cwd()): string | null {
  const root = repoRootOf(cwd);
  if (!root) return null;
  const file = path.join(root, PRESENTER_ADDENDUM);
  try {
    const text = fs.readFileSync(file, "utf-8").trim();
    return text || null;
  } catch {
    return null;
  }
}

/** A brief with the repository's addendum after it, as `cast decide brief` prints it and every reader reads it. */
export function withAddendum(brief: string, addendum: string | null): string {
  return addendum ? `${brief.trim()}\n\n# This team's addendum (${PRESENTER_ADDENDUM})\n\n${addendum.trim()}` : brief.trim();
}

/** What a reader is handed about the card besides its brief: which card and version, and the round before. */
export interface CardToRead {
  handle: string;
  version: number;
  question: string;
  report_url?: string;
  task?: string;
  asked_in?: string;
  prior_checks?: Array<{ angle: string; verdict: string; findings: string; version: number }>;
  check_reply?: string;
}

/** One reader's whole prompt: the card, the last round when there was one, the angle's brief, the addendum, the verdict command. */
export function readerBrief(angle: ReaderAngle, card: CardToRead, addendum: string | null): string {
  const facts = [
    `# The card`,
    ``,
    `Card ${card.handle}, version ${card.version}: "${card.question}"`,
    card.report_url ? `Its page: ${card.report_url}` : `It has no page. That alone is a finding: a card that waits on a person carries one.`,
    // The cold reader sees only what the person will; where the card came from is the record reader's to open.
    ...(angle === "record" ? [card.task ? `Its task: ${card.task}` : "", card.asked_in ? `Asked from session ${card.asked_in}.` : ""].filter(Boolean) : []),
  ];
  const mine = (card.prior_checks ?? []).filter((c) => c.angle === angle);
  const before = mine.length || card.check_reply
    ? [
        ``,
        `# The round before`,
        ``,
        `Readers read version ${mine[0]?.version ?? card.version - 1} before you. Check that each finding below was fixed, or that the answer to it holds against what you can see. A finding the writer answered with words but not a fix stands unless the answer is right.`,
        ...mine.map((c) => `\n## ${c.angle} reader said ${c.verdict}\n${c.findings || "(no findings written)"}`),
        ...(card.check_reply ? [`\n## The writer's answer\n${card.check_reply}`] : []),
      ]
    : [];
  const verdict = [
    ``,
    `# Recording your verdict`,
    ``,
    `cast decide read ${card.handle} --version ${card.version} --verdict pass|revise|stand_down --findings - <<'EOF'`,
    `<your restatement, then numbered findings>`,
    `EOF`,
  ];
  return [...facts, ...before, ``, withAddendum(BRIEFS[angle], addendum), ...verdict].join("\n").replace(/^---$/gm, "- - -");
}

/** The stdin `cast spawn --subagent -- - -` reads: one brief per reader, split on lines holding only `---`. */
export function readersSpawnInput(card: CardToRead, addendum: string | null): string {
  return READER_ANGLES.map((a) => readerBrief(a, card, addendum)).join("\n---\n");
}

/** The roster `cast spawn --json` prints, matched to the readers by the order their briefs went in. */
export function readersFromRoster(out: string): Array<{ angle: ReaderAngle; session: string }> {
  const parsed = JSON.parse(out.slice(out.indexOf("{")));
  const sessions: Array<{ short_id?: string; conversation_id?: string }> = parsed.sessions ?? [];
  if (sessions.length !== READER_ANGLES.length) throw new Error(`expected ${READER_ANGLES.length} reader sessions, got ${sessions.length}`);
  return READER_ANGLES.map((angle, i) => {
    const session = sessions[i].short_id ?? sessions[i].conversation_id;
    if (!session) throw new Error("a reader session came back without an id");
    return { angle, session };
  });
}

/** Run this same cast with `args`, `input` on stdin; resolves with stdout, rejects with stderr. */
function runCast(args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const [bin, ...pre] = castArgv();
    const child = spawn(bin, [...pre, ...args], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `cast ${args[0]} exited ${code}`))));
    child.stdin.end(input);
  });
}

type Api = (body: Record<string, unknown>, route?: string) => Promise<any>;

/**
 * Start the two readers on a card's current version, nested under the asking session, and register them with the
 * server, which accepts verdicts only from them. Returns the reader sessions. Throws with what failed; the card stays
 * with its readers, and `cast decide check <card>` starts them again.
 */
export async function startReaders(api: Api, decisionId: string, sessionId: string, cwd: string = process.cwd()): Promise<Array<{ angle: ReaderAngle; session: string }>> {
  const shown = await api({ decision_id: decisionId }, "/cli/decide/show");
  const d = shown.decision;
  if (d.status !== "checking") throw new Error(`${d.short_id ?? decisionId} is ${d.status}, not waiting on readers`);
  const card: CardToRead = {
    handle: d.short_id ?? decisionId,
    version: d.read?.version ?? 1,
    question: d.question,
    report_url: d.report_url,
    task: shown.task?.short_id,
    asked_in: d.asked_in,
    prior_checks: d.prior_checks,
    check_reply: d.check_reply,
  };
  const out = await runCast(["spawn", "--subagent", sessionId, "--json", "--", "-", "-"], readersSpawnInput(card, repoAddendum(cwd)));
  const readers = readersFromRoster(out);
  await api({ decision_id: card.handle, session_id: sessionId, version: card.version, readers }, "/cli/decide/readers");
  return readers;
}
