import type { FaceCard } from "./faceRow";
import { cancelOutgoing, declineInvite, joinCall, leaveCall, setCamera, setMuted } from "../calls/callManager";
import { endWalkie, getWalkieStatus, joinWalkieLive, shutWalkieDoor } from "../calls/walkie";
import { useInboxStore } from "../../store/inboxStore";
import { requestAnswer, requestHuddleStart } from "../calls/huddleStart";
export type Incoming = Extract<FaceCard, { kind: "incoming" }>;
export type Live = Extract<FaceCard, { kind: "live" | "joined-notice" }>;
export type RingIn = Extract<FaceCard, { kind: "ring-in" }>;
export type RingOut = Extract<FaceCard, { kind: "ring-out" }>;
export type OtherDevice = Extract<FaceCard, { kind: "other-device" }>;

/** What each button asks for. The engine's answers are `ENGINE_CARD_ACTIONS`;
 *  a test hands in its own and reads what was pressed. */
export type CardActions = {
  join: (card: Incoming) => void;
  snooze: (card: Incoming) => void;
  end: (card: Live) => void;
  /** Toggles: the card says whether it is muted now. */
  mute: (card: Live) => void;
  /** Toggles: the card says whether the camera is on now. */
  camera: (card: Live) => void;
  /** My burst becomes a call, and the people it was for are rung into it. */
  call: (card: Extract<Live, { kind: "live" }>) => void;
  /** A join that failed, asked again. */
  retry: (card: Extract<Live, { kind: "live" }>) => void;
  answer: (card: RingIn) => void;
  decline: (card: RingIn) => void;
  cancel: (card: RingOut) => void;
  /** Take the call from my other device: joining here evicts that one. */
  moveHere: (card: OtherDevice) => void;
};

/** An hour: the walkie's snooze, the same number the strip's Snooze wrote. */
export const WALKIE_SNOOZE_MS = 60 * 60 * 1000;

/** The buttons, wired to the engine. A ring's invite row is looked up by the
 *  room and the person the model named, because the model carries no ids. */
export const ENGINE_CARD_ACTIONS: CardActions = {
  join: (c) => void joinWalkieLive(c.roomKey, { name: c.name }),
  // SNOOZE: the mic closes, the seat goes back (which is what stops the
  // voice), and the hour is written so the door stays shut everywhere.
  snooze: () => {
    useInboxStore.getState().snoozeWalkie(Date.now() + WALKIE_SNOOZE_MS);
    void setMuted(true, { remember: false });
    shutWalkieDoor();
  },
  end: (c) => hangUp(c.roomKey),
  mute: (c) => void setMuted(!c.muted),
  camera: (c) => void setCamera(!c.cameraOn),
  call: (c) => void joinWalkieLive(c.roomKey, { name: c.title, ring: c.callTo }),
  // Through the start gate, so a room that ended meanwhile is not re-opened
  // by somebody who only meant to walk in.
  retry: (c) => requestHuddleStart({ roomKey: c.roomKey }),
  answer: (c) => {
    const inv = inviteIn(c);
    if (inv) requestAnswer(inv);
  },
  decline: (c) => {
    const inv = inviteIn(c);
    if (inv) void declineInvite(String(inv._id));
  },
  // CANCEL from inside the room is a hang up: the caller is seated alone, and
  // the leave settles every ring out of it (calls.leaveRoom). A ring out of a
  // room this window is not in withdraws just that invite.
  cancel: (c) => {
    if (c.hangUp) return hangUp(c.roomKey);
    const inv = inviteOut(c);
    if (inv) void cancelOutgoing(String(inv._id));
  },
  moveHere: (c) => void joinCall(c.roomKey, { intent: "deliberate" }),
};

/** END: the walkie's own End while it holds the room (no linger after a hang
 *  up); an ordinary leave for a huddle. */
function hangUp(roomKey: string): void {
  if (getWalkieStatus().liveRoom?.key === roomKey) void endWalkie();
  else void leaveCall(roomKey);
}

function inviteIn(c: RingIn): { _id: unknown; room_key: string } | undefined {
  const rows: any[] = useInboxStore.getState().myCalls?.incoming ?? [];
  return rows.find((r) => r.room_key === c.roomKey && String(r.from_user) === c.from);
}

function inviteOut(c: RingOut): { _id: unknown } | undefined {
  const rows: any[] = useInboxStore.getState().myCalls?.outgoing ?? [];
  return rows.find((r) => r.room_key === c.roomKey && String(r.to_user) === c.to);
}

export function sentence(badge: string): string {
  const low = badge.toLowerCase();
  return low.charAt(0).toUpperCase() + low.slice(1);
}
