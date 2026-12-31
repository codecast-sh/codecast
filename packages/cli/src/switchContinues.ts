// The continues an account switch owes, and when each may go out.
//
// A switch (the daemon's switch_account) kills the sessions parked on the old
// account so their next start reads the new one; each then needs a "continue",
// and delivering it resumes a whole claude process. On 2026-12-16 about thirty
// switches in an hour each re-sent a continue to the same ~250 sessions, many
// of which had already answered, and nothing asked whether the machine had
// memory for them: 186 resumed processes at about 600 MB each took the eval
// Mac down three times (ct-113255). So a switch only offers its sessions here,
// and this queue decides:
//
//   - only a session still owed work is continued: its transcript ends on an
//     API error or mid-turn, never on a turn it finished;
//   - a session is continued once per park: a second switch over the same park
//     (the transcript has not moved since) adds nothing;
//   - one continue goes out at a time, paced by measured room: after a start,
//     the next waits RESUME_BURST_SPACING_MS (the provider's per-minute cap,
//     and time for the resumed process's memory to show), then takes a fresh
//     memory sample and goes only when the work queue's rule says the machine
//     has room (roomOf: free memory and pressure). A roomy machine starts about
//     three a minute; a tight one stops until memory comes back. The rest wait
//     here, and are not dropped;
//   - the queue is kept on disk, so a restarted daemon picks up where it was,
//     one at a time against room, never as a burst. An entry older than
//     QUEUE_ENTRY_MAX_AGE_MS is dropped: the switch that queued it is history;
//   - a session whose process still holds a timer or running work is not
//     killed by the switch. It waits here marked `held`, on the old account,
//     and is restarted and continued once that work ends (HELD_RECHECK_MS);
//   - the queue never holds the fleet on an account. A switch while it drains
//     moves the fleet, and each waiting entry resumes on whatever account the
//     fleet is on when it goes out. The account gate (accountLifecycleGate)
//     already makes a switch wait for an in-flight launch to spawn.
import fs from "node:fs";
import { roomOf, RESUME_BURST_SPACING_MS, type QueueSample } from "@codecast/shared/contracts";
import { trackSwitchQueue, untrackSwitchQueue } from "./ccFleetState.js";
import { writeFileAtomic } from "./fsAtomic.js";

/** What a session's transcript says about the work it is owed now. `mark` names the park: the same mark is the same park. */
export type SwitchPark = { owed: true; mark: string } | { owed: false; why: string };

export type SwitchContinueOffer = {
  conversationId: string;
  sessionId?: string;
  clientId: string;
  /** Its process still runs on the old account, with work a restart would cut. */
  held?: boolean;
};

type Entry = SwitchContinueOffer & { offeredAt: number };
type Continued = { mark: string; at: number };
type Saved = { queue: Entry[]; continued: Record<string, Continued>; lastStartAt?: number };

/** A continue sent under a park the transcript still shows is the retry, for this long. */
export const CONTINUED_HOLD_MS = 6 * 60 * 60_000;
/** A waiting entry older than this is dropped, not sent: the park it was queued for is that old. */
export const QUEUE_ENTRY_MAX_AGE_MS = CONTINUED_HOLD_MS;
/** How often a held session is asked again whether its work has ended. Each check reads its whole transcript. */
export const HELD_RECHECK_MS = 2 * 60_000;
/** How often a non-empty queue checks whether the next start is due. It samples memory only when one is. */
export const SWITCH_DRAIN_INTERVAL_MS = 5_000;

export interface SwitchContinueDeps {
  now(): number;
  deviceId(): string;
  /** A memory sample taken now, or null when this machine cannot read one. */
  sample(): Promise<QueueSample | null>;
  parkOf(conversationId: string, sessionId?: string): SwitchPark;
  /** Stop a held session's process so its next start reads the new account. Null once stopped, else what still holds it. */
  restart(conversationId: string, sessionId?: string): Promise<string | null>;
  /** Queue the "continue" on the server; true when it was taken. */
  enqueue(conversationId: string, clientId: string): Promise<boolean>;
  log(line: string): void;
  /** Where the queue is kept between daemon runs; none keeps it in memory. */
  file?: string;
}

/** `continues`: the conversations taken into the queue, which the switch's report names (the server's mark on their continue rests on it). */
export type OfferResult = { queued: number; finished: number; already: number; continues: string[] };

export class SwitchContinueQueue {
  private queue: Entry[] = [];
  private continued = new Map<string, Continued>();
  private lastStartAt: number | undefined;
  private heldCheckedAt = new Map<string, number>();
  private draining: Promise<number> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: SwitchContinueDeps) {
    this.load();
  }

  /** Conversation ids waiting for room, oldest first. */
  get waiting(): string[] {
    return this.queue.map((e) => e.conversationId);
  }

  /** Whether this session is owed a continue a switch has not already queued or sent. Read before a switch kills it. */
  owes(conversationId: string, sessionId?: string): boolean {
    const park = this.deps.parkOf(conversationId, sessionId);
    return park.owed && !this.queue.some((e) => e.conversationId === conversationId) && !this.sentFor(conversationId, park.mark);
  }

  /**
   * Take a switch's sessions. Each still owed work and not already queued or
   * continued under its current park joins the back of the queue. `first`: someone
   * asked for these by name, so they go out next, also when they already wait here.
   */
  offer(offers: SwitchContinueOffer[], { first = false } = {}): OfferResult {
    const out: OfferResult = { queued: 0, finished: 0, already: 0, continues: [] };
    for (const offer of offers) {
      const park = this.deps.parkOf(offer.conversationId, offer.sessionId);
      if (!park.owed) {
        out.finished++;
        this.deps.log(`[SWITCH-CONTINUE] ${offer.conversationId.slice(0, 12)} not continued: ${park.why}`);
        continue;
      }
      const now = this.deps.now();
      const queued = this.queue.find((e) => e.conversationId === offer.conversationId);
      if (queued || this.sentFor(offer.conversationId, park.mark)) {
        out.already++;
        const place = queued ? this.queue.indexOf(queued) : -1;
        if (first && queued && place > 0) this.queue.unshift(...this.queue.splice(place, 1));
        this.deps.log(`[SWITCH-CONTINUE] ${offer.conversationId.slice(0, 12)} ${!queued ? "was already continued" : `already waits, number ${place + 1} of ${this.queue.length}${first && place > 0 ? "; moved to the front" : ""}`}`);
        continue;
      }
      this.queue[first ? "unshift" : "push"]({ ...offer, offeredAt: now });
      out.queued++;
      out.continues.push(offer.conversationId);
    }
    this.save();
    return out;
  }

  /** Send the continues the machine has room for now, one per room check. Returns how many went out. */
  drain(): Promise<number> {
    this.draining ??= this.drainNow().finally(() => { this.draining = null; });
    return this.draining;
  }

  /** Look for room on an interval while anything waits. */
  start(): void {
    if (this.timer) return;
    trackSwitchQueue(this);
    this.timer = setInterval(() => { if (this.queue.length) void this.drain().catch((err) => this.deps.log(`[SWITCH-CONTINUE] drain failed: ${String(err)}`)); }, SWITCH_DRAIN_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    untrackSwitchQueue(this);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async drainNow(): Promise<number> {
    let sent = 0;
    for (let i = 0; i < this.queue.length;) {
      const now = this.deps.now();
      const entry = this.queue[i];
      if (now - entry.offeredAt >= QUEUE_ENTRY_MAX_AGE_MS) {
        this.queue.splice(i, 1);
        this.save();
        this.deps.log(`[SWITCH-CONTINUE] ${entry.conversationId.slice(0, 12)} dropped from the queue: waited past ${QUEUE_ENTRY_MAX_AGE_MS / 3_600_000}h`);
        continue;
      }
      if (entry.held && now - (this.heldCheckedAt.get(entry.conversationId) ?? entry.offeredAt) < HELD_RECHECK_MS) {
        i++;
        continue;
      }
      // Read again: the session may have been answered, or continued by hand, while it waited.
      const park = this.deps.parkOf(entry.conversationId, entry.sessionId);
      if (!park.owed || this.sentFor(entry.conversationId, park.mark)) {
        this.queue.splice(i, 1);
        this.save();
        this.deps.log(`[SWITCH-CONTINUE] ${entry.conversationId.slice(0, 12)} dropped from the queue: ${park.owed ? "already continued" : park.why}`);
        continue;
      }
      if (entry.held) {
        this.heldCheckedAt.set(entry.conversationId, now);
        if (await this.deps.restart(entry.conversationId, entry.sessionId).catch((err) => String(err))) {
          i++;
          continue;
        }
        this.heldCheckedAt.delete(entry.conversationId);
        delete entry.held;
        this.save();
        this.deps.log(`[SWITCH-CONTINUE] ${entry.conversationId.slice(0, 12)} finished its work and stopped; its continue resumes it on the new account`);
      }
      // The last start's memory shows only in a sample taken after it has had time to load.
      if (this.lastStartAt !== undefined && now - this.lastStartAt < RESUME_BURST_SPACING_MS) return sent;
      const sample = await this.deps.sample();
      if (roomOf({ device_id: this.deps.deviceId(), online: true }, sample, this.deps.now()).state !== "room") return sent;
      if (!(await this.deps.enqueue(entry.conversationId, entry.clientId))) return sent;
      this.queue.splice(this.queue.indexOf(entry), 1);
      const startedAt = this.deps.now();
      this.continued.set(entry.conversationId, { mark: park.mark, at: startedAt });
      this.lastStartAt = startedAt;
      this.save();
      sent++;
      this.deps.log(`[SWITCH-CONTINUE] continued ${entry.conversationId.slice(0, 12)} (${this.queue.length} waiting for room)`);
      // One start per sample: the next waits for one taken after this start.
      return sent;
    }
    return sent;
  }

  private sentFor(conversationId: string, mark: string): boolean {
    const sent = this.continued.get(conversationId);
    return !!sent && sent.mark === mark && this.deps.now() - sent.at < CONTINUED_HOLD_MS;
  }

  private load(): void {
    if (!this.deps.file) return;
    let saved: Saved;
    try { saved = JSON.parse(fs.readFileSync(this.deps.file, "utf8")); } catch { return; }
    const now = this.deps.now();
    this.queue = Array.isArray(saved.queue)
      ? saved.queue.filter((e) => e && typeof e.conversationId === "string" && typeof e.clientId === "string" && typeof e.offeredAt === "number" && now - e.offeredAt < QUEUE_ENTRY_MAX_AGE_MS)
      : [];
    for (const [id, c] of Object.entries(saved.continued ?? {})) if (c && typeof c.mark === "string" && now - c.at < CONTINUED_HOLD_MS) this.continued.set(id, c);
    this.lastStartAt = typeof saved.lastStartAt === "number" ? saved.lastStartAt : undefined;
    if (this.queue.length) this.deps.log(`[SWITCH-CONTINUE] ${this.queue.length} continues still waiting for room from before the restart`);
  }

  private save(): void {
    if (!this.deps.file) return;
    const now = this.deps.now();
    for (const [id, c] of this.continued) if (now - c.at >= CONTINUED_HOLD_MS) this.continued.delete(id);
    const saved: Saved = { queue: this.queue, continued: Object.fromEntries(this.continued), lastStartAt: this.lastStartAt };
    try { writeFileAtomic(this.deps.file, JSON.stringify(saved)); } catch (err) { this.deps.log(`[SWITCH-CONTINUE] could not save the queue: ${String(err)}`); }
  }
}
