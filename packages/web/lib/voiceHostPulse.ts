import type { GuestMedia } from "./calls/callMedia";

// Is anyone listening in the call window?
//
// On the desktop every Start and Join is a command to the page in the call
// window. The shell answers "taken" once that window has ever held a page that
// listens, so a page that died since (a reload that never came back) took every
// press and did nothing with it: Start and Join were dead for hours, and
// nothing on screen said so (ct-118197).
//
// So the host answers each command itself, by publishing its mirror. When a
// command goes unanswered for ANSWER_MS, every command waiting by then is
// carried out in the window it was pressed in, in the order pressed, and that
// window acts for itself until the host is heard from again AND the call it
// took is over. A press the person took back while it waited (the key came up,
// End, a newer Start) is not carried out at all: it would open the microphone
// after they were done with it. The host drops a command it reads after the
// deadline, or a slow host and this window would both join.
//
// A host that holds a call is not written off: a second seat here would leave
// its microphone live beside this one's. What closes something (End, a mute)
// is still its to carry out, however late; what opens something is dropped, and
// the person is told.
//
// Imports only types: lib/desktop.ts reads it, and everything reads desktop.

/** What the host mirrors to every other window: the walkie's status as the
 *  engine holds it, and the call facts a talk key reads beside it. Plain data
 *  on purpose — it crosses a process boundary. */
export type VoiceMirror = {
  walkie: unknown;
  /** When the host published this. Its presence says the host answers every
   *  command with a mirror (lib/voiceHostPulse). Absent from an older host. */
  at?: number;
  /** `speaking` is the host's active speaker list: a remote's face row draws
   *  the speaking ring from it, and my own camera face from `camera`.
   *  `cameras` is who has a camera up in the host's room, by identity: the
   *  header's circles draw those people as video (the relayed frames), the
   *  same as the float does from the tracks. Absent from an older host. */
  call: {
    /** Includes a handoff or a ring answered over a listening seat. */
    chosen?: boolean;
    roomKey: string | null;
    phase: string;
    muted: boolean;
    micDenied: boolean;
    /** The host's join is slow, and why one failed (the call slice's own).
     *  Absent from an older host. */
    stalled?: boolean;
    error?: string | null;
    camera: boolean;
    speaking: string[];
    cameras?: string[];
    /** The room's guests in the host's media, with their microphones
     *  (callMedia.guestMediaOf): a guest has no seat to say either. Absent
     *  from an older host. */
    guests?: GuestMedia[];
    /** The room another device of mine took from the host (the call slice's
     *  `onOtherDevice`). Absent from an older host. */
    onOtherDevice?: { roomKey: string; at: number } | null;
    /** The room the host last hung up on (the call slice's `left`): an End
     *  pressed in the host's own window reaches the other windows' rows only
     *  through this. Absent from an older host. */
    left?: { roomKey: string; at: number } | null;
  };
};

/** How long commands wait for the host. An answer takes milliseconds; this
 *  leaves a busy page room without leaving the person at a dead button. */
export const ANSWER_MS = 3_000;
/** A press still waiting after this shows as a call being made. Sooner, and
 *  every healthy press would flash it before the host's own mirror lands. */
const SHOW_WAIT_MS = 150;

/** Travels as a command's last argument, to a host that says it answers. */
export type AnswerBy = { answerBy: number };

/** The call a waiting press is for, as the surfaces draw one. */
export type WaitingSeat = { roomKey: string; phase: "ringing_out" | "connecting" };

/** Commands that put a person in a call. A newer one replaces an older. */
const SEATS: Record<string, (args: any[]) => WaitingSeat> = {
  startHuddle: ([opts]) => ({ roomKey: opts.roomKey, phase: "ringing_out" }),
  joinCall: ([roomKey]) => ({ roomKey, phase: "connecting" }),
  acceptInvite: ([, roomKey]) => ({ roomKey, phase: "connecting" }),
  retryJoin: ([roomKey]) => ({ roomKey, phase: "connecting" }),
};

/** What takes a press back. */
const UNDOES: Record<string, readonly string[]> = {
  endBurst: ["startBurst"],
  endWalkie: ["startBurst", "joinWalkieLive"],
  shutWalkieDoor: ["startBurst", "joinWalkieLive"],
  leaveCall: ["joinWalkieLive", ...Object.keys(SEATS)],
};
const WALKIE_ENDS = new Set(["endBurst", "endWalkie", "shutWalkieDoor"]);

/** The command only ever closes something: a call, a microphone, a camera. */
function closes(cmd: string, args: unknown[]): boolean {
  return WALKIE_ENDS.has(cmd) || cmd === "leaveCall" || (cmd === "setMuted" && args[0] === true) || (cmd === "setCamera" && args[0] === false);
}

type Outcome = "heard" | "undone" | "silent";
type Waiting = { cmd: string; closes: boolean; seat: WaitingSeat | null; undone: boolean; settle: (outcome: Outcome) => void };
/** `silent` names the command that went unanswered; null when the shell itself
 *  said there is no host just now. `call`: what became of the call pressed for,
 *  if one was: it opens here, or nowhere, the host holding another. */
type AwayWatcher = (silent: string | null, call: "here" | "nowhere" | null) => void;

let lastAt = 0;
let hostAnswers = false;
let hostInCall = false;
let away = false;
let heardSince = false;
const ownCalls = new Set<() => boolean>();
const holdsCall = () => [...ownCalls].some((probe) => probe());
/** One deadline for all of them, the oldest's: they settle together, in order. */
let waiting: Waiting[] = [];
let answerBy = 0;
let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let shownSeat: WaitingSeat | null = null;
const awayWatchers = new Set<AwayWatcher>();
const seatWatchers = new Set<() => void>();

/** Whatever opens a microphone in this window says when it has one of its own,
 *  from the press on: the call plane its call, the walkie its burst, which has
 *  no call until the device has opened. */
export function bindOwnCall(probe: () => boolean): void {
  ownCalls.add(probe);
}

/** The host's mirror arrived. `at` is when the host published it, absent from
 *  an older host. The shell replays the last mirror to a window that opens
 *  later, and a replay says nothing about whether the host still lives. */
export function hostHeard(at: number | undefined, inCall = false): void {
  hostAnswers = at !== undefined;
  hostInCall = inCall;
  if (at !== undefined && at <= lastAt) return;
  lastAt = at ?? lastAt;
  heardSince = true;
  settleAll(() => "heard");
}

/** The host took no command, or never answered one: this window acts for
 *  itself. A call it took meanwhile stays here when the host comes back. */
export function voiceHostAway(): boolean {
  if (away && heardSince && !holdsCall()) away = false;
  return away;
}

/** The shell has a host again. A call this window opened while there was none
 *  stays here until it is over, or its microphone would go on under a row
 *  that says there is no call. */
export function hostReturned(): void {
  if (away || !holdsCall()) return;
  away = heardSince = true;
}

export function onHostAway(cb: AwayWatcher): () => void {
  awayWatchers.add(cb);
  return () => void awayWatchers.delete(cb);
}

/** The shell took no command: nothing sent before it will be answered either.
 *  `expected`: the shell had said there is a host. */
export function hostRefused(expected: boolean): void {
  giveUp(null, expected);
}

function giveUp(silent: string | null, isAway: boolean): void {
  const held = silent !== null && hostInCall;
  if (isAway && !held) {
    away = true;
    heardSince = false;
  }
  if (isAway) {
    const seat = waiting.some((w) => w.seat && !w.undone);
    for (const cb of [...awayWatchers]) cb(silent, seat ? (held ? "nowhere" : "here") : null);
  }
  settleAll((w) => (held && w.closes ? "heard" : held || w.undone ? "undone" : "silent"));
}

function settleAll(outcome: (w: Waiting) => Outcome): void {
  if (!waiting.length) return;
  const all = waiting;
  waiting = [];
  clearTimeout(giveUpTimer);
  showSeat();
  for (const w of all) w.settle(outcome(w));
}

/** Start listening for the answer to a command about to be sent. Null when
 *  the host is too old to answer, whose word is the shell's alone. */
export function expectAnswer(cmd: string, args: unknown[]): { args: unknown[]; outcome: Promise<Outcome> } | null {
  if (!hostAnswers) return null;
  const seat = SEATS[cmd]?.(args as any[]) ?? null;
  for (const w of waiting) if (UNDOES[cmd]?.includes(w.cmd) || (seat && w.seat)) w.undone = true;
  if (!waiting.length) {
    answerBy = Date.now() + ANSWER_MS;
    giveUpTimer = setTimeout(() => giveUp(waiting.find((w) => w.seat && !w.undone)?.cmd ?? waiting[0].cmd, true), ANSWER_MS);
  }
  const outcome = new Promise<Outcome>((settle) => waiting.push({ cmd, closes: closes(cmd, args), seat, undone: false, settle }));
  showSeat();
  const stamp: AnswerBy = { answerBy };
  return { args: [...args, stamp], outcome };
}

/** The call a press here is waiting on the host for, once the wait is long
 *  enough to notice. A dead button gets pressed again. */
export function waitingSeat(): WaitingSeat | null {
  return shownSeat;
}

export function onWaitingSeat(cb: () => void): () => void {
  seatWatchers.add(cb);
  return () => void seatWatchers.delete(cb);
}

function showSeat(): void {
  clearTimeout(showTimer);
  const seat = waiting.find((w) => w.seat && !w.undone)?.seat ?? null;
  const show = () => {
    if (shownSeat === seat) return;
    shownSeat = seat;
    for (const cb of [...seatWatchers]) cb();
  };
  if (seat && !shownSeat) showTimer = setTimeout(show, SHOW_WAIT_MS);
  else show();
}

/** Host: a command as it was sent, and whether it is still to be done. Past its
 *  time the window that sent it did it itself, or told the person it could not
 *  be done; only closing what this window still holds stays right. */
export function readCommand(cmd: string, sent: unknown[], now = Date.now()): { args: unknown[]; due: boolean } {
  const last = sent[sent.length - 1] as Partial<AnswerBy> | null | undefined;
  if (typeof last !== "object" || typeof last?.answerBy !== "number") return { args: sent, due: true };
  const args = sent.slice(0, -1);
  return { args, due: now <= last.answerBy || WALKIE_ENDS.has(cmd) || (closes(cmd, args) && holdsCall()) };
}

/** Host: when this mirror was published, always later than the one before. */
export function mirrorStamp(): number {
  lastAt = Math.max(Date.now(), lastAt + 1);
  return lastAt;
}

export function resetVoiceHostPulseForTests(): void {
  lastAt = 0;
  hostAnswers = hostInCall = away = heardSince = false;
  waiting = [];
  shownSeat = null;
  clearTimeout(giveUpTimer);
  clearTimeout(showTimer);
}
