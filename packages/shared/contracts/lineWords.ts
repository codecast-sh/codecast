// What the line's engine leaves on a problem when a run stops, in the words a
// person reads (learning-loop.md LL6: plain words, never the engine's). The
// runner writes these (cli/src/workflow/runner.ts taskStopCard); the web reads
// comments written before they existed through lineCommentWords, so old and new
// say the same thing.
import { groundedNoteWords } from "./goalsBrief";
import { LOAD_SHED } from "./convexErrors";

const stepWords = (id: string) => id.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** A station finished (or failed) and the graph had no route after it: "Prove finished, and the flow had no next step for it. The problem is open again." */
export function deadEndWords(step: string, outcome?: string | null): string {
  return `${step} ${outcome && /^fail/i.test(outcome) ? "failed" : "finished"}, and the flow had no next step for it. The problem is open again.`;
}

/** A run that failed for another reason: its reason, then where the problem is. */
export const runFailedWords = (reason: string): string => `The run stopped: ${reason.replace(/\.$/, "")}. The problem is open again.`;

/** A station that ran as many rounds as the line allows. */
export const roundsOutWords = (step: string): string => `${step} ran the most rounds this flow allows. The problem waits in review, marked blocked.`;

/** A session that handed the problem back. */
export const handedBackWords = (step: string, handoff: string): string =>
  `${step} handed the problem back: ${handoff === "needs_context" ? "it needs more context" : "it is blocked"}. The problem waits in review.`;

/** The runner's kill note: "hand jx79c63 killed after 47m at dissolve (it showed no work for 30m)" or "… (it ran 240m,
 *  its station's limit)"; notes from before the parenthesis end at the station's id. Groups: the minutes it ran, the
 *  station's id, and the quiet window when it was killed for showing no work. */
export const HAND_KILLED = /^hand \S+ killed after (\d+)\s*m(?:in)?(?: at ([^\s:(]+))?(?:\W+it showed no work for (\d+)m)?/;

/** A kill note the runner closes with HELD_UNCHANGED_NOTE: the station held a change its session left as it was and
 *  did not dispute (cli/src/workflow/subjectHold.ts), and the session never took the turn it waited for. */
export const HELD_UNCHANGED_NOTE = "; held unchanged: the change stayed as it was when the findings went, and its session neither changed it nor said on the task why it should be checked as it is";
export const HELD_UNCHANGED = /; held unchanged:/;

/** A held station whose session never came back: "Fix findings waited 31 minutes on a change its session left as it
 *  was and did not dispute, and was stopped. The problem is open again." */
export const heldWords = (step: string, minutes: string): string =>
  `${step} waited ${minutes} minutes on a change its session left as it was and did not dispute, and was stopped. The problem is open again.`;

/** A station whose session ran past its time, or showed no work for a while, and was stopped: "Dissolve ran out of
 *  time after 30 minutes and was stopped. The problem is open again." */
export const timedOutWords = (step: string, minutes: string, quietMinutes?: string): string =>
  quietMinutes
    ? `${step} showed no work for ${quietMinutes} minutes and was stopped. The problem is open again.`
    : `${step} ran out of time after ${minutes} minutes and was stopped. The problem is open again.`;

/**
 * How a run died when its machine failed it rather than its work (ct-106765), read from the runner's own words
 * (cli/src/workflow/runner.ts, runFailure.ts resumeRefused, convex workflow_runs.failStrandedPendingRuns):
 *   - `signed_out`: a hand stopped on an auth error before doing the work (its machine's account is signed out);
 *   - `no_work`: a hand killed for showing no work (it hung);
 *   - `no_start`: a hand that never started, never ran a turn, or whose start failed on the backend's contention or
 *     transport (a cap or a refusal is a decision, not the machine's);
 *   - `no_runner`: a run its machine took and no runner ever claimed;
 *   - `checkout_gone`: a resume refused because the checkout the run ran from is gone.
 * A fan-out's reason holds one line per failed branch ("Critique: correctness: hand jx78d4p at c_correctness stopped
 * on an auth error before doing the work"); it is the machine's only when every line is. A station's time limit, a
 * person's stop, a cancel and every verdict are the run's own. `station`: the station the first line names, if any.
 */
export type MachineDeathKind = "signed_out" | "no_work" | "no_start" | "no_runner" | "checkout_gone" | "machine_gone";
export type MachineDeath = { kind: MachineDeathKind; station: string | null };

/** A start the backend refused for contention, transport or its load (convexErrors LOAD_SHED, which the runner resends
 *  on), which a second start gets past. */
const PASSING_START_FAILURE = new RegExp(String.raw`^$|Documents read from or written to the "?\w+"? table changed while this mutation was being run|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|timed out|\b50[234]\b|Server Error|Service Unavailable|Bad Gateway|${LOAD_SHED.source}`, "i");

const MACHINE_DEATHS: ReadonlyArray<readonly [MachineDeathKind, RegExp]> = [
  ["signed_out", /\bhand \S+ at ([\w-]+) stopped on an auth error before doing the work\b/],
  ["no_work", /\bhand \S+ killed after \d+\s*m(?:in)? at ([\w-]+) \(it showed no work for \d+m\)/],
  ["no_start", /\bhand \S+ at ([\w-]+) (?:never ran a turn|could not start)\b/],
  ["no_runner", /^No runner started it: a machine took the run\b/],
  ["checkout_gone", /^cannot resume on this machine: its checkout .+ is gone$/],
  ["machine_gone", /^its machine is gone: /],
];

function machineDeathOfLine(line: string): MachineDeath | null {
  for (const [kind, re] of MACHINE_DEATHS) {
    const m = re.exec(line);
    if (m) return { kind, station: m[1] ?? null };
  }
  const spawn = /(?:^|: )spawn failed(?:: (.*))?$/.exec(line);
  return spawn && PASSING_START_FAILURE.test(spawn[1] ?? "") ? { kind: "no_start", station: null } : null;
}

/** The machine's death a run's fail reason names, or null when the run failed on its work or by a decision. */
export function machineDeathOf(reason: string | null | undefined): MachineDeath | null {
  const lines = (reason ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  let first: MachineDeath | null = null;
  for (const line of lines) {
    const death = machineDeathOfLine(line);
    if (!death) return null;
    first ??= death;
  }
  return first;
}

/** The machine's death in codecast's own words alone, without what a hand or an error said around them. */
export function machineDeathPhrase(reason: string | null | undefined): string | null {
  if (!machineDeathOf(reason)) return null;
  const line = reason!.split("\n").map((l) => l.trim()).find(Boolean)!;
  for (const [, re] of MACHINE_DEATHS) {
    const m = re.exec(line);
    if (m) return re.source.startsWith("^") ? line : m[0];
  }
  return "spawn failed";
}

/** What the machine did, for a person: "an auth error (its account was signed out)". */
export const machineDeathWords: Record<MachineDeathKind, string> = {
  signed_out: "an auth error (its account was signed out)",
  no_work: "showing no work for 30 minutes (its session hung)",
  no_start: "a session that never started",
  no_runner: "a runner that never started",
  checkout_gone: "a checkout that is gone",
  machine_gone: "a machine that went offline and stayed offline",
};

/** The engine's failure reason read as a stop: a dead end or a timeout by its station, else the reason as it is. */
export function failReasonWords(reason: string, label: (id: string) => string = stepWords): string {
  const r = reason.trim();
  const m = /^no outgoing edge from (\S+)(?:.*?\boutcome (\w+))?/.exec(r);
  if (m) return deadEndWords(label(m[1]), m[2]);
  // The runner's kill note names the session (HAND_KILLED); a person reads the step and the time.
  const t = HAND_KILLED.exec(r);
  if (t) return HELD_UNCHANGED.test(r) ? heldWords(t[2] ? label(t[2]) : "The session", t[1]) : timedOutWords(t[2] ? label(t[2]) : "The session", t[1], t[3]);
  return runFailedWords(reason);
}

/** A comment the line wrote before these words existed ("Workflow failed (no outgoing edge from prove ...); task returned to open.",
 *  "Grounded: goal X, code, risk plan, ready."), in today's words. Any other text comes back unchanged. */
export function lineCommentWords(text: string): string {
  // The summary is the comment's first paragraph; what follows (the station's own words, its session) stays as written.
  const cut = text.search(/\n\s*\n/);
  if (cut > 0) {
    const head = lineCommentWords(text.slice(0, cut));
    return head === text.slice(0, cut) ? text : `${head}${text.slice(cut)}`;
  }
  const t = text.trim();
  let m = /^Workflow failed \((.+)\); task returned to open\.$/.exec(t);
  if (m) return failReasonWords(m[1]);
  m = /^The run stopped: (.+)\. The problem is open again\.$/.exec(t);
  if (m) return failReasonWords(m[1]);
  m = /^Workflow stopped: retries exhausted \(.*?(?:on (\S+))?\); task left in review as blocked\.$/.exec(t);
  if (m) return roundsOutWords(m[1] ? stepWords(m[1]) : "A station");
  m = /^Workflow stopped: the hand handed off (\w+) \(.*\); task left in review\.$/.exec(t);
  if (m) return handedBackWords("The session", m[1]);
  return groundedNoteWords(text);
}
