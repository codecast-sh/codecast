// Telling the people being recorded (sd-7532, Ashot, 2026-12-21).
//
// A Slack huddle in a channel connected to codecast is told in its own
// thread: Codecast posts "Codecast is recording this huddle for <name>." the
// moment the recording starts. Any other huddle (a DM, a channel codecast is
// not in) and a meeting in a room have no thread to post in, so the person
// recording is asked whether everyone knows, and nothing starts until they
// say yes.
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { markHuddleUntold, startRecording } from "./recorder";
import { HUDDLE_ASK } from "./recordingAsk";

const api = _api as any;

const LOOKUP_MS = 5_000;
/** How long the notice may take to reach Slack before the person is told it
 *  did not, and how often it is checked meanwhile. */
const NOTICE_WAIT_MS = 20_000;
const NOTICE_POLL_MS = 1_500;

type Convex = { query?: (ref: any, args: any) => Promise<any>; mutation: (ref: any, args: any) => Promise<any> };

export type OfferedStart =
  | { kind: "started"; transcriptId: string; announcedIn: string | null }
  | { kind: "ask"; question: string }
  | { kind: "failed" };

/**
 * Start recording a meeting the desktop shell offered. A Slack huddle the
 * server can find (a connected channel, this person in it) starts and is
 * announced in its thread; one it cannot find comes back as a question unless
 * the person already answered it (`confirmed`). Every other meeting app starts
 * as it always has.
 */
export async function startOfferedRecording(convex: Convex | null, app: string, confirmed = false): Promise<OfferedStart> {
  if (app !== "slack" || confirmed) {
    const id = await startRecording();
    return id ? { kind: "started", transcriptId: id, announcedIn: null } : { kind: "failed" };
  }
  // A lookup that has not answered in LOOKUP_MS is a huddle nobody can be
  // told about: the person is in the huddle now, so ask rather than wait.
  const huddle: { huddle_id: string; channel_name: string | null } | null = convex?.query
    ? await within(convex.query(api.slackHuddles.myActiveHuddle, {}).catch(() => null), LOOKUP_MS)
    : null;
  if (!huddle) return { kind: "ask", question: HUDDLE_ASK };
  const id = await startRecording();
  if (!id) return { kind: "failed" };
  // The recording is already the person's answer, so it keeps going whatever
  // happens to the notice; a notice that did not post shows on the recording
  // itself, so the person can tell the huddle or stop.
  void watchNotice(convex!, id, huddle.huddle_id);
  return { kind: "started", transcriptId: id, announcedIn: huddle.channel_name };
}

/** Announce, then wait for Slack's answer; anything short of "posted" in
 *  NOTICE_WAIT_MS marks the recording untold. The one deadline covers every
 *  call it waits on: with no connection the client never answers at all.
 *  Exported for tests. */
export async function watchNotice(
  convex: Convex,
  transcriptId: string,
  huddleId: string,
  opts: { waitMs?: number; pollMs?: number; untold?: (id: string) => void } = {},
): Promise<boolean> {
  const deadline = Date.now() + (opts.waitMs ?? NOTICE_WAIT_MS);
  const posted = await within(noticePosted(convex, transcriptId, huddleId, deadline, opts.pollMs ?? NOTICE_POLL_MS), deadline - Date.now());
  if (!posted) (opts.untold ?? markHuddleUntold)(transcriptId);
  return !!posted;
}

async function noticePosted(convex: Convex, transcriptId: string, huddleId: string, deadline: number, pollMs: number): Promise<boolean> {
  try {
    await convex.mutation(api.slackHuddles.announceRecording, { transcript_id: transcriptId, huddle_id: huddleId });
  } catch {
    return false;
  }
  while (Date.now() < deadline) {
    const state = convex.query ? await convex.query(api.slackHuddles.recordingNoticeState, { transcript_id: transcriptId }).catch(() => null) : null;
    if (state === "posted") return true;
    if (state === "failed") return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

/** The answer, or null once `ms` pass without one. */
function within<T>(answer: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}
