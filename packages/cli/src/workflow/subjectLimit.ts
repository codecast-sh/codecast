// A run's subject that is out of usage may be back in days: on 2026-12-29 ten changes waited hours at Fix findings for
// sessions out until Jan 4. Past a grace the run does the station itself, in its own worktree, and tells the session.
import type { NodeOutcome } from "./types.js";
import { runWorktreePath, type Subject } from "./subjectStation.js";

/** How long the subject may sit out of usage before the run does the station: an account switch takes minutes. */
export const SUBJECT_LIMIT_MS = 10 * 60_000;

/** A session read stopped on one of `kinds` (out of usage), poll after poll; `over` once it has been for `limitMs` (never, when none is given). */
export class LimitWatch {
  private since = 0;
  constructor(private readonly limitMs: number | undefined, private readonly kinds: readonly string[] = ["limit"]) {}
  over(parkedOn: string | null): boolean {
    if (!parkedOn || !this.kinds.includes(parkedOn) || this.limitMs === undefined) { this.since = 0; return false; }
    return Date.now() - (this.since ||= Date.now()) >= this.limitMs;
  }
}

/** After a wait that ended with `subject_limited` in the context: the station done by a hand of the run's own (`byHand`). Any other wait's outcome stands. */
export async function takeOverIfLimited(o: {
  outcome: NodeOutcome; context: Record<string, string>; node: { id: string; label: string }; subject: Subject; cwd: string; found: string;
  tell: (body: string) => Promise<unknown>; byHand: (tree: string) => Promise<NodeOutcome>;
}): Promise<NodeOutcome> {
  const { context, node, subject } = o;
  if (!context["subject_limited"]) return o.outcome;
  delete context["subject_limited"];
  const tree = await runWorktreePath(o.cwd, context["worktree"]);
  if (!tree) {
    context["last_error"] = `${subject.shortId} is out of usage and the run's worktree is gone, so nobody can work on what the run found.${o.found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  console.log(`  ${subject.shortId} is out of usage: the run works on ${node.label} itself`);
  await o.tell(`You ran out of usage, so the run is doing ${node.label} itself on its own copy of the change. Leave this change's branch alone: nothing in the brief before this is yours to do any more, and the run tells you how it ends.`);
  return o.byHand(tree);
}

/** How long a hand of the run's own may sit out of usage before it goes on as the other agent: long enough for its
 *  machine to move it to another account of the same one first. A one_brief hand, which nothing may wake, fails then. Each move doubles the wait for the next, up to the max. */
export const HAND_LIMIT_MS = 5 * 60_000;
const HAND_LIMIT_MAX_MS = 60 * 60_000;

const OTHER_AGENT: Record<string, "claude_code" | "codex"> = { codex: "claude_code", claude: "codex", claude_code: "codex" };

type Relay = { conversationId: string; from?: string; id: string; limitMs?: number; call: (route: string, body: Record<string, unknown>) => Promise<unknown> };

/**
 * A run's own hand that is out of usage goes on as the other agent: the same session, its history kept. On 2026-12-30
 * the one Codex account reviews ran on was spent until Jan 4, and eight changes sat in Review with nobody to notice.
 * When the other is out of usage too it goes back after a longer wait, and so on, so the first to have room does the
 * work. A switched session waits to be told to go on, so it is. A switch refused leaves it waiting for the limit, and is
 * asked again after the same wait.
 */
export class HandRelay {
  private since = 0;
  private wait: number;
  private moves = 0;
  private unsent: Record<string, unknown> | null = null;
  constructor(private readonly o: Relay) { this.wait = o.limitMs ?? HAND_LIMIT_MS; }
  /** Read each poll: true at the one that moved the hand to the other agent. */
  async goesOn(parkedOn: string | null, agent: string): Promise<boolean> {
    await this.tell();
    if (parkedOn !== "limit") { this.since = 0; return false; }
    if (Date.now() - (this.since ||= Date.now()) < this.wait) return false;
    this.since = 0;
    const { conversationId, from, id, call } = this.o;
    const to = OTHER_AGENT[agent.toLowerCase()];
    if (!to || !(await call("/cli/sessions/switch", { session: conversationId, agent_type: to }))) return false;
    this.wait = Math.min(this.wait * 2, HAND_LIMIT_MAX_MS);
    this.unsent = {
      to: conversationId, ...(from ? { from } : {}), wake: true, client_id: `${id}:${conversationId}:${++this.moves}:${Date.now()}`,
      body: "Your last agent ran out of usage, so you go on from here as another one. Your brief above still stands: finish it, and leave your outcome the way it asks.",
    };
    await this.tell();
    return true;
  }
  /** The word to go on, sent again at the next poll while it did not get through. */
  private async tell(): Promise<void> {
    if (this.unsent && (await this.o.call("/cli/messages/send", this.unsent))) this.unsent = null;
  }
}
