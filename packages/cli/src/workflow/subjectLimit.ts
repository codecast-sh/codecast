// A run's subject that is out of usage may be back in days: on 2026-12-29 ten changes waited hours at Fix findings for
// sessions out until Jan 4. Past a grace the run does the station itself, in its own worktree, and tells the session.
// A login that no longer works is the same to the run: on 2026-12-30 a session answered each brief with "OAuth token
// revoked", each answer counted as a fix, and two changes spent their five rounds and six CI runs on one unchanged commit.
import type { NodeOutcome } from "./types.js";
import { runWorktreePath, type Subject } from "./subjectStation.js";

/** How long the subject may sit out of usage before the run does the station: an account switch takes minutes. */
export const SUBJECT_LIMIT_MS = 10 * 60_000;

/** What a session is parked on when it cannot work under the account it has: out of usage, a login that fails, or one its model is refused to. */
const OUT: Record<string, string> = { limit: "out of usage", auth: "signed out", model: "refused its model" };
/** Of those, what does not come back by itself on this machine. */
const GONE = ["auth", "model"];

/**
 * What a session is parked on, a refused model told apart from any other error. Codex asks for the newest model by default,
 * and an older Codex, or another plan, is refused it at the first prompt: on 2027-01-02 that failed each change that
 * started on Codecast Worker 2, in Review, while its Claude accounts had room.
 */
export const parkOf = (row: { blocked_on?: string | null; session_error?: unknown }): string | null =>
  row.blocked_on === "error" && /\bmodel_not_(found|supported)\b|model is not supported when using/i.test(String(row.session_error ?? "")) ? "model" : row.blocked_on ?? null;

/** A session's pin that says its turn's outcome, made after the brief reached it: a progress pin, or an older one, is no answer. */
export const pinAnswers = (pin: { status?: string; at?: unknown } | null | undefined, since: number): boolean =>
  ["done", "dormant", "blocked"].includes(pin?.status ?? "") && typeof pin?.at === "number" && pin.at > since;

/** A session read stopped on one of `kinds` (unable to work under its account), poll after poll; `over` once it has been for `limitMs` (never, when none is given). */
export class LimitWatch {
  private since = 0;
  constructor(private readonly limitMs: number | undefined, private readonly kinds: readonly string[] = Object.keys(OUT)) {}
  over(parkedOn: string | null): boolean {
    if (!parkedOn || !this.kinds.includes(parkedOn) || this.limitMs === undefined) { this.since = 0; return false; }
    return Date.now() - (this.since ||= Date.now()) >= this.limitMs;
  }
  /** Its last read found it unable to work, and its time is not up: what it said is no answer to the brief. */
  get waits(): boolean { return this.since > 0; }
}

/** After a wait that ended with `subject_limited` in the context (what the subject was parked on): the station done by a hand of the run's own (`byHand`). Any other wait's outcome stands. */
export async function takeOverIfLimited(o: {
  outcome: NodeOutcome; context: Record<string, string>; node: { id: string; label: string }; subject: Subject; cwd: string; found: string;
  tell: (body: string) => Promise<unknown>; byHand: (tree: string) => Promise<NodeOutcome>;
}): Promise<NodeOutcome> {
  const { context, node, subject } = o;
  const out = OUT[context["subject_limited"]];
  if (!out) return o.outcome;
  delete context["subject_limited"];
  const tree = await runWorktreePath(o.cwd, context["worktree"]);
  if (!tree) {
    context["last_error"] = `${subject.shortId} is ${out} and the run's worktree is gone, so nobody can work on what the run found.${o.found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  console.log(`  ${subject.shortId} is ${out}: the run works on ${node.label} itself`);
  await o.tell(`You were ${out}, so the run is doing ${node.label} itself on its own copy of the change. Leave this change's branch alone: nothing in the brief before this is yours to do any more, and the run tells you how it ends.`);
  return o.byHand(tree);
}

/** How long a hand of the run's own may sit out of usage before it goes on as the other agent: long enough for its
 *  machine to move it to another account of the same one first. A one_brief hand, which nothing may wake, fails then. Each move doubles the wait for the next, up to the max. */
export const HAND_LIMIT_MS = 5 * 60_000;
const HAND_LIMIT_MAX_MS = 60 * 60_000;

const OTHER_AGENT: Record<string, "claude_code" | "codex"> = { codex: "claude_code", claude: "codex", claude_code: "codex" };

type Relay = { conversationId: string; from?: string; id: string; limitMs?: number; /** Whether the agent it is on and the other one have room here (handAgent.ts roomsOf). */ rooms?: (agent: string) => Promise<{ own: boolean | null; other: boolean | null }>; call: (route: string, body: Record<string, unknown>) => Promise<unknown> };

/**
 * A run's own hand that is out of usage goes on as the other agent: the same session, its history kept. On 2026-12-30
 * the one Codex account reviews ran on was spent until Jan 4, and eight changes sat in Review with nobody to notice.
 * When the other is out of usage too it goes back after a longer wait, and so on, so the first to have room does the
 * work. An agent known to be out of usage is never moved to, and one known to have room is moved to at once when the
 * hand's own is known to have none: ct-122514's reviewer was moved back to a Codex login spent for a week, and its
 * review had not begun after 55 minutes. While the other is known to be spent, or signed out, the hand stays and is told to go on after
 * each wait, once its own is not known to be spent. A switched session waits to be told to go on, so it is. A switch
 * refused leaves it waiting for the limit, and is asked again after the same wait.
 *
 * A login that fails, or is refused its model, does not come back by itself, so that hand goes on as the other agent at
 * once. That agent is not gone back to: with both gone nothing waits, and the station fails on the error.
 */
export class HandRelay {
  private since = 0;
  private wait: number;
  private words = 0;
  private unsent: Record<string, unknown> | null = null;
  private readonly gone = new Set<string>();
  private movedAt = -Infinity;
  private movedTo: string | null = null;
  /** The last read found such an error right after a move: the row may still show the agent it left. */
  waits = false;
  constructor(private readonly o: Relay) { this.wait = o.limitMs ?? HAND_LIMIT_MS; }
  /** Read each poll: true at the one that moved the hand to the other agent. */
  async goesOn(parkedOn: string | null, agent: string): Promise<boolean> {
    await this.tell();
    const { conversationId, call } = this.o;
    const to = OTHER_AGENT[agent.toLowerCase()];
    const gone = GONE.includes(parkedOn ?? "");
    // The restart as the other agent clears a refused model's text before the row stops reading "error" (chg-313, 2027-01-02).
    this.waits = (gone || parkedOn === "error") && Date.now() - this.movedAt < (this.o.limitMs ?? HAND_LIMIT_MS);
    if (this.waits) return false;
    // Past the wait, the agent it was moved to is the one that is gone, whatever the row still names.
    if (gone && to) this.gone.add(OTHER_AGENT[to]).add(this.movedTo ?? OTHER_AGENT[to]);
    else if (parkedOn !== "limit") { this.since = 0; return false; }
    else {
      const first = !this.since;
      const waited = Date.now() - (this.since ||= Date.now()) >= this.wait;
      if (!first && !waited) return false;
      const rooms = to && this.o.rooms ? await this.o.rooms(OTHER_AGENT[to]).catch(() => null) : null;
      if (rooms?.other === false || (to && this.gone.has(to))) {
        // It stays, and nothing else is sure to wake it: told to go on after each wait, unless its own is known to be spent still.
        if (waited) this.since = 0;
        if (waited && rooms?.own !== false) await this.goOn("You were out of usage and may have room again, so go on from here.");
        return false;
      }
      if (!waited && !(rooms?.own === false && rooms.other)) return false;
    }
    this.since = 0;
    if (!to || this.gone.has(to) || !(await call("/cli/sessions/switch", { session: conversationId, agent_type: to }))) return false;
    this.movedAt = Date.now();
    this.movedTo = to;
    this.waits = gone;
    await this.goOn(`Your last agent was ${OUT[parkedOn!]}, so you go on from here as another one.`);
    return true;
  }
  /** Wake the hand with why, and double the wait before the next move or word. */
  private async goOn(why: string): Promise<void> {
    const { conversationId, from, id } = this.o;
    this.wait = Math.min(this.wait * 2, HAND_LIMIT_MAX_MS);
    this.unsent = {
      to: conversationId, ...(from ? { from } : {}), wake: true, client_id: `${id}:${conversationId}:${++this.words}:${Date.now()}`,
      body: `${why} Your brief above still stands: finish it, and leave your outcome the way it asks.`,
    };
    await this.tell();
  }
  /** The word to go on, sent again at the next poll while it did not get through. */
  private async tell(): Promise<void> {
    if (this.unsent && (await this.o.call("/cli/messages/send", this.unsent))) this.unsent = null;
  }
}
