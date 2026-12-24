// The calls surface of the Acme world: yesterday's #eng huddle "Webhook retry
// backoff" between Alex, Maya and Sarah, finished, with its summary, action
// items, speaker-labeled transcript and the room's thread (a typed question to
// the Webhook retries session and its answer). The calls page reads the list
// and the detail through transcripts:webListCalls / webGetCall, the thread
// through callChat:list. Mobile's Metro reaches this file, so imports stay relative.

import { formatHuddleDigest } from "@codecast/shared/contracts";
import { roomRecordingFields } from "../calls/roomRecordingFields";
import type { AcmePart } from "./parts";
import { DECISION_SESSIONS, openableOnly } from "./decisions";
import { CAPTIONS, HOUR, HUDDLE_ROOM, MIN, PEOPLE, TEAM_ID, cid, session } from "./world";

export const CALL_ID = cid("callbackoff");
export const CALL_SHORT = "cl-218";
export const CALL_TITLE = "Webhook retry backoff";
const ROOM = "channel:hero-ch-eng";
/** Yesterday afternoon, 14 minutes long. */
const STARTED_AGO = 22 * HOUR;
const LENGTH = 14 * MIN;

export const CALL_SUMMARY =
  "Failed webhooks retry with exponential backoff, 2s, 4s, 8s and 16s with jitter, five attempts, then a dead-letter queue support can replay from. Maya's replay of last week's failures showed 96% delivered by the fifth attempt. Sarah wants on-call paged only for customers on an SLA.";

export const CALL_ACTIONS = [
  "Alex: build the retry queue with exponential backoff, five attempts (ct-4182)",
  "Maya: dead-letter queue with a replay button for support (ct-4184)",
  "Sarah: page on-call when an SLA customer's webhook dead-letters (ct-4185)",
];

const who = { me: PEOPLE.me, maya: PEOPLE.maya, sarah: PEOPLE.sarah };
type Who = keyof typeof who;

/** The row the huddle left in #eng when it ended, written the way the server
 *  writes it (transcripts.scheduleHuddleDigest), so both apps draw the fixture
 *  as they draw a real digest. */
export const CALL_DIGEST = formatHuddleDigest({
  title: CALL_TITLE,
  startedAt: 0,
  endedAt: LENGTH,
  speakers: [who.me, who.maya, who.sarah].map((p) => p.name),
  summary: CALL_SUMMARY,
  actionItems: CALL_ACTIONS,
  summaryStatus: "done",
});

/** The words, in order: [speaker, seconds into the call, text]. */
const LINES: [Who, number, string][] = [
  ["me", 4, "Okay, webhook retries. Support lost two Stripe events overnight because we never retry a failed delivery."],
  ["maya", 15, "I replayed last week's failures, 1,284 of them, under a fixed schedule and under exponential backoff."],
  ["maya", 26, "Exponential with jitter got 96% delivered by the fifth attempt. Fixed every five minutes got 91, and a short blip waits the full five minutes."],
  ["sarah", 41, "How long does exponential keep going before it gives up?"],
  ["me", 47, "Two, four, eight, sixteen seconds, with jitter. Five attempts, about thirty seconds all told, then it lands in dead letters."],
  ["sarah", 58, "Fine by me, as long as it stops at five. I don't want an endpoint that's down getting hit all night."],
  ["maya", 72, "Agreed on exponential, five attempts. Support needs a way to replay what dead-letters."],
  ["me", 81, "Maya, can you take the dead-letter queue and the replay button? I'll build the retry queue."],
  ["maya", 88, "Yes, I'll take it."],
  ["sarah", 96, "And let's page on-call only for the customers on an SLA. Everyone else goes to billing-alerts in the morning."],
  ["me", 108, "Makes sense. Sarah, that one's yours. I'll file all three."],
];

const segments = (start: number) =>
  LINES.map(([w, s, text], i) => {
    const next = LINES[i + 1]?.[1] ?? s + 8;
    return { seq: i + 1, speaker_id: who[w]._id, speaker_name: who[w].name, text, t0: s * 1000, t1: (next - 1) * 1000, at: start + s * 1000 };
  });

const row = (now: number) => {
  const start = now - STARTED_AGO;
  return {
    _id: CALL_ID,
    short_id: CALL_SHORT,
    room_key: ROOM,
    status: "ended",
    idle_since: null,
    started_at: start,
    ended_at: start + LENGTH,
    title: CALL_TITLE,
    participants: [who.me, who.maya, who.sarah].map((p) => ({ id: p._id, name: p.name })),
    summary: CALL_SUMMARY,
    action_items: CALL_ACTIONS,
    summary_status: "done",
    transcribe_status: null,
    last_seq: LINES.length,
    started_by: PEOPLE.me._id,
    team_id: TEAM_ID,
    rec_shared: false,
    filmed: false,
  };
};

const RETRIES = DECISION_SESSIONS.retries;
const AGENT = { conversation_id: RETRIES._id, short_id: RETRIES.short_id, title: RETRIES.title, agent_type: RETRIES.agent_type, name: RETRIES.title, character_avatar: null, character_name: null };

/** The room's thread during the call: Alex asks the Webhook retries session, it answers. */
const thread = (now: number) => {
  const start = now - STARTED_AGO;
  return [
    { _id: cid("callchat1"), user_id: PEOPLE.me._id, user_name: PEOPLE.me.name, user_image: PEOPLE.me.image, text: `@${RETRIES.short_id} how many of last week's failures would five attempts still deliver?`, at: start + 52_000, mine: true, transcript_id: CALL_ID, agent: null, event: null },
    { _id: cid("callchat2"), user_id: PEOPLE.me._id, user_name: AGENT.name, text: "1,233 of the 1,284, 96%. The other 51 went to endpoints that stayed down past the fifth attempt, and they land in dead letters for support to replay.", at: start + 64_000, mine: false, transcript_id: CALL_ID, agent: AGENT, event: null },
  ].map((r) => ({ ...r, attachments: undefined, event_reason: null, event_guest_name: null, event_run_id: null, event_span: null }));
};

/** A call named in prose (transcripts webGetCallRef): the pill, or with seqs the excerpt card's turns. */
function callRef(a: { ref?: string; from_seq?: number; to_seq?: number }) {
  const ref = String(a?.ref ?? "").trim().toLowerCase();
  if (ref !== CALL_SHORT && ref !== CALL_ID) return null;
  const now = Date.now();
  const { _id, short_id, room_key, status, started_at, ended_at, title, participants, summary } = row(now);
  const lean = { _id, short_id, room_key, status, started_at, ended_at, title, participants, summary };
  if (a.from_seq === undefined) return { ...lean, turns: null };
  const from = Math.min(a.from_seq, a.to_seq ?? a.from_seq);
  const to = Math.max(a.from_seq, a.to_seq ?? a.from_seq);
  return { ...lean, turns: { from_seq: from, to_seq: to, more: false, segments: segments(now - STARTED_AGO).filter((x) => x.seq >= from && x.seq <= to) } };
}

const detail = (now: number) => ({
  ...row(now),
  share_token: null,
  can_share_link: true,
  recording_url: null,
  routes: [],
  sessions: [],
  guests: [],
  segments: segments(now - STARTED_AGO),
});

/** A session asked what the huddle agreed: it answers with the call and the two lines that settled it. */
export const RECAP_SESSION = { _id: cid("scallrecap"), short_id: "jx7c9rq", title: "Retry policy recap", agent_type: "claude_code" };

/** The transcript lines (seq) where Maya and Sarah settled the cap. */
const AGREED = LINES.findIndex(([w, , t]) => w === "maya" && t.startsWith("Agreed")) + 1;

const RECAP_TRANSCRIPT = (now: number) => [
  { _id: "hero-cr-m1", role: "user", content: "What did we agree on yesterday's call about the webhook retries?", timestamp: now - 3 * MIN },
  {
    _id: "hero-cr-m2",
    role: "assistant",
    content: `On ${CALL_SHORT} you settled on exponential backoff, five attempts at 2s, 4s, 8s and 16s with jitter. Sarah set the limit and Maya agreed:\n\n${CALL_SHORT}:${AGREED - 1}-${AGREED}\n\nMaya took the dead-letter queue and its replay button, and Sarah took paging on-call for SLA customers.`,
    timestamp: now - 2 * MIN,
  },
];

/* ── A voice note recorded on one phone, its voices told apart ── */

/** Alex's phone on the table with Maya and a guest from Northwind: three
 *  voices (spk:<n>). Alex is named by a person, Maya by a voice match not yet
 *  confirmed, and the guest is unknown. Opened by id (the phone's
 *  /recording/<id>), not listed, so the calls list shots stay as they are. */
export const VOICE_NOTE_ID = cid("voicenote");
const NOTE_AGO = 3 * HOUR;
const NOTE_LINES: [number, number, string][] = [
  [0, 2, "Thanks for coming in. We wanted to walk through how the webhook retries will work for Northwind."],
  [2, 11, "Sure. Our worry is the overnight gap. Last month we missed a batch of payment events and found out a day later."],
  [1, 22, "That's the case we built for. A failed delivery retries five times with backoff, about thirty seconds in all."],
  [1, 31, "Anything still failing lands in a dead-letter queue, and support can replay it with one button."],
  [2, 41, "Would we see those? Our on-call wants to know the same night."],
  [0, 49, "You're on an SLA, so a dead-lettered webhook pages our on-call and we email yours."],
  [2, 58, "That works. Can we get the replay button too, on our side?"],
  [1, 66, "Not in the first version. I'll write it up as a follow-up and send you the ticket."],
  [0, 74, "Great. We'll turn it on for your account next week."],
];
const noteSegments = () =>
  NOTE_LINES.map(([n, s, text], i) => ({
    seq: i + 1,
    speaker_id: `spk:${n}`,
    speaker_name: `Speaker ${n + 1}`,
    text,
    t0: s * 1000,
    t1: ((NOTE_LINES[i + 1]?.[1] ?? s + 7) - 1) * 1000,
  }));
const noteDetail = (now: number) => ({
  ...row(now),
  _id: VOICE_NOTE_ID,
  short_id: "cl-221",
  room_key: "rec:acme-voice-note-1",
  started_at: now - NOTE_AGO,
  ended_at: now - NOTE_AGO + 82_000,
  title: "Northwind webhook walkthrough",
  participants: [],
  summary: "Walked Northwind through webhook retries: five attempts with backoff, then a dead-letter queue that pages on-call for SLA customers. They asked for the replay button on their side; it is a follow-up.",
  action_items: ["Maya: write up a customer-side replay button for Northwind", "Alex: turn retries on for Northwind next week"],
  last_seq: NOTE_LINES.length,
  share_token: null,
  can_share_link: true,
  recording_url: null,
  routes: [],
  sessions: [],
  guests: [],
  segments: noteSegments(),
  speaker_names: { [PEOPLE.me._id]: PEOPLE.me.name, [PEOPLE.maya._id]: PEOPLE.maya.name },
  speakers: [
    { key: "spk:0", user_id: PEOPLE.me._id, source: "person" },
    { key: "spk:1", user_id: PEOPLE.maya._id, source: "voice", score: 0.82 },
    { key: "spk:2", source: "voice" },
  ],
});

/* ── The live #eng huddle (the core's LIVE_ROOMS), joined from this window ── */

export const LIVE_ID = cid("calllive");
const LIVE_STARTED = 6 * MIN;

/** The live words so far, oldest first, ending on the core's captions. */
const liveSegments = (now: number) => {
  const start = now - LIVE_STARTED;
  const early: [Who, number, string][] = [
    ["maya", 20, "The replay numbers are in. Exponential backoff gets 96% of failed webhooks delivered by the fifth try."],
    ["me", 34, "Good. The retry queue is in review, I'll ask the session what's left."],
  ];
  const head = early.map(([w, s, text], i) => ({ seq: i + 1, speaker_id: who[w]._id, speaker_name: who[w].name, text, t0: s * 1000, t1: (s + 9) * 1000, at: start + s * 1000 }));
  const tail = CAPTIONS(now).tail.map((c, i) => ({ seq: head.length + i + 1, speaker_id: c.speaker_id, speaker_name: c.speaker_name, text: c.text, t0: c.at - start, t1: c.at - start + 5000, at: c.at }));
  return [...head, ...tail];
};

const liveRoutes = [{ kind: "session", target: RETRIES._id, mode: "live", added_by: PEOPLE.me._id }];

const liveDetail = (now: number) => ({
  ...row(now),
  _id: LIVE_ID,
  short_id: "cl-219",
  room_key: HUDDLE_ROOM,
  status: "live",
  started_at: now - LIVE_STARTED,
  ended_at: null,
  title: null,
  summary: null,
  action_items: [],
  summary_status: null,
  started_by: PEOPLE.sarah._id,
  share_token: null,
  can_share_link: true,
  recording_url: null,
  routes: liveRoutes,
  sessions: [],
  guests: [],
  segments: liveSegments(now),
});

/** Whether the live huddle is being recorded (__acmeScene.recordedHuddle): its run, filed under
 *  the first seat, as a team that records every huddle has it (callRecordingStart). */
let filming = false;
const LIVE_RUN = { status: "recording" as const, run_id: cid("liverun"), started_by: { id: PEOPLE.sarah._id, name: PEOPLE.sarah.name } };

/** The live room's thread: Alex asks the Webhook retries session, it answers as an agent. */
const liveThread = (now: number) =>
  [
    ...(filming ? [{ _id: cid("livechat0"), user_id: PEOPLE.sarah._id, user_name: PEOPLE.sarah.name, text: "", at: now - LIVE_STARTED + 4_000, mine: false, agent: null, event: "record_on", event_reason: "default", event_run_id: LIVE_RUN.run_id }] : []),
    { _id: cid("livechat1"), user_id: PEOPLE.me._id, user_name: PEOPLE.me.name, user_image: PEOPLE.me.image, text: `@${RETRIES.short_id} what's left before the retry queue can ship?`, at: now - 3 * MIN, mine: true, agent: null },
    { _id: cid("livechat2"), user_id: PEOPLE.me._id, user_name: AGENT.name, text: "Two tests on the five-attempt limit, then review. PR #482 is up; I'll post in #eng when it merges.", at: now - 2 * MIN - 30_000, mine: false, agent: AGENT },
  ].map((r) => ({ transcript_id: LIVE_ID, attachments: undefined, event: null, event_reason: null, event_guest_name: null, event_run_id: null, event_span: null, ...r }));

const seat = (p: { _id: string; name: string; image: string }, joinedAgo: number, now: number) => ({ user_id: p._id, user_name: p.name, user_image: p.image, muted: false, joined_at: now - joinedAgo });

export const CALLS_PART: AcmePart = {
  name: "calls",
  seed: (s, now) => {
    (globalThis as any).__acmeScene = {
      ...(globalThis as any).__acmeScene,
      /** Alex in the live #eng huddle with Sarah and Maya: the seats, and this window's call connected. */
      huddle() {
        const st = (globalThis as any).__inboxStore?.getState?.() ?? s;
        const t = Date.now();
        st.syncTable("callOccupancy", { [HUDDLE_ROOM]: [seat(PEOPLE.sarah, LIVE_STARTED, t), seat(PEOPLE.me, 4 * MIN, t), seat(PEOPLE.maya, 5 * MIN, t)] });
        st.setCallState({ phase: "connected", roomKey: HUDDLE_ROOM, muted: false, micDenied: false });
      },
      /** The same huddle in a team that records every one: the room filming since its first seat. */
      recordedHuddle() {
        const st = (globalThis as any).__inboxStore?.getState?.() ?? s;
        const t = Date.now();
        filming = true;
        const run = { ...LIVE_RUN, requested_at: t - LIVE_STARTED + 4_000, started_at: t - LIVE_STARTED + 6_000 };
        st.syncTable("callRooms", [
          { _id: HUDDLE_ROOM, locked: false, transcribe_off: false, transcribe_off_at: null, ...roomRecordingFields({ recording: true, recording_configured: true, recording_run: run }) },
        ]);
        (globalThis as any).__acmeScene.huddle();
      },
    };
    openableOnly(s, [session(now, RECAP_SESSION, { ago: 2 * MIN, waiting: "done", project: "~/src/billing", messages: 2, state: "Answered what the retry huddle agreed" })]);
    s.applyTailMessages(RECAP_SESSION._id, 0, RECAP_TRANSCRIPT(now) as any, null);
  },
  answers: {
    "transcripts:webListCalls": () => [row(Date.now())],
    "transcripts:webGetCall": (a) =>
      a?.transcript_id === CALL_ID
        ? detail(Date.now())
        : a?.transcript_id === LIVE_ID
          ? liveDetail(Date.now())
          : a?.transcript_id === VOICE_NOTE_ID
            ? noteDetail(Date.now())
            : null,
    // Settings › Voice: Alex has opted in and has samples from past recordings.
    "voiceprints:myVoiceprint": () => ({ count: 6, seconds: 214, last_added_at: Date.now() - 2 * 86_400_000 }),
    "transcripts:webGetCallRef": callRef,
    "callChat:list": (a) => (a?.transcript_id === CALL_ID ? thread(Date.now()) : a?.room_key === HUDDLE_ROOM ? liveThread(Date.now()) : []),
    // The live huddle's words, its transcript and the session it hears (the core's captions, with the room's ids).
    "transcripts:getLive": () => {
      const now = Date.now();
      return { ...CAPTIONS(now), transcript_id: LIVE_ID, started_at: now - LIVE_STARTED, team_id: TEAM_ID, routes: liveRoutes };
    },
  },
};
