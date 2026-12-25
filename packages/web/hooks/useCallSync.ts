import { useCallback, useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useConvexSync } from "./useConvexSync";
import { useCallBaseFeeds } from "./useCallBaseFeeds";
import { admitKnock, autoScribe, bindConvex } from "../lib/calls/callManager";
import { isDeliberateRoom, subscribeDeliberateRoom } from "../lib/calls/deliberateRoom";
import { guestsStillWaiting, syncGuestWaitingToasts, syncKnockToasts, type KnockAnswers } from "../lib/calls/knockToasts";
import { joinCall } from "../lib/calls/actions";
import { admitGuest, denyGuest } from "../lib/calls/guestDoorActions";
import { getCallStageOpen, useCallStageOpen } from "../lib/calls/callStage";
import { getScribeStatus, setScribeFeedTargets, stopScribe, subscribeScribe } from "../lib/calls/transcription";
import { decideAutoScribe, type AutoScribeInput } from "../lib/calls/autoScribe";
import { traceScribeDecision } from "../lib/calls/scribeTrace";
import { useScribeLeaseLapsed } from "../lib/calls/scribeLease";
import { feedTargetsOf } from "../lib/calls/scribePacing";
import { channelRoomKey, MAX_OCCUPANCY_ROOMS, sessionRoomKey } from "@codecast/shared/contracts";
import { channelRowRoomKey } from "../lib/chatViews";
import { soundRoomKnock } from "../lib/sounds";
import { isNotificationLeader, notifyNative } from "../lib/desktop";

import { useWatchEffect } from "./useWatchEffect";
import { teamMembersOf } from "../lib/activeTeam";
// The huddles data pump, mounted once app-wide (DashboardLayout, beside
// useChatToasts). Renders nothing; binds the Convex client into callManager
// and syncs three store fields:
//   callConfig     is calling even configured (gates every affordance)
//   myCalls        invites ringing at/from me + my room membership
//   callOccupancy  live rosters for the rooms currently on screen
//   liveRooms      every huddle running in my teams (open rooms + lock state)
//   roomKnocks     who is waiting at the door of the room I'm seated in
//   guestsWaiting  guests on my links, at the door of a room nobody is in
// All of these queries ENRICH surfaces that render fine without them, so they go
// through useQueryNoThrow — a deploy gap must never ErrorBoundary the shell.
export function useCallSync(): void {
  const convex = useConvex();
  useWatchEffect(() => {
    bindConvex(convex);
  }, [convex]);

  // Config, my calls and the live rooms: the platform-neutral feeds.
  const { enabled } = useCallBaseFeeds();

  // Occupancy for what's on screen: every teammate's current room (the strip
  // hue + hover card) plus the visible session's room (header chip). Channel
  // rails pass their own keys through the same query via OccupancyChip.
  const s = useTrackedStore([
    (st: any) => teamMembersOf(st).map((m: any) => m.in_room_key).filter(Boolean).sort().join("|"),
    (st: any) => st.currentSessionId,
    (st: any) => st.call.roomKey,
    (st: any) => st.call.phase,
    (st: any) =>
      (st.chatRail ?? [])
        .map((r: any) => {
          const ch = st.chatChannels?.[r.channel_id];
          return `${r.channel_id}:${ch?.kind ?? ""}:${ch?.dm_key ?? ""}:${(r.member_ids ?? []).join(",")}`;
        })
        .join("|"),
    (st: any) => st.currentUser?._id,
  ]);
  const roomKeys = useMemo(() => {
    // In order of need: the server answers for MAX_OCCUPANCY_ROOMS and drops
    // the rest, and a rail with many DMs is longer than that.
    const keys = new Set<string>();
    // The room I'M in, always. The dock's roster and the choice to transcribe
    // read it, and neither may depend on a teammate's heartbeat or on how many
    // chats I have.
    if (s.call.roomKey) keys.add(s.call.roomKey);
    const current = s.currentSessionId && s.getConvexId(s.currentSessionId);
    if (current) keys.add(sessionRoomKey(current));
    for (const m of teamMembersOf(s)) if (m?.in_room_key) keys.add(m.in_room_key);
    // Chat rooms. A DM or group thread huddles in the room of its member set,
    // a channel in its own. channelRowRoomKey derives the roster exactly the
    // way the chips' view layer does (dm_key first), so the keys fetched here
    // are the keys the chips subscribe to. A room past the cap still shows its
    // people when a huddle runs there, from the live rooms list (roomRoster).
    const viewer = String(s.currentUser?._id ?? "");
    for (const r of s.chatRail ?? []) {
      const ch = r?.channel_id && s.chatChannels?.[r.channel_id];
      if (!ch) continue;
      keys.add(channelRowRoomKey(ch, r, viewer, teamMembersOf(s)));
    }
    return [...keys].slice(0, MAX_OCCUPANCY_ROOMS).sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamMembersOf(s), s.currentSessionId, s.call.roomKey, s.chatRail, s.chatChannels, s.currentUser?._id]);

  const { data: occupancy } = useQueryNoThrow(
    api.calls.getRoomOccupancy,
    enabled && roomKeys.length > 0 ? { room_keys: roomKeys } : "skip",
  );
  useConvexSync(occupancy, useCallback((d: any) => {
    useInboxStore.getState().syncTable("callOccupancy", d);
  }, []));

  // Who is waiting at MY door. Readable only from inside the room, so it is
  // subscribed only while seated; leaving the room falls back to the stable
  // empty list, which clears the knocks the dock was showing.
  const seatedRoomKey = s.call.phase === "connected" ? s.call.roomKey : null;
  const { data: knocks } = useQueryNoThrow(
    api.calls.getRoomKnocks,
    // `guests`: this client answers a guest's knock with admitGuest (RoomDoor).
    enabled && seatedRoomKey ? { room_key: seatedRoomKey, guests: true } : "skip",
  );
  // Every huddle transcribes. While seated, watch who is running the room's
  // transcript and ask to scribe when nobody is (or when the scribe's seat is
  // gone); yield a run that was adopted away from us. The server arbitrates
  // (transcripts.start), so two clients asking at once cannot both win.
  const { data: liveTranscript } = useQueryNoThrow(
    api.transcripts.getLive,
    enabled && seatedRoomKey ? { room_key: seatedRoomKey, tail: 1 } : "skip",
  );
  // The agents the transcript feeds, handed to the scribe so its flush
  // cadence can wait on their turns (scribeEngine WORKING_HOLD_MS). Routes
  // are the server's list, so an agent anyone added mid-call counts.
  const feedTargetsSig = feedTargetsOf(liveTranscript as any).join("|");
  useWatchEffect(() => {
    setScribeFeedTargets(feedTargetsSig ? feedTargetsSig.split("|") : []);
  }, [feedTargetsSig]);
  const scribeActive = useSyncExternalStore(subscribeScribe, () => getScribeStatus().active, () => false);
  const scribeStartedAt = useSyncExternalStore(subscribeScribe, () => getScribeStatus().startedAt, () => null);
  const roster = useTrackedStore([
    (st: any) => (seatedRoomKey ? (st.callOccupancy[seatedRoomKey] ?? []) : []).map((m: any) => String(m.user_id)).sort().join("|"),
    (st: any) => !!(seatedRoomKey && st.callRooms[seatedRoomKey]?.transcribe_off),
    (st: any) => (seatedRoomKey && st.callRooms[seatedRoomKey]?.transcribe_off_at) || null,
  ]);
  const rosterSig = seatedRoomKey
    ? (roster.callOccupancy[seatedRoomKey] ?? []).map((m: any) => String(m.user_id)).sort().join("|")
    : "";
  const roomFlags = seatedRoomKey ? roster.callRooms[seatedRoomKey] : undefined;
  const transcribeOff = !!roomFlags?.transcribe_off;
  const transcribeOffAt: number | null = roomFlags?.transcribe_off_at ?? null;
  const meId = s.currentUser?._id ? String(s.currentUser._id) : null;
  // "": a live record with no scribe yet (getLive's started_by null), kept
  // apart from null (no record) in one primitive so the effect's deps stay
  // a string compare.
  const liveStartedBy =
    liveTranscript === undefined ? undefined : liveTranscript ? (liveTranscript.started_by ? String(liveTranscript.started_by) : "") : null;
  const liveBeatAt: number | null = (liveTranscript as any)?.scribe_beat_at ?? null;
  const scribeLapsed = useScribeLeaseLapsed(
    liveStartedBy && liveBeatAt !== null ? `${liveStartedBy}|${liveBeatAt}` : null,
    !scribeActive,
  );
  const deliberate = useSyncExternalStore(subscribeDeliberateRoom, () => isDeliberateRoom(seatedRoomKey), () => false);
  useWatchEffect(() => {
    const input: AutoScribeInput = {
      roomKey: seatedRoomKey,
      connected: !!seatedRoomKey,
      deliberate,
      transcribeOff,
      transcribeOffAt,
      scribeStartedAt,
      rosterIds: rosterSig ? rosterSig.split("|") : [],
      meId,
      live: liveStartedBy === undefined ? undefined : liveStartedBy === null ? null : { startedBy: liveStartedBy || null },
      scribeActive,
      scribeLapsed,
    };
    const verdict = decideAutoScribe(input);
    traceScribeDecision(input, verdict);
    if (verdict === "start" && seatedRoomKey) autoScribe(seatedRoomKey);
    else if (verdict === "yield") void stopScribe({ keepLive: true });
    else if (verdict === "stop") void stopScribe();
  }, [seatedRoomKey, deliberate, transcribeOff, transcribeOffAt, scribeStartedAt, rosterSig, meId, liveStartedBy, scribeActive, scribeLapsed]);

  useConvexSync(seatedRoomKey ? knocks : NO_KNOCKS, useCallback((d: any) => {
    // The sound belongs to the knock ARRIVING, not to a surface being
    // mounted: someone at the door must be audible whether or not the dock
    // is on screen.
    // Keyed by person AND time: a re-knock refreshes one row rather than
    // adding a second, so a knocker's second attempt differs from their first
    // only in created_at. The person alone would announce them once, ever.
    const key = (k: any) => `${k.from_user}:${k.created_at}`;
    const fresh = (d as any[]).filter((k) => !heardKnocks.has(key(k)));
    heardKnocks = new Set((d as any[]).map(key));
    for (const knock of fresh) soundRoomKnock(`${seatedRoomKey}:${key(knock)}`);
    // The door's one home first: a knock answered here is held off the list
    // (localFirst) until the server agrees, and the toasts read that list,
    // so an answered knock's toast is not put back by a stale push.
    useInboxStore.getState().syncTable("roomKnocks", d);
    // And something to press when the stage (where the door is) is closed.
    knockToastIds = syncKnockToasts({
      roomKey: seatedRoomKey ?? "",
      current: useInboxStore.getState().roomKnocks ?? [],
      fresh,
      shown: knockToastIds,
      stageOpen: getCallStageOpen(),
      answers: KNOCK_ANSWERS,
      leader: isNotificationLeader(),
      notify: notifyKnock,
    });
  }, [seatedRoomKey]));
  // Guests waiting on my links at a room NOBODY is in: no door shows them,
  // so they are a toast with Join on it, a system banner for a window that
  // is behind others, and a row in Live now (useGuestsWaiting). Telling the
  // person is what lets the guest's page say "we let them know" (`told`).
  const { data: guestsWaiting } = useQueryNoThrow(api.callGuests.listGuestsWaiting, enabled ? {} : "skip");
  const tellWaiting = useCallback(() => {
    waitingToastIds = syncGuestWaitingToasts({
      waiting: guestsStillWaiting(useInboxStore.getState().guestsWaiting ?? [], Date.now(), seatedRoomKey),
      shown: waitingToastIds,
      join: (roomKey) => void joinCall(roomKey, { intent: "deliberate" }),
      told: (guest_ids) => {
        soundRoomKnock(`guest-waiting:${guest_ids.join(",")}`);
        void convex.mutation(api.callGuests.noteGuestsWaitingShown, { guest_ids }).catch(() => {});
      },
      leader: isNotificationLeader(),
      notify: notifyKnock,
    });
  }, [convex, seatedRoomKey]);
  useConvexSync(guestsWaiting, useCallback((d: any) => {
    if (!Array.isArray(d)) return;
    useInboxStore.getState().syncTable("guestsWaiting", d);
    tellWaiting();
  }, [tellWaiting]));
  // A guest who closes the page stops beating, and nothing pushes that: the
  // lease running out is a clock, so while anybody is listed the toasts are
  // checked against it. Sitting down in their room clears them the same way.
  const anyWaiting = useInboxStore((st: any) => (st.guestsWaiting?.length ?? 0) > 0);
  useWatchEffect(() => {
    tellWaiting();
    if (!anyWaiting) return;
    const t = setInterval(tellWaiting, 10_000);
    return () => clearInterval(t);
  }, [anyWaiting, tellWaiting]);

  // Opening the stage puts the door on screen: its toasts step aside. Closing
  // it on a knock nobody answered brings the toast back, since the door went
  // with the stage (no second system banner: that one already went up).
  const stageOpen = useCallStageOpen();
  useWatchEffect(() => {
    if (stageOpen) {
      if (knockToastIds.size === 0) return;
      knockToastIds = syncKnockToasts({ roomKey: "", current: [], fresh: [], shown: knockToastIds, stageOpen, answers: KNOCK_ANSWERS });
      return;
    }
    if (!seatedRoomKey) return;
    const current = useInboxStore.getState().roomKnocks ?? [];
    if (current.length === 0) return;
    knockToastIds = syncKnockToasts({
      roomKey: seatedRoomKey,
      current,
      fresh: current,
      shown: knockToastIds,
      stageOpen,
      answers: KNOCK_ANSWERS,
      leader: isNotificationLeader(),
    });
  }, [stageOpen]);
}

// Stable empty list: passing a fresh [] would re-apply on every render.
const NO_KNOCKS: any[] = [];
// Knockers already announced, so a heartbeat re-push doesn't knock twice.
let heardKnocks = new Set<string>();
// The knock toasts up right now (lib/calls/knockToasts).
let knockToastIds = new Set<string>();
// And the toasts for guests waiting where nobody is.
let waitingToastIds = new Set<string>();

/** A knock as a system banner, for the person whose window is behind others.
 *  notifyNative decides whether they are already looking, and collapses the
 *  same knock reported by several windows into one banner by its key. */
function notifyKnock(title: string, body: string, key: string): void {
  void notifyNative(title, body, { key, kind: "call" });
}

// A toast's answers are the door's own: the same store actions, so a knock
// answered from a toast leaves the door in every surface at once.
const KNOCK_ANSWERS: KnockAnswers = {
  admitPerson: (roomKey, userId) => void admitKnock(roomKey, userId),
  admitGuest: (guestId, name) => void admitGuest(guestId, name, toast.error),
  denyGuest: (guestId) => void denyGuest(guestId, false, toast.error),
};

export { channelRoomKey, sessionRoomKey };
