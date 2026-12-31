import { useMemo } from "react";
import { dmRoomKey } from "@codecast/shared/contracts";
import { joinCall, knockRoom, ringInto } from "../../lib/calls/actions";
import { requestHuddleStart } from "../../lib/calls/huddleStart";
import { callRoomOf } from "../../lib/faces/faceRow";
import { useFaceRowSelect } from "../../hooks/useFaceRow";
import type { LiveRoomRow } from "../../hooks/useLiveRooms";
import { useDesktopWindowRole } from "../../hooks/useDesktopWindowRole";
import { showCallPanel, voiceHostElsewhere } from "../../lib/desktop";
import { JOIN_MEDIA } from "../../lib/calls/joinPrefs";
import { huddleInOtherWindow } from "../../lib/calls/huddleWindow";
import { getWalkieStatus, onOwnCall, walkieCallState } from "../../lib/calls/walkie";

/** The call this window holds (the host's, mirrored), or null. Read beside
 *  the face row, which wakes on every change of the call plane. */
const callHereOf = (): string | null => {
  const call = walkieCallState();
  return call.phase === "idle" ? null : call.roomKey ?? null;
};

export interface MemberHuddle {
  /** The word on the control: Join huddle · Switch huddle · In huddle · Huddle · Knock · Knocked. */
  label: string;
  title: string;
  /** The knock is already at the door: a state, not a gesture. */
  waiting: boolean;
  go: () => void;
  /** No gesture belongs here: your own card while you are on somebody
   *  else's call (a huddle with yourself would pull you out of it). */
  hidden?: boolean;
}

/**
 * One gesture for "get into a huddle with this person", wherever their face is.
 *
 * On a call of the viewer's own, the control adds them to it: a ring into
 * the room the viewer is already in. A fresh DM huddle there would pull the
 * viewer off their call.
 *
 * In a huddle the viewer may join (`in_room_key` is only sent when they may):
 * the control becomes "join them" — ringing someone out of the room they are
 * sitting in is the one wrong gesture. A LOCKED huddle sends no room key at
 * all, so the live-rooms list is what finds it, and the control knocks: the
 * same gesture, one door further out. Otherwise, one click rings them.
 *
 * On your own card it is a huddle with yourself: the room of one
 * (`dm:<you>`), rung to nobody, joined when it is already live.
 *
 * `room` is passed IN rather than subscribed to here, so a roster of twenty
 * rows shares the one live-rooms subscription its list already holds.
 */
export function useMemberHuddle(
  member: any,
  viewerId: string,
  room: LiveRoomRow | null,
  displayName: string,
): MemberHuddle {
  useDesktopWindowRole();
  const elsewhere = huddleInOtherWindow();
  const memberId = String(member?._id ?? "");
  const inRoomKey: string | undefined = member?.in_room_key;
  const lockedRoom = !inRoomKey && room?.locked ? room : null;
  const knocked = !!lockedRoom?.knocked;
  const lockedRoomKey = lockedRoom?.roomKey;
  // Their own huddle wins: ringing someone out of the room they sit in is the
  // one wrong gesture, and "Join huddle" is already the way to them.
  const myCall = useFaceRowSelect(callRoomOf);
  const self = !!memberId && memberId === viewerId;
  const addTo = myCall && !inRoomKey && !elsewhere && !self ? myCall : null;
  // Your own card: a huddle with yourself, in the people room of one. It is
  // live when you sit in it anywhere (another window, the phone).
  const ownRoom = self ? dmRoomKey(viewerId) : null;
  // The room this window's call plane holds; your room of one seated only on
  // another device (the phone) is still one to join from here.
  const callHere = useFaceRowSelect(callHereOf);
  const ownCall = useFaceRowSelect(onOwnCall);
  const sendingTo = useFaceRowSelect(() => getWalkieStatus().sending?.roomKey ?? null);
  const ownRoomLive = !!ownRoom && room?.roomKey === ownRoom;

  // With a voice host the host holds every call and its room is mirrored
  // here, so "which room is my call in" has an answer even when this window
  // holds nothing. On an older shell the panel's room is unknown here.
  const callKnown = voiceHostElsewhere() || !!callHere;
  return useMemo(() => {
    const gesture = memberHuddleGesture({
      elsewhere, callHere, callKnown, ownCall, sendingTo, ownRoom, ownRoomLive, myCall, addTo,
      inRoomKey, lockedRoomKey, knocked, displayName,
    });
    const act = gesture.act;
    const go = () => {
      switch (act.kind) {
        case "show-call": void showCallPanel(); return;
        case "join": void joinCall(act.roomKey, { intent: "deliberate", ...(act.switchRoom ? { switchRoom: true } : {}) }); return;
        case "ring-into": void ringInto(act.roomKey, [memberId]); return;
        case "knock": void knockRoom(act.roomKey); return;
        case "start-own": requestHuddleStart({ roomKey: act.roomKey, hint: "Only you" }); return;
        case "start-dm": requestHuddleStart({ roomKey: dmRoomKey(viewerId, memberId), toUserIds: [memberId] }); return;
        case "none": return;
      }
    };
    const { act: _act, ...rest } = gesture;
    return { ...rest, go };
  }, [inRoomKey, lockedRoomKey, knocked, displayName, viewerId, memberId, elsewhere, addTo, ownRoom, ownRoomLive, myCall, callHere, callKnown, ownCall, sendingTo]);
}

export type MemberHuddleAct =
  | { kind: "show-call" }
  /** `switchRoom`: I am in another room, and the press leaves it. */
  | { kind: "join"; roomKey: string; switchRoom?: boolean }
  | { kind: "ring-into"; roomKey: string }
  | { kind: "knock"; roomKey: string }
  | { kind: "start-own"; roomKey: string }
  | { kind: "start-dm" }
  | { kind: "none" };

export type MemberHuddleGesture = Omit<MemberHuddle, "go"> & { act: MemberHuddleAct };

/**
 * What the control says and does, from the facts the hook reads.
 *
 * `elsewhere` (a call window of this machine holds a room) turns the control
 * into "Open huddle", the way back to that call, but ONLY when it is the
 * member's room or the room is unknown here. When they sit in a different
 * room, raising my own call is a dead end: the card would keep offering my
 * call while the person tries to reach theirs. The control joins their room
 * instead, and the join leaves my current one (calls.joinRoom keeps one seat
 * per person).
 */
export function memberHuddleGesture(f: {
  elsewhere: boolean;
  /** The room my call is in, as this window knows it. */
  callHere: string | null;
  /** Whether `callHere` is an answer (a voice host mirrors its call). */
  callKnown: boolean;
  /** `callHere` is a call I am on, not a burst's seat or a failed join. */
  ownCall: boolean;
  /** A switch also ends a voice message being recorded in another room. */
  sendingTo?: string | null;
  ownRoom: string | null;
  ownRoomLive: boolean;
  myCall: string | null;
  addTo: string | null;
  inRoomKey: string | undefined;
  lockedRoomKey: string | undefined;
  knocked: boolean;
  displayName: string;
}): MemberHuddleGesture {
  const theirOtherRoom = !!f.inRoomKey && f.callKnown && f.inRoomKey !== f.callHere;
  if (f.elsewhere && !theirOtherRoom) {
    return { label: "Open huddle", title: "Show the huddle window", waiting: false, act: { kind: "show-call" } };
  }
  if (f.ownRoom) {
    if (f.callHere === f.ownRoom) return { label: "In huddle", title: "You are in your huddle", waiting: true, act: { kind: "none" } };
    if (f.myCall && f.myCall !== f.ownRoom) return { label: "Huddle", title: "", waiting: true, hidden: true, act: { kind: "none" } };
    return f.ownRoomLive
      ? { label: "Join huddle", title: `Join your huddle ${JOIN_MEDIA}`, waiting: false, act: { kind: "join", roomKey: f.ownRoom } }
      : { label: "Huddle", title: "Start a huddle with just you", waiting: false, act: { kind: "start-own", roomKey: f.ownRoom } };
  }
  if (f.addTo) {
    return { label: "Add to call", title: `Ring ${f.displayName} into your call`, waiting: false, act: { kind: "ring-into", roomKey: f.addTo } };
  }
  if (f.inRoomKey) {
    if (f.ownCall && f.callHere === f.inRoomKey) {
      return { label: "In huddle", title: `You are in this huddle with ${f.displayName}`, waiting: true, act: { kind: "none" } };
    }
    const speakingElsewhere = !!f.sendingTo && f.sendingTo !== f.inRoomKey;
    const switchRoom = speakingElsewhere || (f.ownCall && !!f.callHere && f.callHere !== f.inRoomKey);
    const act: MemberHuddleAct = { kind: "join", roomKey: f.inRoomKey, ...(switchRoom ? { switchRoom } : {}) };
    return switchRoom
      ? { label: "Switch huddle", title: speakingElsewhere ? `End your voice message and join the huddle ${JOIN_MEDIA}` : `Leave your call and join theirs ${JOIN_MEDIA}`, waiting: false, act }
      : { label: "Join huddle", title: `Join the huddle ${JOIN_MEDIA}`, waiting: false, act };
  }
  // "Knocked" is a state, not a gesture: the knock is already at the door and
  // there is nothing left to do but wait for it to open. LiveNow answers this
  // same state by rendering no control; in a row of equal-width siblings the
  // button keeps its place and stops pretending instead.
  if (f.lockedRoomKey) {
    return f.knocked
      ? { label: "Knocked", title: "They can see you at the door", waiting: true, act: { kind: "none" } }
      : { label: "Knock", title: "This huddle is locked — knock to ask in", waiting: false, act: { kind: "knock", roomKey: f.lockedRoomKey } };
  }
  return { label: "Huddle", title: `Ring ${f.displayName} into a huddle`, waiting: false, act: { kind: "start-dm" } };
}
