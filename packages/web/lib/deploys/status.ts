// Why each change is where it is (deploys.md DP21): one kind, what it waits for, who acts next, what happens then and
// since when, for a Ship run's card and an open pull request's. And what proves the version each service runs.
// A kind is read from recorded facts alone (a stop someone made, a blocker someone set, a place in line, what a session
// at rest waits for); the words people and agents wrote are shown as they are, never read for meaning. Where the facts
// are missing or could not be read the kind is "unknown": nothing here says a change moves without a sign that it does.
// Pure: no store, no React.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import { stationLeasePlace } from "@codecast/shared/contracts/leasePlace";
import { ordinal } from "@codecast/shared/contracts/workQueue";
import { cancelOf, type ShipHold, type ShipAsk, type ShipPulse, type ShipPulseRun, type ShipSession } from "@codecast/shared/contracts/shipStatus";
import { queueEntryOf, type MergeQueueEntry, type MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { ageShort } from "../lineFlow";
import type { SessionAsk } from "../ship/sessionAsk";
import { prState, runState, stepsFor, type OpenPr, type RunState, type StepState } from "./board";
import type { DeployTargetRow, TargetNow } from "./targets";

/** A session that wrote within this is at work; one quiet for longer is judged by what it waits for. */
export const QUIET_SESSION_MS = 30 * 60_000;
/** A machine this long without a heartbeat is gone; a busy one answers minutes late. */
export const OFFLINE_MS = 10 * 60_000;
/** How long past its time a wake or an answer may be picked up before that is worth saying. */
export const WAKE_GRACE_MS = 5 * 60_000;
/** A busy machine runs a set wake many minutes late, so only one this late is taken as missed. */
export const WAKE_MISSED_MS = 30 * 60_000;
/** A waiter asks for its turn every few seconds; one silent this long has lost whoever was asking. */
export const QUIET_WAITER_MS = 10 * 60_000;
/** How long a run may wait for a machine to start it before that is itself the news. */
export const SLOW_START_MS = 10 * 60_000;
/** Signs of life older than this say nothing of now. */
export const PULSE_FRESH_MS = 5 * 60_000;
/** A service's live version is read every five minutes; a reading older than this no longer confirms it. */
export const READ_STALE_MS = 20 * 60_000;

/** In the order the column lists them: what needs someone first, what is on hold on purpose after what goes on, and last
 *  the ones whose signs are still being read for the first time. */
export const CHANGE_KINDS = ["stalled", "failed", "person", "limit", "unknown", "moving", "line", "held", "reading"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export const KIND_WORDS: Record<ChangeKind, { word: string; sub: string }> = {
  stalled: { word: "Stalled", sub: "what it waited for is gone or overdue" },
  failed: { word: "Stopped", sub: "ended without landing" },
  person: { word: "Needs an answer", sub: "waiting on a person" },
  limit: { word: "Account limit", sub: "paused until its account has room" },
  unknown: { word: "Can't tell", sub: "no sign either way" },
  moving: { word: "Moving", sub: "at work, or waiting for something due" },
  line: { word: "In the merge line", sub: "waiting to land; one push can carry several" },
  held: { word: "On hold", sub: "someone stopped or parked it" },
  reading: { word: "Checking", sub: "reading whether these move" },
};

/** Who acts next: something that opens (a session, a decision, a task), or a name. */
export type Owner = { kind: "session"; id: string } | { kind: "decision"; id: string; people: string[] } | { kind: "task"; id: string } | { kind: "name"; name: string };

export type ChangeStatus = {
  kind: ChangeKind;
  /** The card's state word and tone. */
  state: RunState;
  /** Why it waits, in the recorded words. */
  why: string | null;
  owner: Owner | null;
  /** What happens next, and what makes it happen. */
  next: string;
  /** When it came to stand here; null when nothing recorded it. */
  since: number | null;
  /** Its turn in the merge line, when it stands there. */
  place?: number;
  /** The merge queue holds it as approved: it took no change in before every check and review had passed. */
  approved?: true;
};

const mins = (ms: number) => ageShort(Math.max(60_000, ms));
const session = (id: string | null | undefined): Owner | null => (id ? { kind: "session", id } : null);

/** A reading's times moved onto this machine's clock, so its ages stay true when the server's differs. */
export function onLocalClock(p: ShipPulse, received: number): ShipPulse {
  const by = received - p.at;
  return {
    ...p, at: received,
    runs: p.runs.map((r) => ({
      ...r,
      ...(r.session ? { session: sessionOnClock(r.session, by) } : {}),
      ...(r.machine ? { machine: { ...r.machine, last_seen: r.machine.last_seen + by } } : {}),
      ...(r.line?.state === "waits" ? { line: { ...r.line, asked_at: r.line.asked_at + by, parked_until: r.line.parked_until == null ? null : r.line.parked_until + by } } : {}),
    })),
  };
}

/** The same for a merge queue's times. */
export function queueOnLocalClock(r: MergeQueueRead, received: number): MergeQueueRead {
  if (r.state !== "read") return { ...r, at: received };
  const q = r.queue, by = received - q.at;
  return {
    state: "read",
    queue: {
      ...q, at: received, worked_until: q.worked_until === null ? null : q.worked_until + by, landed: q.landed.map((l) => ({ ...l, at: l.at + by })),
      entries: q.entries.map((e) => ({
        ...e, since: e.since + by, state_at: e.state_at + by, hold: e.hold && { ...e.hold, at: e.hold.at + by },
      })),
    },
  };
}

function sessionOnClock(x: ShipSession, by: number): ShipSession {
  const w = x.wake;
  return {
    ...x, last_active_at: x.last_active_at + by,
    ...(x.stopped ? { stopped: { ...x.stopped, since: x.stopped.since + by, resets_at: x.stopped.resets_at == null ? null : x.stopped.resets_at + by } } : {}),
    ...(x.note ? { note: { ...x.note, at: x.note.at + by } } : {}),
    ...(w ? { wake: w.kind === "time" ? { ...w, due: w.due + by } : w.kind === "session" ? { ...w, since: w.since + by, last_active_at: w.last_active_at + by } : w.kind === "other" ? w : { ...w, since: w.since + by } } : {}),
  };
}

const queueReadAt = (r: MergeQueueRead) => (r.state === "read" ? r.queue.at : r.at);
/** Read recently enough to speak of now, whatever it said. */
export const freshQueue = (r: MergeQueueRead | null | undefined, now: number) => !!r && now - queueReadAt(r) <= PULSE_FRESH_MS;

/** The queue as of now: a reading too old to speak of now is one that could not be made. Null: none was made. */
export function queueNow(r: MergeQueueRead | null | undefined, now: number): MergeQueueRead | null {
  if (!r || freshQueue(r, now)) return r ?? null;
  return { state: "unread", at: queueReadAt(r), why: `Last read ${mins(now - queueReadAt(r))} ago` };
}

/** The signs of life, when they were read recently enough to speak of now. */
export const pulseNow = (pulse: ShipPulse | null | undefined, now: number): ShipPulse | null => (pulse && now - pulse.at <= PULSE_FRESH_MS ? pulse : null);

/** The run's own in them. */
export const pulseOf = (pulse: ShipPulse | null | undefined, runId: string, now: number): ShipPulseRun | null =>
  pulseNow(pulse, now)?.runs.find((r) => r.run_id === runId) ?? null;

/** Which readings are being asked for with no answer yet. One that failed is not among them. */
export type Asking = { pulse?: boolean; queue?: boolean };

/** The station the run stands at, as its row reports it. */
const stationOf = (run: Pick<ShippingRun, "node_statuses" | "current_node_id">) => run.node_statuses.find((n) => n.node_id === run.current_node_id) ?? null;

const clock = (at: number, now: number) => {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
};

/** One hold in words: what it waits for, and what clears it. */
export function holdWords(h: ShipHold, now: number): { why: string; next: string; since: number | null; owner: Owner | null } {
  switch (h.kind) {
    case "task": return { why: `Waits for ${h.ref}${h.title ? `, ${h.title}` : ""}`, next: `Goes on once ${h.ref} is done`, since: null, owner: { kind: "task", id: h.ref } };
    case "decision": return { why: h.note ?? `Waits for an answer on ${h.decision}`, next: `Goes on once ${h.decision} is answered`, since: h.since, owner: { kind: "decision", id: h.decision, people: h.card?.people ?? [] } };
    case "time": return { why: h.note ?? "Held until a set time", next: h.at > now ? `Goes on at ${clock(h.at, now)}` : `Was due to go on at ${clock(h.at, now)}`, since: h.since, owner: null };
    case "pr": return { why: h.note ?? `Waits for ${h.repository}#${h.number} ${h.checks ? "to pass CI" : "to merge"}`, next: `Goes on once #${h.number} ${h.checks ? "passes CI" : "merges"}`, since: h.since, owner: null };
  }
}

const READERS = "Its automatic readers still have the card, so nobody has been asked yet";

/** A wait on a decision: on the people it reached, or still with its readers. */
function onCard(card: ShipAsk | null, id: string, why: string | null, since: number): ChangeStatus {
  if (card?.checking) return { kind: "moving", state: { word: "Card being checked", tone: "yellow" }, why: READERS, owner: { kind: "decision", id, people: [] }, next: `Its readers pass ${id} on to a person, or settle it`, since };
  return { kind: "person", state: { word: "Waiting on a decision", tone: "blue" }, why, owner: { kind: "decision", id, people: card?.people ?? [] }, next: `Goes on once ${id} is answered`, since: card?.asked_at ?? since };
}

/** What a merge queue's hold asks for, in a card's words. */
const QUEUE_HOLDS: Record<NonNullable<MergeQueueEntry["hold"]>["kind"], string> = {
  red: "CI failed on it", conflict: "Conflicts with main", moved: "Its branch moved", empty: "Main already holds its edits",
  unread: "CI gave no result", dropped: "Dropped", refused: "Main refused it", unapproved: "No longer approved to land", other: "Held in the merge queue",
};

/** A change nothing holds in the merge queue. The queue lands it with or without its session, so only the queue's own
 *  record is judged here: its turn, the group CI has it in, and whether anything works the queue. */
function inQueue(e: MergeQueueEntry, q: { of: number; worked_until: number | null }, now: number, ended: string | null): ChangeStatus {
  const out = (word: string, tone: RunState["tone"], why: string | null, next: string): ChangeStatus =>
    ({ kind: "line", state: { word, tone }, why: [ended, why].filter(Boolean).join(" ") || null, owner: null, next, since: e.state_at, place: e.place ?? undefined, approved: true });
  if (q.worked_until !== null && now - q.worked_until > QUIET_WAITER_MS) {
    return { ...out("Stalled", "orange", `Nothing has worked the merge queue for ${mins(now - q.worked_until)}`, "The next landing to ask for its turn takes the work up"), kind: "stalled" };
  }
  if (e.state === "testing") {
    const where = e.group ? `Group ${e.group.number} of ${e.group.of}.` : null;
    if (e.group?.green === false) return out("CI failed on its group", "orange", where, "The queue finds which change in the group failed and tests the others again");
    if (e.group?.green) return out("CI passed, landing next", "yellow", where, "Main moves to the commit CI passed");
    return out("In CI to land", "yellow", `${where ? `${where} ` : ""}No result is recorded yet.`, "Main moves to it once CI passes on the exact commit");
  }
  const ahead = (e.place ?? 1) - 1;
  return out(`${ordinal(e.place ?? 1)} of ${q.of} in line`, "muted", e.why, ahead ? `Joins a test group; ${ahead} ${ahead === 1 ? "is" : "are"} ahead, and one push can carry several` : "Joins the next test group");
}

const UNREAD_PLACE = "The merge queue could not be read, so whether it stands in line is not known.";
const NO_ACCESS_PLACE = "Codecast has no access to this repository on GitHub, so a place in a merge queue there would not show.";

/**
 * Where a Ship run stands. `queue` is its repository's merge queue, where a landing one session drives waits; what it says
 * of a change comes before what its session does, since a place there outlives the session. `pulse` is the page's last reading of its signs of life: without one, a run that a machine or
 * a session should be working is "unknown". `ask`: the card its session asked a person with.
 * `asking`: a reading still on its way. What it could change is "reading" until it comes, never called unreadable.
 */
export function changeStatus(run: ShippingRun, o: { now: number; queue: MergeQueueRead | null; pulse?: ShipPulse | null; ask?: SessionAsk | null; asking?: Asking }): ChangeStatus {
  const status = judged(run, o);
  if (run.status !== "running" || !o.asking) return status;
  // A place in the queue is judged before anything its session does, so nothing the session shows is final without it.
  const place = !!o.asking.queue && !freshQueue(o.queue, o.now) && queueDecides(run) && (status.kind === "stalled" || status.kind === "unknown" || status.kind === "moving");
  const life = !!o.asking.pulse && !pulseNow(o.pulse, o.now) && status.kind === "unknown";
  if (!place && !life) return status;
  // A stall, or no sign of life, is not known yet, so the card says only how far the change has got.
  const { state, next } = status.kind === "moving" ? status : stageOf(run, runState(run, o.ask ?? null));
  return {
    ...status, kind: "reading", state: { word: place && state.word === APPROVED ? "Approved" : state.word, tone: "muted" }, next,
    since: status.kind === "moving" ? status.since : stationOf(run)?.started_at ?? null, why: place && !life ? "Reading its place in the merge queue" : "Reading its activity",
  };
}

/** A run whose landing one session drives and nobody else holds: the queue's record can say more of it than its session. */
const queueDecides = (run: ShippingRun) => run.status === "running" && !!stationOf(run)?.driven && !run.waiting_on_session;

function judged(run: ShippingRun, o: { now: number; queue: MergeQueueRead | null; pulse?: ShipPulse | null; ask?: SessionAsk | null }): ChangeStatus {
  const queue = queueNow(o.queue, o.now);
  const q = queue?.state === "read" ? queue.queue : null;
  const entry = q && queueEntryOf(q, run);
  // Its attempt ended, yet the queue still holds it and can land it.
  if (run.status === "failed" && q && entry && entry.state !== "held") {
    const said = runStatus(run, o, null);
    if (said.kind === "held") return { ...said, next: "It is still in the merge queue and can land until it is taken out" };
    return inQueue(entry, q, o.now, "Its run has ended; its place in the queue stands.");
  }
  if (run.status === "running" && q) {
    const asked = blockedOnPerson(run, o.ask ?? null);
    if (entry && entry.state !== "held" && !asked) return inQueue(entry, q, o.now, null);
    const landed = entry ? undefined : q.landed.findLast((l) => l.task === run.task_short_id && l.at >= run.created_at);
    if (landed && !asked) return { kind: "moving", state: { word: "Landed on main", tone: "green" }, why: `Main holds it as ${landed.as.slice(0, 7)}`, owner: null, next: "Its run records the landing and ends", since: landed.at };
  }
  const status = runStatus(run, o, run.status === "running" ? entry?.hold ?? null : null);
  // Without the queue, a driver gone quiet may have left its change safely in line: that is not a stall anyone has seen.
  // A repository codecast cannot reach never answers, so there the stall stands, with what it could not check.
  if (queue?.state !== "none" && !q && queueDecides(run)) {
    if (queue?.state === "no_access") return status.kind === "stalled" ? { ...status, why: `${status.why}. ${NO_ACCESS_PLACE}` } : status;
    if (status.kind === "stalled") return { ...status, kind: "unknown", state: { word: "Can't tell", tone: "muted" }, why: `${status.why}. ${UNREAD_PLACE}` };
    if (run.review?.verdict === "approve" && status.state.word === APPROVED) return { ...status, state: { ...status.state, word: "Approved" }, why: [status.why, UNREAD_PLACE].filter(Boolean).join(" ") };
  }
  return status;
}

/** Its session asked a person, and the question still stands. */
const blockedOnPerson = (run: ShippingRun, ask: SessionAsk | null) => !!run.waiting_on_session?.blocked && ask?.open !== false;

function runStatus(run: ShippingRun, o: { now: number; pulse?: ShipPulse | null; ask?: SessionAsk | null }, queueHold: MergeQueueEntry["hold"]): ChangeStatus {
  const { now, ask = null } = o;
  const base = runState(run, ask);
  const life = pulseOf(o.pulse, run._id, now);
  const station = stationOf(run);
  const since = station?.started_at ?? null;
  const starter = run.stand_in ? null : session(run.spawner_conversation_id);
  const wait = run.waiting_on_session ?? null;
  const first = run.holds?.[0] ?? null;
  const hold = first ? holdWords(first, now) : null;
  const moreHolds = run.holds && run.holds.length > 1 ? ` (and ${run.holds.length - 1} more)` : "";

  if (run.status === "failed") {
    const stop = cancelOf(run.fail_reason);
    if (stop) {
      return {
        kind: "held", state: { word: "Stopped on purpose", tone: "muted" }, why: stop.why ?? "No reason was recorded", owner: session(stop.session) ?? starter,
        next: hold ? hold.next + moreHolds : run.owed?.why ?? "Stays stopped until someone ships it again", since: run.updated_at,
      };
    }
    // The flow's own exits: its driver dropped the change, or ended the attempt and said why.
    const exit = run.current_node_id?.split("__").pop();
    const reason = base.detail && base.detail !== "Not merged" && base.detail !== "Not merged: dropped" ? base.detail : null;
    if (exit === "dropped") return { kind: "held", state: { word: "Dropped", tone: "muted" }, why: reason ?? "No reason was recorded", owner: starter, next: "Nothing: it was decided not to land it", since: run.updated_at };
    if (hold) return { kind: "held", state: { word: "On hold", tone: "muted" }, why: hold.why + moreHolds, owner: hold.owner ?? starter, next: hold.next, since: hold.since ?? run.updated_at };
    if (exit === "stopped") return { kind: "failed", state: { word: "Ended by its driver", tone: "orange" }, why: reason ?? "No reason was recorded", owner: starter, next: run.owed?.why ?? "Nothing until someone ships it again", since: run.updated_at };
    const at = station?.label ?? run.current_node_label;
    return { kind: "failed", state: { word: at ? `Failed at ${at}` : "Failed", tone: "red" }, why: base.detail ?? null, owner: starter, next: run.owed?.why ?? "Its session fixes it and ships it again", since: run.updated_at };
  }

  // A person it waits on comes before anything the machines are doing.
  if (wait && blockedOnPerson(run, ask)) {
    return { kind: "person", state: base, why: wait.note ?? "Its session asked a person", owner: ask?.short_id ? { kind: "decision", id: ask.short_id, people: [] } : session(wait.conversation_id), next: "Goes on once that is answered", since: wait.since };
  }
  if (run.status === "paused") {
    if (run.ask) return onCard(run.ask, run.ask.short_id, run.gate_prompt, run.ask.asked_at);
    if (run.gate_decision_status === "answered" || run.gate_decision_status === "dismissed") {
      const late = now - run.updated_at > WAKE_GRACE_MS;
      return { kind: late ? "stalled" : "moving", state: { word: "Answered", tone: late ? "orange" : "yellow" }, why: late ? "Its decision was answered, and the run has not gone on" : null, owner: starter, next: late ? "Someone resumes the run" : "The run picks up the answer", since: run.updated_at };
    }
    if (run.gate_decision_status === "checking") return onCard({ short_id: "", asked_at: 0, people: [], checking: true }, run.gate_decision_short_id ?? "its card", null, since ?? run.updated_at);
    return { kind: "person", state: base, why: run.gate_prompt, owner: run.gate_decision_short_id ? { kind: "decision", id: run.gate_decision_short_id, people: [] } : starter, next: "Goes on once someone answers", since: since ?? run.updated_at };
  }

  const place = queueHold ? null : placeOf(run, station);
  // A blocker holds a run a session drives, and one waiting for a session or a machine; a station a machine works goes on
  // regardless, and so does a change already in line.
  if (hold && !place && (wait || run.status === "pending" || station?.driven || life?.session)) {
    if (first!.kind === "decision") return onCard(first!.card, first!.decision, first!.note, first!.since);
    return { kind: "held", state: { word: "On hold", tone: "muted" }, why: hold.why + moreHolds, owner: hold.owner ?? session(wait?.conversation_id) ?? starter, next: hold.next, since: hold.since ?? wait?.since ?? null };
  }

  if (run.status === "pending") {
    const late = now - run.created_at > SLOW_START_MS;
    return { kind: late ? "stalled" : "moving", state: { word: "Not started", tone: late ? "orange" : "yellow" }, why: late ? `No machine has started it in ${mins(now - run.created_at)}` : "Waiting for a machine", owner: starter, next: late ? "Someone frees a machine or starts it elsewhere" : "A machine picks it up", since: run.created_at };
  }

  const party = life?.session ?? null;
  const worker = session(wait?.conversation_id) ?? session(party?.conversation_id) ?? starter;
  const stalled = (why: string, next: string, at: number | null, owner: Owner | null = worker): ChangeStatus => ({ kind: "stalled", state: { word: "Stalled", tone: "orange" }, why, owner, next, since: at });

  // A session that wrote after the last heartbeat shows the machine was up then.
  const seen = life?.machine ? Math.max(life.machine.last_seen, party?.last_active_at ?? 0) : now;
  if (life?.machine && !life.machine.online && now - seen > OFFLINE_MS) return stalled(`${life.machine.name}, the machine running it, has not answered for ${mins(now - life.machine.last_seen)}`, "The machine comes back, or someone moves the run", life.machine.last_seen, starter);

  const line = life?.line;
  // A place taken after the reading was made is not one the line dropped.
  const lost = !!place && line?.state === "gone" && !!o.pulse && place.since < o.pulse.at;
  if (party?.stopped) {
    const limit = party.stopped.kind === "limit";
    const kept = place && line ? (lost ? " It lost its place in the merge line." : " It keeps its place in the merge line.") : "";
    const why = `${limit ? "The session driving it hit its account's usage limit." : `The session driving it stopped on an error (${party.stopped.kind}).`}${kept}`;
    if (!limit) return stalled(why, "Someone resumes the session", party.stopped.since);
    const at = party.stopped.resets_at;
    return { kind: "limit", state: { word: "Paused: account limit", tone: "orange" }, why, owner: worker, next: at ? `The limit lifts at ${clock(at, now)}` : "Goes on when the account has room, or on another account; no time is recorded", since: party.stopped.since };
  }

  if (place) {
    if (lost) {
      const why = place.holds ? "Its turn to land ran out before it finished" : "It lost its place in the merge line";
      // A session still writing is at work on what comes next: a rebase, a fix, a fresh review.
      if (party?.running && now - party.last_active_at <= QUIET_SESSION_MS) return { kind: "moving", state: { word: "Out of the merge line", tone: "yellow" }, why: `${why}; its session wrote ${mins(now - party.last_active_at)} ago`, owner: worker, next: "Its session asks to land again", since: party.last_active_at };
      return stalled(why, "Its session asks to land again", place.since);
    }
    if (place.holds) return { kind: "moving", state: { word: "Landing now", tone: "yellow" }, why: null, owner: worker, next: "Main moves to it once CI passes on the exact commit", since: place.since };
    if (line?.state === "waits" && line.parked_until && line.parked_until > now) {
      return { kind: "moving", state: { word: "Fixing before its turn", tone: "yellow" }, why: "Its turn found something to fix", owner: worker, next: `Keeps its place until ${clock(line.parked_until, now)}`, since: place.since };
    }
    if (line?.state === "waits" && now - line.asked_at > QUIET_WAITER_MS) return stalled(`Nothing has asked for its turn in ${mins(now - line.asked_at)}`, "Its session asks to land again", line.asked_at);
    const position = place.position ?? 1;
    const of = line?.state === "waits" && line.of >= position ? ` of ${line.of}` : "";
    const ahead = position - 1;
    return { kind: "line", state: { word: `${ordinal(position)}${of} in line`, tone: "muted" }, why: null, owner: null, place: position, next: ahead ? `Waits for a turn; ${ahead} ${ahead === 1 ? "is" : "are"} ahead, and one push can carry several` : "Has the next turn", since: place.since };
  }

  const stage = queueHold ? { state: { word: QUEUE_HOLDS[queueHold.kind], tone: "orange" as const }, next: queueHold.kind === "dropped" ? "Nothing: it was decided not to land it" : "Its session deals with it, and it keeps its place in line" } : stageOf(run, base);
  const from = queueHold?.at ?? wait?.since ?? since;
  const reason = queueHold?.why ?? wait?.note ?? null;
  if (!life) return { kind: "unknown", state: { ...stage.state, tone: "muted" }, why: pulseNow(o.pulse, now) ? "Nothing recorded says whether it is being worked on" : "Its activity could not be read, so whether it moves is not known", owner: worker, next: stage.next, since: from };
  if (!party) {
    // A station with no session is a machine's own work: its heartbeat is the sign, and none was found.
    if (life.machine) return { kind: "moving", state: stage.state, why: queueHold?.why ?? null, owner: null, next: stage.next, since: from };
    return { kind: "unknown", state: { ...stage.state, tone: "muted" }, why: "Nothing recorded says whether it is being worked on", owner: worker, next: stage.next, since: from };
  }
  const rest = restOf(party, now, worker, stage.next);
  return rest ? { ...rest, ...(queueHold ? { why: `${stage.state.word}: ${queueHold.why}. ${rest.why}` } : {}), state: rest.state ?? stage.state, since: rest.since ?? from } : { kind: "moving", state: stage.state, why: reason, owner: worker, next: stage.next, since: from };
}

/** The run's place in the merge line. A run that left its Merge station may keep an old place on its row. */
export const placeOf = (run: ShippingRun, station = stationOf(run)) =>
  (station ? stationLeasePlace({ ...run, current_node_id: run.current_node_id ?? undefined }, station.node_id, station.status) : null) ?? null;

/**
 * A quiet session, judged by what it waits for: null while it writes. It is stalled only when that has ended without
 * waking it, is overdue, or when it is not running and nothing will wake it. Quiet with nothing recorded is unknown.
 */
function restOf(s: ShipSession, now: number, worker: Owner | null, then: string): (Omit<ChangeStatus, "state"> & { state?: RunState }) | null {
  const quiet = now - s.last_active_at;
  const w = s.wake;
  const out = (kind: ChangeKind, why: string, next: string, owner: Owner | null = worker, since: number | null = null, state?: RunState) => ({ kind, why, next, owner, since, ...(state ? { state } : {}) });
  const orange: RunState = { word: "Stalled", tone: "orange" };
  // The session's own words, dated, where no record names what it waits for.
  const note = s.note ? ` Its own note from ${mins(now - s.note.at)} ago, not checked: “${s.note.text}”` : "";
  if (w?.kind === "person") {
    if (w.card) return onCard(w.card, w.card.short_id, null, w.since);
    return quiet > QUIET_SESSION_MS ? out("person", `Its session waits on ${w.who}`, `Goes on once ${w.who} answers`, { kind: "name", name: w.who }, w.since, { word: "Waiting for a person", tone: "blue" }) : null;
  }
  // Its wake is late whether or not it wrote since it was set.
  if (w?.kind === "time" && now - w.due > WAKE_GRACE_MS && quiet > WAKE_GRACE_MS) {
    if (now - w.due > WAKE_MISSED_MS) return out("stalled", `It was due to go on at ${clock(w.due, now)} and has not`, "Someone wakes its session", worker, w.due, orange);
    return out("unknown", `It was due to go on at ${clock(w.due, now)}, ${mins(now - w.due)} ago; its machine may be running late`, then, worker, w.due);
  }
  if (quiet <= QUIET_SESSION_MS) return null;
  switch (w?.kind) {
    case "time": return out("moving", `Its session looks again at ${clock(w.due, now)}.${note}`, then);
    case "session": {
      const on: Owner | null = session(w.conversation_id) ?? worker;
      const still = now - w.last_active_at;
      if (w.over) return out("stalled", "The session it waited on has finished, and its own has not gone on", "Someone wakes its session", worker, w.last_active_at, orange);
      if (!w.running && still > QUIET_SESSION_MS) return out("stalled", `The session it waits on is not running and last wrote ${mins(still)} ago`, "Someone restarts that session", on, w.last_active_at, orange);
      return out("moving", `Waiting on another session, which last wrote ${mins(still)} ago`, then, on, w.since);
    }
    case "task": return out("moving", `Waiting for ${w.ref}`, `Goes on once ${w.ref} is done`, { kind: "task", id: w.ref }, w.since);
    case "pr": return out("moving", `Waiting for ${w.ref}`, `Goes on once ${w.ref} moves`, null, w.since);
    case "other": return out("moving", { blocker: "Waiting for the task that blocks it", run: "Waiting for a run its session started", worker: "Waiting for a worker its session started", event: "Waiting for an event codecast watches for" }[w.what], then);
  }
  if (!s.running) return out("stalled", `Its session is not running, last wrote ${mins(quiet)} ago, and nothing is set to wake it`, "Someone restarts the session", worker, s.last_active_at, orange);
  return out("unknown", `Its session last wrote ${mins(quiet)} ago, and nothing recorded says what it waits for.${note}`, "Not known: open its session to see", worker, s.last_active_at);
}

const APPROVED = "Approved, not in line";

/** How far the change has got and what follows, from the verdicts on record. One session drives a whole landing at one
 *  station, whose own name says nothing of that, so there the review's verdict speaks. */
function stageOf(run: ShippingRun, base: RunState): { state: RunState; next: string } {
  if (stationOf(run)?.driven && !run.waiting_on_session) {
    switch (run.review?.verdict) {
      case "approve": return { state: { word: APPROVED, tone: "yellow" }, next: "Joins the merge line once CI passes" };
      case "changes": case "reject": return { state: { word: "Review asked for changes", tone: "yellow" }, next: "The findings are fixed, then it is reviewed again" };
      default: return { state: { word: "No review verdict yet", tone: "yellow" }, next: "Joins the merge line once its checks and review pass" };
    }
  }
  if (run.waiting_on_session) return { state: base, next: "Checked again once its session finishes the fix" };
  return { state: base, next: run.review_verdict?.verdict === "ship" ? "Joins the merge line" : run.track === "direct" || stepsFor(run)[0].word === "Check" ? "Joins the merge line once its checks and review pass" : "Merges once CI and review pass" };
}

/**
 * The stepper's steps for a run one session drives at one station: what is on record for each, and "unknown" where
 * nothing is, never a blank that reads as not begun. Null for a run whose stations are its steps.
 */
export function drivenSteps(run: ShippingRun, status: ChangeStatus): StepState[] | null {
  if (!stationOf(run)?.driven || run.waiting_on_session || run.status !== "running") return null;
  const place = placeOf(run);
  const review = run.review?.verdict;
  return stepsFor(run).map((s) => {
    if (status.approved && s.word !== "Land" && s.word !== "Merge") return "done";
    if (s.word === "Review") return review === "approve" ? "done" : review ? "active" : "unknown";
    if (s.word === "Land" || s.word === "Merge") return place?.holds ? "active" : status.kind === "line" ? "waiting" : "idle";
    return run.ci_verdict ? (run.ci_verdict.green ? "done" : "failed") : "unknown";
  });
}

/** What proves the stage: each verdict with its time and commit, and plainly when codecast has none. */
export function evidenceOf(run: ShippingRun, now: number, queue: MergeQueueRead | null = null): string[] {
  const out: string[] = [];
  const at = (t: number) => `${mins(now - t)} ago`;
  const read = queueNow(queue, now);
  const entry = read?.state === "read" ? queueEntryOf(read.queue, run) : null;
  if (entry) {
    const { waiting, testing, held } = entry.spent;
    out.push(`Ready to land since ${clock(entry.since, now)}: ${[[waiting, "waiting"], [testing, "in CI"], [held, "held"]].filter(([ms]) => (ms as number) >= 60_000).map(([ms, w]) => `${mins(ms as number)} ${w}`).join(", ") || "just joined"}`);
  }
  if (run.ci_verdict) out.push(`CI ${run.ci_verdict.green ? "passed" : "failed"} on ${run.ci_verdict.head_sha.slice(0, 7)}, ${at(run.ci_verdict.at)}`);
  if (run.review_verdict) out.push(`Review said ${run.review_verdict.verdict}${run.review_verdict.head_sha ? ` on ${run.review_verdict.head_sha.slice(0, 7)}` : ""}, ${at(run.review_verdict.at)}`);
  else if (run.review) out.push(`Review ${run.review.verdict === "approve" ? "approved" : run.review.verdict === "changes" ? "asked for changes" : "rejected it"} ${at(run.review.at)}; its commit is not recorded`);
  if (stationOf(run)?.driven && !run.ci_verdict && !entry) out.push("CI result not recorded on the run");
  return out;
}

/** Where an open pull request no run carries stands: nothing drives it, so its author acts next unless CI is running. */
export function openPrStatus(pr: OpenPr, runVerdict: string | null): ChangeStatus {
  const state = prState(pr, runVerdict);
  const by: Owner | null = pr.author_github_username ? { kind: "name", name: pr.author_github_username } : null;
  const out = (kind: ChangeKind, next: string, owner: Owner | null = by): ChangeStatus => ({ kind, state, why: state.detail ?? null, owner, next, since: null });
  if (pr.draft) return out("held", "Goes on once its author marks it ready");
  if (state.tone === "red") return out("failed", "Its author fixes it and pushes again");
  if (pr.checks_state === "pending") return out("moving", "Needs a review and a merge after CI", null);
  if (state.word === "Ready to merge") return out("person", "Someone merges it");
  return out("person", "Someone reviews it", null);
}

/** The session a change is with, and whether it works. `id` null: one the viewer may not read. `word` null: no sign of life was read. */
export type SessionNow = { id: string | null; tone: "green" | "orange" | "muted"; word: string | null };

export function sessionNow(run: Pick<ShippingRun, "waiting_on_session" | "spawner_conversation_id" | "stand_in">, life: ShipPulseRun | null, now: number): SessionNow | null {
  const s = life?.session ?? null;
  // A session that was read but may not be named is not the one that started the run.
  const id = run.waiting_on_session?.conversation_id ?? (s ? s.conversation_id : run.stand_in ? null : run.spawner_conversation_id) ?? null;
  if (!s) return id ? { id, tone: "muted", word: null } : null;
  const wrote = mins(now - s.last_active_at);
  if (s.stopped) return { id, tone: "orange", word: s.stopped.kind === "limit" ? "account limit" : "stopped on an error" };
  if (now - s.last_active_at <= QUIET_SESSION_MS) return { id, tone: "green", word: `wrote ${wrote} ago` };
  return { id, tone: "muted", word: s.running ? `quiet ${wrote}` : `not running, ${wrote}` };
}

/** How many changes stand in each kind. */
export function kindCounts(statuses: ReadonlyArray<Pick<ChangeStatus, "kind">>): Record<ChangeKind, number> {
  const out = Object.fromEntries(CHANGE_KINDS.map((k) => [k, 0])) as Record<ChangeKind, number>;
  for (const s of statuses) out[s.kind]++;
  return out;
}

/* ───────────── A run's stations, timed ───────────── */

export type StationTime = { id: string; label: string; status: "pending" | "running" | "completed" | "failed"; started_at: number | null; ms: number | null };

/**
 * The stations a run went through, in the order it entered them, each with how long its last visit took. A station's
 * row keeps only its last visit, so the times never add up to the run's age when it went round again; one that lacks
 * its start or its end has no time rather than a guessed one.
 */
export function stationTimes(run: Pick<ShippingRun, "node_statuses" | "current_node_id" | "current_node_label" | "status">, now: number): StationTime[] {
  const inside = run.node_statuses.map((n) => n.node_id);
  return run.node_statuses
    // A segment's own node repeats what its stations say.
    .filter((n) => n.node_id !== "start" && n.status !== "pending" && !inside.some((id) => id.startsWith(`${n.node_id}__`)))
    .map((n) => {
      const end = n.status === "running" ? (run.status === "running" ? now : null) : n.completed_at ?? null;
      const ms = n.started_at != null && end != null && end >= n.started_at ? end - n.started_at : null;
      const label = n.label ?? (n.node_id === run.current_node_id ? run.current_node_label : null) ?? n.node_id.split("__").pop()!.replace(/_/g, " ");
      return { id: n.node_id, label, status: n.status, started_at: n.started_at ?? null, ms };
    })
    .sort((a, b) => (a.started_at ?? Infinity) - (b.started_at ?? Infinity));
}

/* ───────────── What proves the version each service runs ───────────── */

/**
 * - `confirmed`: the page it is read from answered with the version its live deploy records. That proves the process
 *   behind that page and no other: a worker deployed beside an API is not read, and the words say so.
 * - `differs`: it answered with another one. While a deploy is going out that is expected; otherwise a record is wrong.
 * - `unread`: it could not be read, or not recently: its record stands alone.
 * - `recorded`: nothing reads it; its deploy said it went live.
 * - `unknown`: no live deploy is recorded and nothing reads it.
 */
export type ProofState = "confirmed" | "differs" | "unread" | "recorded" | "unknown";
export type ServiceProof = { state: ProofState; sha: string | null; at: number | null; source: string | null; words: string };

const sameSha = (a: string, b: string) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** Where a target's live version is read, as a person would type it. */
function readFrom(t: Pick<DeployTargetRow, "live_reader">): string | null {
  const r = t.live_reader;
  if (r?.kind === "json") return r.url.replace(/^https?:\/\//, "");
  return r?.kind === "github-status" ? `GitHub's ${r.context} status` : null;
}

export function serviceProof(t: Pick<DeployTargetRow, "last_read" | "live_reader">, n: Pick<TargetNow, "live" | "open">, now: number): ServiceProof {
  const recorded = n.live?.sha ?? null;
  const source = readFrom(t);
  const read = t.last_read ?? null;
  const wentLive = n.live ? n.live.live_at ?? n.live.created_at : null;
  if (t.live_reader?.kind === "json" || read) {
    if (!read || !read.sha) return { state: recorded ? "unread" : "unknown", sha: recorded, at: read?.at ?? null, source, words: read?.error ? "Could not be read" : "Not read yet" };
    if (read.error) return { state: "unread", sha: recorded ?? read.sha, at: read.at, source, words: `Could not be read ${mins(now - read.at)} ago` };
    if (now - read.at > READ_STALE_MS) return { state: "unread", sha: recorded ?? read.sha, at: read.at, source, words: `Last read ${mins(now - read.at)} ago` };
    if (!recorded || sameSha(read.sha, recorded)) return { state: "confirmed", sha: recorded ?? read.sha, at: read.at, source, words: `One process confirmed ${mins(now - read.at)} ago; others deployed with it are not checked` };
    // Read before the live deploy finished: the reading is the older of the two, and the next one settles it.
    if (wentLive != null && read.at < wentLive) return { state: "unread", sha: recorded, at: read.at, source, words: "Not read since it went live" };
    return { state: "differs", sha: read.sha, at: read.at, source, words: n.open ? `It still answers ${read.sha.slice(0, 7)} while ${n.open.short_id} goes out` : `It answers ${read.sha.slice(0, 7)}, its record says ${recorded.slice(0, 7)}` };
  }
  if (!recorded) return { state: "unknown", sha: null, at: null, source, words: "No version known" };
  return { state: "recorded", sha: recorded, at: wentLive, source, words: source ? `Reported live by ${source}` : "Its deploy reported it live; nothing reads the service" };
}
