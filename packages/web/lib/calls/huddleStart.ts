// Every huddle START, and every ANSWER to a ring, passes through one confirm
// step: the person sees their camera, hears their microphone move a meter,
// picks devices, and only then rings anyone or picks up. A join into a room
// that is already live stays one press; the people in it are waiting. The
// person can turn the step off (call_device_check, lib/calls/joinPrefs), and
// then a start or an answer goes straight in.
//
// An answer holds the ring while the check is up: the sound stops and the
// ring card goes, the invite still open. Closing the check without an answer
// lets the ring back; Decline declines it.
//
// The request is a plain subscribe/snapshot value, not store state: it is a
// window's open dialog, nothing any other window or the server should know.
import { useSyncExternalStore } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useInboxStore } from "../../store/inboxStore";
import { channelHuddleMemberIds, parseRoomKey } from "@codecast/shared/contracts";
import { acceptInvite, declineInvite, holdRing, joinCall, releaseRing, startHuddle } from "./actions";
import { readJoinPrefs } from "./joinPrefs";

export type HuddleStartRequest = {
  roomKey: string;
  /** People rung the moment the room opens. */
  toUserIds?: string[];
  /** The ring toast's "about:" line, and the dialog's name for the room. */
  anchorTitle?: string;
  /** Buzz everyone in the channel. */
  ringChannel?: boolean;
  /** For a channel: who the buzz reaches, the caller included, and whether
   *  that is the whole team (a public channel has no member list of its own,
   *  so calls.startHuddle rings every teammate: channelHuddleMemberIds). */
  channelBuzz?: ChannelBuzz;
  /** What this room's huddle is for, when it is more than "talk here". */
  hint?: string;
  /** Set when the request answers a ring rather than starts a huddle: the
   *  invite row, as myCalls.incoming listed it. */
  answer?: { _id: unknown; room_key: string; from_user?: unknown; from_name?: string };
};

export type ChannelBuzz = { memberIds: string[]; wholeTeam: boolean };

/** Who a channel's buzz reaches, the same set calls.startHuddle rings;
 *  undefined until the roster (or a private channel's members) has loaded. */
export function channelBuzzOf(...args: Parameters<typeof channelHuddleMemberIds>): ChannelBuzz | undefined {
  const memberIds = channelHuddleMemberIds(...args);
  if (!memberIds) return undefined;
  const kind = args[0];
  return { memberIds, wholeTeam: kind !== "private" && kind !== "dm" && kind !== "community" };
}

/** The people a channel buzz rings, other than the caller. */
export function buzzRecipients(buzz: ChannelBuzz, viewerId: string | null | undefined): string[] {
  return buzz.memberIds.filter((id) => id !== viewerId);
}

const BUZZ_NAMES_SHOWN = 6;

/**
 * What a channel huddle's start says it reaches, by name. A public channel's
 * buzz rings the whole team, including people who never post there (or are
 * not in the Slack channel it mirrors), so the line says "the whole team" and
 * names them: otherwise their ringing faces read as strangers in the room.
 */
export function channelBuzzLine(buzz: ChannelBuzz, viewerId: string | null | undefined, nameOf: (id: string) => string): string {
  const names = buzzRecipients(buzz, viewerId).map(nameOf);
  if (names.length === 0) return "Nobody else to buzz yet";
  const shown = names.slice(0, BUZZ_NAMES_SHOWN);
  const rest = names.length - shown.length;
  const list = rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0];
  return buzz.wholeTeam ? `Buzzes the whole team: ${list}` : `Buzzes ${list}`;
}

let pending: HuddleStartRequest | null = null;
// Windows that draw the dialog (the dashboard, the people window). A window
// without one, like the see-through faces float, starts at once rather than
// queueing a dialog nobody can see.
let hosts = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function requestHuddleStart(req: HuddleStartRequest): void {
  const ringing = !!req.toUserIds?.length || !!req.ringChannel;
  if (!ringing && (useInboxStore.getState().callOccupancy[req.roomKey]?.length ?? 0) > 0) {
    void joinCall(req.roomKey, { intent: "deliberate" });
    return;
  }
  if (hosts === 0 || !readJoinPrefs().deviceCheck) return runHuddleStart(req);
  pending = req;
  emit();
}

/** Join on a ring: the check first, unless the person turned it off or this
 *  window cannot draw it. */
export function requestAnswer(invite: NonNullable<HuddleStartRequest["answer"]>): void {
  const req: HuddleStartRequest = { roomKey: invite.room_key, answer: invite };
  if (hosts === 0 || !readJoinPrefs().deviceCheck) return runHuddleStart(req);
  if (pending?.answer) void releaseRing(pending.answer);
  void holdRing(String(invite._id));
  pending = req;
  emit();
}

/** The check closed with nothing chosen: a held ring rings again. */
export function closeHuddleStart(): void {
  if (pending?.answer) void releaseRing(pending.answer);
  clear();
}

/** Decline from the check: the ring is answered no, and stays gone. */
export function declineAnswer(req: HuddleStartRequest): void {
  clear();
  if (req.answer) void declineInvite(String(req.answer._id));
}

function clear(): void {
  pending = null;
  emit();
}

/** The confirm was pressed: start what was asked for, private when the
 *  dialog said so (a window with no dialog gets the room's default). */
export function runHuddleStart(req: HuddleStartRequest, opts: { private?: boolean } = {}): void {
  clear();
  if (req.answer) {
    void acceptInvite(String(req.answer._id), req.answer.room_key);
  } else if (req.toUserIds?.length || req.ringChannel) {
    void startHuddle({ roomKey: req.roomKey, toUserIds: req.toUserIds ?? [], anchorTitle: req.anchorTitle, ringChannel: req.ringChannel, private: opts.private });
  } else {
    void joinCall(req.roomKey, { intent: "deliberate", private: opts.private });
  }
}

/** Where the start dialog's toggle begins: private for a DM or group DM,
 *  which is a conversation between the people in it, team elsewhere. The
 *  server picks the same default when a start says nothing (calls.joinRoom). */
export function startsPrivate(req: HuddleStartRequest): boolean {
  const parsed = parseRoomKey(req.roomKey);
  return parsed?.kind === "dm" && parsed.users.length > 1;
}

/** A channel's room is the channel's own space and keeps the channel's wall,
 *  and a room of one is already yours alone, so only other rooms offer a
 *  private start (calls.joinRoom ignores it). */
export function canStartPrivate(req: HuddleStartRequest): boolean {
  const parsed = parseRoomKey(req.roomKey);
  return parsed?.kind !== "channel" && !(parsed?.kind === "dm" && parsed.users.length === 1);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => pending;

/** This window draws the dialog from now on; call the result to stop. */
export function registerHuddleStartHost(): () => void {
  hosts++;
  return () => {
    hosts--;
  };
}

/** For the one component per window that draws the dialog. */
export function useHuddleStartRequest(): HuddleStartRequest | null {
  useMountEffect(registerHuddleStartHost);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export const pendingHuddleStart = snapshot;
