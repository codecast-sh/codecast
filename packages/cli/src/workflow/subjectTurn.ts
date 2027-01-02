// When the run's subject has answered a brief (subjectStation.ts, runner.ts waitOnStation). The run never goes on
// while the subject may still be working on it: that freezes a fix half-made (ct-98624). Its answer is the end of its
// own turn after the brief, read from its agent's status (trusted as the server trusts it: an in-turn status quiet past
// STATUS_TRUST_TTL_MS reads idle), never from the row's work_state, which reads working while agents it left running
// produce or a notification waits for it:
//   - inside a turn (working, thinking, compacting): it waits, unless its transcript ended on its own final reply (an
//     assistant message calling no tool) and has stayed quiet ENDED_QUIET_MS: a status the daemon never settled after
//     the turn's end. jx7dqg4's read working for an hour after its last reply and held th77efwe's Fix findings with it;
//     a tool at work always leaves its call last;
//   - idle, done, dormant: the turn is over;
//   - waiting (the turn ended, and background work it started will wake it again: a test run, an Agent making the fix):
//     over once the session pins done, dormant or blocked after the brief (its word on who acts next, which a later
//     turn ending on waiting would otherwise hide), or once it has pushed the change's branch since the brief and said
//     nothing of its own for PUSHED_QUIET_MS since: a notification or message it has not answered is not its activity.
//     When its last word is its own final reply, PUSHED_REPLY_QUIET_MS does: it was told that ending its turn sends the
//     push. Until then each notice about another of its changes starts the wait over: chg-40 waited 32 minutes after
//     jx788yr had pushed its fix and said so.
// ct-102698 sat at Fix findings for an hour after its subject pushed the fix and ended its turn on waiting. While a
// pushed session still reads at work, the run's words say what it waits on.
import { execFileAsync } from "../proc.js";
import { trustedAgentStatus } from "@codecast/shared/contracts";
import { taskWaiting } from "./parkedClock.js";

export type SubjectTurnRow = { work_state?: string; agent_status?: string | null; message_count?: number; ts?: number; updated_at?: string };

const IN_TURN = new Set(["working", "thinking", "compacting"]);
/** In-turn statuses a final reply can prove stale; a compaction posts nothing while it runs. */
const REPLY_ENDS = new Set(["working", "thinking"]);
/** A pin that names who acts next. */
const DECLARED = new Set(["done", "dormant", "blocked"]);
const TURN_OVER = new Set(["idle", "done", "dormant"]);
/** How long a session waiting on its background work after pushing the change's branch stays quiet before the push is its answer. */
export const PUSHED_QUIET_MS = 15 * 60_000;
/** The same when its last word is its own final reply: it pushed, said so and ended its turn. */
export const PUSHED_REPLY_QUIET_MS = 3 * 60_000;
/** How long a session whose transcript ends on its own final reply stays quiet before an in-turn status is stale. */
export const ENDED_QUIET_MS = 5 * 60_000;
const HEAD_READ_MS = 60_000;
const TURN_READ_MS = 60_000;
const CLOCK_SKEW_MS = 2_000;
const SAY_EVERY_MS = 5 * 60_000;
/** How often a station held on its task's wait reads the task again to see whether the wait has cleared. */
export const TASK_WAIT_READ_MS = 60_000;

/** The branch's head on origin: its sha, null when origin has no such branch, undefined when it could not be read. */
type HeadRead = (cwd: string, branch: string) => Promise<string | null | undefined>;
/** A server read (runner.ts cliCall): the subject's pin (/cli/sessions/state/get) and its transcript's tail (/cli/read). */
type Call = (route: string, body: Record<string, any>) => Promise<any>;
type TailMessage = { role?: string; timestamp?: string | number; tool_calls?: unknown[] | null };

const originHead: HeadRead = async (cwd, branch) => {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "ls-remote", "origin", `refs/heads/${branch}`], { encoding: "utf-8", timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return String(stdout).split(/\s/)[0] || null;
  } catch {
    return undefined;
  }
};

export class SubjectTurn {
  /** The branch's head at the brief: undefined until a read of it succeeds (a failed read is tried again), null when origin had none. */
  private briefHead: string | null | undefined = undefined;
  private pushed: { sha: string; at: number } | null = null;
  private readAt = -Infinity;
  private count = -1;
  private movedAt: number;
  private saidAt = 0;
  /** The subject's pin and its transcript's end, read while its turn may be over (readTurn). */
  private pin: { status: string; at: number } | null = null;
  private tail: { count: number; lastAt: number; replied: boolean; ownAt: number | null } | null = null;
  private turnReadAt = -Infinity;
  /** When the brief reached the subject (runner.ts briefAt): only a pin after it answers. */
  private briefAt: number | null = null;
  /** The pin a hold on the run's task waits under, and the transcript length it was read at (holdsOn). */
  private held: { at: unknown; count: number } | null = null;
  /** When a hold on the run's task last read the task (taskWaitCleared): null until the hold first asks. */
  private taskReadAt: number | null = null;
  private readonly now: () => number;
  private readonly read: HeadRead;

  constructor(private readonly o: { cwd: string; branch: string | null; shortId: string; say: (words: string) => unknown; now?: () => number; readHead?: HeadRead; conversationId?: string; call?: Call; taskWaitReadMs?: number }) {
    this.now = o.now ?? Date.now;
    this.read = o.readHead ?? originHead;
    this.movedAt = this.now();
  }

  /** Read the branch's head as it stands at the brief: only a push after this answers. */
  async begin(): Promise<this> {
    await this.readHead();
    return this;
  }

  private async readHead(): Promise<void> {
    if (!this.o.branch || this.pushed || this.now() - this.readAt < HEAD_READ_MS) return;
    this.readAt = this.now();
    const head = await this.read(this.o.cwd, this.o.branch);
    if (head === undefined) return;
    if (this.briefHead === undefined) this.briefHead = head;
    else if (head && head !== this.briefHead) this.pushed = { sha: head, at: this.now() };
  }

  /** The subject's pin and the end of its transcript, read at most once a TURN_READ_MS while its turn may be over. */
  private async readTurn(row: SubjectTurnRow): Promise<void> {
    const { call, conversationId } = this.o;
    const status = this.status(row);
    const may = status === "waiting" || (REPLY_ENDS.has(status) && this.now() - this.movedAt >= ENDED_QUIET_MS);
    if (!call || !conversationId || !may || this.now() - this.turnReadAt < TURN_READ_MS) return;
    this.turnReadAt = this.now();
    const [pin, read] = await Promise.all([
      call("/cli/sessions/state/get", { session: conversationId }).catch(() => null),
      call("/cli/read", { conversation_id: conversationId, tail: 5 }).catch(() => null),
    ]);
    if (typeof pin?.status === "string" && typeof pin?.at === "number") this.pin = { status: pin.status, at: pin.at };
    const messages: TailMessage[] = Array.isArray(read?.messages) ? read.messages : [];
    const at = (m: TailMessage) => (typeof m.timestamp === "number" ? m.timestamp : Date.parse(String(m.timestamp)));
    const last = messages.at(-1);
    if (!last || !Number.isFinite(at(last))) return;
    const own = messages.filter((m) => m.role === "assistant").at(-1);
    this.tail = {
      count: typeof read?.conversation?.message_count === "number" ? read.conversation.message_count : row.message_count ?? 0,
      lastAt: at(last),
      replied: last.role === "assistant" && !(last.tool_calls?.length),
      ownAt: own && Number.isFinite(at(own)) ? at(own) : null,
    };
  }

  /** The subject pinned who acts next after the brief reached it. */
  private declared(): boolean {
    return !!this.pin && DECLARED.has(this.pin.status) && this.briefAt !== null && this.pin.at > this.briefAt - CLOCK_SKEW_MS;
  }

  /** Whether a hold on the run's task (runner.ts onTaskWait) stands on this dormant pin: a new pin holds; the same pin
   *  holds only until the session's transcript moves past it, since a turn it ended after the hold without pinning
   *  again is the next turn the hold waits for. jx75gc44 pinned dormant at 05:24 while ct-101299's blocker was open,
   *  ended a trigger's turn at 05:31 without a new pin, and the run held on the 05:24 pin until it was cancelled. */
  holdsOn(pinAt: unknown, count: number): boolean {
    if (this.held && this.held.at === pinAt) return count === this.held.count;
    this.held = { at: pinAt, count };
    return true;
  }

  /** Whether the wait a hold on the run's task stood on (runner.ts onTaskWait) has cleared, read again at most once a
   *  TASK_WAIT_READ_MS: the session's dormant pin from after the brief then answers the station. A hold on a pin that
   *  named the run, not the blocker, as its wake had nothing to wake it: ct-114154's Fix findings held on ct-114099,
   *  which went done at 13:54, while jx752cc waited on the run, and sat until the session cancelled it at 14:11. */
  async taskWaitCleared(taskId: string | undefined): Promise<boolean> {
    const { call } = this.o;
    if (!call || !taskId) return false;
    if (this.taskReadAt === null || this.now() - this.taskReadAt < (this.o.taskWaitReadMs ?? TASK_WAIT_READ_MS)) {
      this.taskReadAt ??= this.now();
      return false;
    }
    this.taskReadAt = this.now();
    const waiting = await taskWaiting(call, taskId).catch(() => "unread");
    if (waiting === null) console.log(`  ${taskId} no longer waits on anything: ${this.o.shortId}'s dormant pin answers the station`);
    return waiting === null;
  }

  /** The agent's status as the server trusts it. */
  private status(row: SubjectTurnRow): string {
    const at = typeof row.ts === "number" ? row.ts : row.updated_at ? Date.parse(row.updated_at) : undefined;
    return trustedAgentStatus(row.agent_status ?? undefined, Number.isFinite(at) ? at : undefined, this.now()) ?? "";
  }

  /** Its turn is over: its agent says so; an in-turn status outlived its final reply; or it waits on background work
   *  after pinning who acts next, or after pushing its fix and saying nothing since. */
  private over(row: SubjectTurnRow): boolean {
    const status = this.status(row);
    if (TURN_OVER.has(status)) return true;
    const tail = this.tail && this.tail.count === (row.message_count ?? 0) ? this.tail : null;
    if (REPLY_ENDS.has(status)) return !!tail?.replied && this.now() - tail.lastAt >= ENDED_QUIET_MS;
    if (status !== "waiting") return false;
    // Quiet since its own last word or the push, whichever came later: the tail's last assistant message when it could
    // be read, else the transcript's last move as the runner saw it.
    const ownAt = tail ? tail.ownAt ?? -Infinity : this.movedAt;
    return this.declared() || (!!this.pushed && this.now() - Math.max(ownAt, this.pushed.at) >= (tail?.replied ? PUSHED_REPLY_QUIET_MS : PUSHED_QUIET_MS));
  }

  /** The row's work state as the subject's own turn has it: a turn that is over reads dormant, so the wait settles. */
  state(row: SubjectTurnRow): string {
    const state = row.work_state || "idle";
    return state === "working" && this.over(row) ? "dormant" : state;
  }

  /** Whether the subject is still at the brief: inside a turn, its transcript growing, not yet past the brief and its reply, or its turn not over. */
  async atWork(row: SubjectTurnRow, grew: boolean, sentAtCount: number, briefAt: number | null = null): Promise<boolean> {
    const count = row.message_count ?? 0;
    if (count !== this.count) { this.count = count; this.movedAt = this.now(); }
    this.briefAt = briefAt;
    await this.readHead();
    await this.readTurn(row);
    const status = this.status(row);
    const turnOn = IN_TURN.has(status) || status === "waiting" ? !this.over(row) : !TURN_OVER.has(status) && row.work_state === "working";
    const working = grew || count < sentAtCount + 2 || turnOn;
    if (working && this.pushed && this.now() - this.saidAt >= SAY_EVERY_MS) {
      this.saidAt = this.now();
      const mins = Math.round((this.now() - this.pushed.at) / 60_000);
      await this.o.say(`waiting for ${this.o.shortId} to finish; it pushed ${this.pushed.sha.slice(0, 7)} ${mins < 1 ? "just now" : `${mins} min ago`}`);
    }
    return working;
  }
}
