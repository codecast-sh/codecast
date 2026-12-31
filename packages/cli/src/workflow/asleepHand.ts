// What a station's hand that is not live says for itself: it finished, or the daemon parked it while it waits.
import { isHibernated } from "@codecast/shared/contracts";
import { isStopped } from "./handStop.js";

/** A session whose row says it finished: it reads done, or it pinned done and files dormant only because something it
 *  holds (a routine run, a blocked task) keeps it parked (classifyWorkState's doneRest). */
export function handFinished(row: any): boolean {
  return row?.work_state === "done" || (row?.work_state === "dormant" && row?.thread_state_status === "done");
}

/** A hand that is not at work here any more, neither parked nor stopped by anyone: its daemon says its process ended
 *  (on a row that may still beat for a minute), or its row went dark. */
export function handIsDown(row: any): boolean {
  return !isStopped(row) && !isHibernated(row) && (!row?.is_live || row?.agent_status === "stopped");
}

/** A hand that finished. One that is down has only if it pinned its outcome: a driver killed mid-turn read done because
 *  its lead had been told it ended, and its run took that for its answer (ct-117025). */
export function liveHandFinished(row: any): boolean {
  if (!handIsDown(row)) return handFinished(row);
  return row?.work_state !== "working" && ["done", "blocked"].includes(row?.thread_state_status);
}

/** A hand the daemon parked (hibernation.ts: an Agent SDK host idle 15 minutes) while it waits on its own dormant pin:
 *  asleep, and the wake it named resumes it. Its row's work state is the server's read of a stopped process (done,
 *  needs_input or dormant) and is no answer; its pin is the hand's own word. Read as finished, two drivers waiting on
 *  a person's card closed their station with no outcome and the runs ended Not merged while the cards were open; read
 *  as dead on a resumed run, one is killed and a second started beside its open card (ct-114963, ct-115904, ct-116130).
 *  A person's reply clears that pin at once, and the daemon takes up to a minute and a half to bring the hand back, so
 *  the runner holds a hand it found asleep until it reads awake. `pin` is the pin's status when just read, else the row's own. */
export function asleepOnItsWait(row: any, pin: unknown = row?.thread_state_status): boolean {
  return isHibernated(row) && !row?.is_killed && pin === "dormant";
}

type TailMessage = { role?: string; timestamp?: string | number; tool_calls?: unknown[] | null; tool_results?: unknown[] | null };
/** How much of a hand's transcript is read to tell whether a turn began after its pin: the end of it, and further back
 *  when the turn that pinned wrote more than that after its pin. */
const PIN_TAILS = [20, 500];

// How long after a finished reply the next words can still be the same turn's.
const SAME_TURN_MS = 60_000;

/** Whether a pin made at `pinAt` is still the hand's last word, by the end of its transcript (/cli/read): no turn began
 *  after it. The turn that pinned goes on past its pin with that command's own result and its closing words, so only
 *  what opens a turn counts: a message from a person, another session, a trigger or a background task's notice; or
 *  words long after a finished reply, since the prompts the harness writes for itself (a usage limit's reset, a wake of
 *  its own) reach the transcript as no user message. A tail that does not reach back to the pin shows nothing of it,
 *  and the hand has moved on. */
export function pinIsLastWord(messages: TailMessage[], pinAt: number): boolean {
  const at = (m: TailMessage) => typeof m.timestamp === "number" ? m.timestamp : Date.parse(String(m.timestamp));
  const opensTurn = (m: TailMessage, before?: TailMessage) => m.role === "user"
    ? !m.tool_results?.length
    : before?.role === "assistant" && !before.tool_calls?.length && at(m) - at(before) > SAME_TURN_MS;
  // A system row (a wake the harness set itself, a turn's figures) is nobody's words, so the pause is read across it.
  const said = messages.filter((m) => m.role !== "system");
  return said.some((m) => at(m) <= pinAt) && !said.some((m, i) => at(m) > pinAt && opensTurn(m, said[i - 1]));
}

/** pinIsLastWord by the transcript as it stands now, null when that cannot be read. `read` answers its last `tail` messages. */
export async function pinStands(read: (tail: number) => Promise<{ messages?: TailMessage[] } | null>, pinAt: number): Promise<boolean | null> {
  for (const tail of PIN_TAILS) {
    const answer = await read(tail);
    if (!answer) return null;
    const messages = Array.isArray(answer.messages) ? answer.messages : [];
    if (pinIsLastWord(messages, pinAt)) return true;
    if (messages.length < tail) return false;
  }
  return false;
}

// The watchdog revives a hand that died mid-work on its first pass after a
// reboot, five minutes apart and three a pass, station hands first.
export const REVIVE_GRACE_MS = 20 * 60_000;

/** Whether a hand that died with the last runner comes back (live, done, or asleep on its wait) within the grace. */
export async function revivedInTime(readRow: () => Promise<any>, opts: { reviveGraceMs?: number; pollIntervalMs?: number }): Promise<boolean> {
  const until = Date.now() + (opts.reviveGraceMs ?? REVIVE_GRACE_MS);
  const pollInterval = opts.pollIntervalMs ?? 10_000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, pollInterval));
    const row = await readRow();
    if (row?.is_killed) return false;
    if (row?.is_live || handFinished(row) || asleepOnItsWait(row)) return true;
  }
  return false;
}

// How long a hand reads stopped before it is woken: past a resume in progress and the watchdog's own pass.
const DEAD_WAIT_CONFIRM_MS = 5 * 60_000;
// A hand brought back this often that died again each time within the settling time is not coming back for good.
const WAKES_IN_A_ROW = 3;
const BACK_FOR_GOOD_MS = 10 * 60_000;

/** What a hand that reads stopped during its own dormant wait is sent. Any message brings a dead session back; one whose
 *  daemon was only silent gets it too, with its work still running, so it asks for a check before anything is restarted. */
export const DEAD_WAIT_WAKE = "This session read as stopped while you were waiting. If its process ended, any background command, monitor or subagent you had started ended with it and will never report back; if only the connection dropped, that work is still running. Check which it is before you start anything again, so that nothing runs twice. If you are still waiting, on that work or on a person's answer, pin `cast state --status dormant` again naming it. Otherwise go on with your brief.";

/** The same, for one that was at work: its station waits for the outcome it has yet to pin. */
export const DEAD_HAND_WAKE = "This session read as stopped before it finished, and its run is waiting for its outcome. If its process ended, any background command, monitor or subagent you had started ended with it and will never report back, and a command that was running may have done part of its work; if only the connection dropped, that work is still running. Check what is done and what still runs before you start anything again, so that nothing happens twice. Then go on with your brief, and end as it says.";

// A hand on its way up is given its time, whatever its beat says.
const COMING_UP = new Set(["starting", "resuming"]);

type Send = { created_at: number; status: string; delivered_at?: number };
/** The newest send made since `sentAt`. Server time against this machine's: a minute's grace either way. */
export function newestSendSince(sends: Send[], sentAt: number): Send | undefined {
  return sends.filter((x) => x.created_at >= sentAt - 60_000).sort((a, b) => b.created_at - a.created_at)[0];
}

// A send that has left the queue, whether it landed or never will.
const SEND_OVER = new Set(["delivered", "failed", "undeliverable", "cancelled"]);

/** What DeadWait asks of the runner. Each may fail; `clientId` lets a wake be sent again without landing twice. */
export type DeadWaitActions = { wake(clientId: string): Promise<unknown>; sends(): Promise<{ sends?: Send[] } | null> };

/**
 * A hand whose process died before it pinned an outcome. For one that was waiting, a wake it had armed inside that process, such as a command it left in the
 * background, died too, and nothing else brings back a hand an SDK host ran, so its station waited out its 48 h limit.
 * The runner wakes it, and gives it up only once a read says the wake left the queue and the revive grace has passed
 * since. A daemon gone silent reads the same (trustedAgentStatus calls its rows stopped) and leaves the wake queued, so
 * that wait goes on to the hand's cap, as for any dark row; so does one whose sends cannot be read. Timed on
 * performance.now(), which stops while the machine sleeps.
 */
export class DeadWait {
  private since: number | null = null;
  private wake: { sentAt: number; sent: boolean; overAt: number | null } | null = null;
  private backAt: number | null = null;
  // Wakes that reached it since it was last back for good. One still queued says only that its daemon is silent.
  private landed = 0;
  /** `wakes` false: the hand may get no message, so it has the grace to come back by itself. */
  constructor(private readonly act: DeadWaitActions, private readonly graceMs = REVIVE_GRACE_MS, private readonly wakes = true) {}

  /** The hand reads live, or asleep on its wait. */
  back(): void {
    this.since = this.wake = null;
    this.backAt ??= performance.now();
    if (performance.now() - this.backAt >= BACK_FOR_GOOD_MS) this.landed = 0;
  }

  /** A poll that reads the hand down: true once it is given up, for the runner to stop. One parked on a limit or an error is
   *  recovery's to bring back, not ours to wake. */
  async gone(row: any): Promise<boolean> {
    this.backAt = null;
    if (!this.wake) {
      if (COMING_UP.has(row?.agent_status) || row?.blocked_on) {
        this.since = null;
        return false;
      }
      this.since ??= performance.now();
      if (!this.wakes) return performance.now() - this.since >= this.graceMs;
      if (performance.now() - this.since < DEAD_WAIT_CONFIRM_MS) return false;
      if (this.landed >= WAKES_IN_A_ROW) return true;
      this.wake = { sentAt: Date.now(), sent: false, overAt: null };
    }
    const wake = this.wake;
    if (!wake.sent) {
      wake.sent = !!(await this.act.wake(`wake:${wake.sentAt}`));
      return false;
    }
    if (wake.overAt === null) {
      const send = newestSendSince((await this.act.sends())?.sends ?? [], wake.sentAt);
      if (send && SEND_OVER.has(send.status)) {
        wake.overAt = performance.now();
        if (send.status === "delivered") this.landed++;
      }
      return false;
    }
    return performance.now() - wake.overAt >= this.graceMs;
  }
}
