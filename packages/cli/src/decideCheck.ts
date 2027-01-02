// The independent read of a decision card (convex decisionReaders.readVerdictCore).
//
// A card a session posts with a page waits in `checking` until two fresh
// reader sessions have passed its current version: the cold reader sees only
// the card and its page, as the person will; the record reader checks the
// claims against the record and whether a person is needed at all. `cast
// decide` starts them here right after it posts or edits the card, nested
// under the asking session, and returns without waiting. Each reader ends
// with `cast decide read`. The asker is told once a round is complete: the
// card reached its people, or the findings to fix before it can.
import { spawn } from "./proc.js";
import { castArgv } from "./ciPoolHost.js";
import { readFileLines } from "./codeAnchorLocal.js";
import { repoRootOf } from "./reviewCommand.js";
import { PRESENTER_ADDENDUM, READER_ANGLES, readerBrief, type CardToRead, type ReaderAngle } from "@codecast/shared/contracts/cardReaderBrief";

export const READER_VERDICTS = ["pass", "revise", "stand_down"] as const;

/** The repository's presenter addendum, or null when it has none: main's copy, since a checkout can be weeks behind it, else the checkout's own. */
export function repoAddendum(cwd: string = process.cwd()): string | null {
  const root = repoRootOf(cwd);
  if (!root) return null;
  const lines = readFileLines(root, PRESENTER_ADDENDUM, "origin/HEAD") ?? readFileLines(root, PRESENTER_ADDENDUM);
  return lines?.join("\n").trim() || null;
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

/** A card as its readers are handed it, from what `/cli/decide/show` returns. */
export function cardToRead(shown: any, decisionId: string): CardToRead {
  const d = shown.decision;
  return {
    handle: d.short_id ?? decisionId,
    version: d.read?.version ?? 1,
    question: d.question,
    kind: d.kind,
    form: d.form,
    report_url: d.report_url,
    pages: d.reader_pages,
    task: shown.task?.short_id,
    asked_in: d.asked_in,
    recipients: d.recipients,
    prior_checks: d.prior_checks,
    check_reply: d.check_reply,
  };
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
  const card = cardToRead(shown, decisionId);
  const out = await runCast(["spawn", "--subagent", sessionId, "--card-reader", "--json", "--", "-", "-"], readersSpawnInput(card, repoAddendum(cwd)));
  const readers = readersFromRoster(out);
  await api({ decision_id: card.handle, session_id: sessionId, version: card.version, readers }, "/cli/decide/readers");
  return readers;
}
