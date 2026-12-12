// "Invite Scribe to every huddle" (lib/calls/huddleSettings), as a hook both
// apps mount: web's HuddleAutoScribe and the phone's call screen. The server
// holds the rules (transcriptsScribe.inviteScribe): one Scribe per call, and an
// automatic invite is refused once somebody removed Scribe from the call.
// Only a person's own seat in a real huddle asks: never a recording or a
// meeting room (no room) and never a guest.
//
// Every seated window asks whenever the call has no Scribe, not once: the
// windows race for the one slot, and when the window that won it cannot seat
// Scribe (its spawn failed, or hung until the claim expired) the slot opens
// again and the others ask. Asking once per window left whole calls without
// Scribe or a board whenever the winner failed.
import { api } from "@codecast/convex/convex/_generated/api";
import { callParticipantKind, isRoomlessKey } from "@codecast/shared/contracts";
import { useMyUserId } from "../store/inboxStore";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";
import { huddleWorkspace, useHuddleSetting } from "../lib/calls/huddleSettings";
import { useScribe, type ScribeLive } from "../components/calls/useScribe";

// Per call, this window's automatic invite in flight, and the calls where it
// held the slot and failed to seat Scribe: that window stands back so another
// takes over, rather than fail again each time the slot opens.
const asking = new Set<string>();
const failedHere = new Set<string>();

/** The rule, for whichever app knows where this person is seated (`seated`:
 *  the connected call's room key, or null). The phone mounts it too. */
export function useAutoScribe(seated: string | null, onError?: (title: string, message: string) => void) {
  const me = useMyUserId();
  const roomKey = seated && !isRoomlessKey(seated) && me && callParticipantKind(String(me)) === "person" ? seated : null;
  // The same subscription useCallSync holds while seated.
  const live = useQueryNoThrow(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 1 } : "skip").data as ScribeLive;
  const on = useHuddleSetting("huddleAutoScribe", huddleWorkspace(roomKey, live, me)?.key ?? null);
  const scribe = useScribe(roomKey, live, onError);
  const callId = live?.transcript_id ?? null;
  const removed = !!live?.scribe_claim?.removed;
  useWatchEffect(() => {
    if (!on || !callId || removed || scribe.status !== "absent") return;
    if (asking.has(callId) || failedHere.has(callId)) return;
    asking.add(callId);
    void scribe
      .invite({ auto: true, onFailed: () => failedHere.add(callId) })
      .finally(() => asking.delete(callId));
  }, [on, callId, removed, scribe.status]);
}
