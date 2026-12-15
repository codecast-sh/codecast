import { useRouter } from "expo-router";
import * as Haptics from "expo-haptics";
import { useQueryNoThrow } from "@codecast/web/hooks/useQueryNoThrow";
import { useInboxStore, useMyUserId } from "@codecast/web/store/inboxStore";
import { RECORDING_SAVING_WORDS } from "@codecast/web/lib/calls/roomRecordingEnd";
import { teamMembersOf } from "@codecast/web/lib/activeTeam";
import { isRecordingFilming, parseRoomKey } from "@codecast/shared/contracts";
import { mobileRouteForUrl } from "@/lib/linkRoutes";
import { openAppRoute } from "@/lib/links";
import { api } from "@codecast/convex/convex/_generated/api";
import { flipCamera, ringInto, type CallSnapshot } from "@/lib/calls/callManager";
import { useGuestInvite } from "@/components/calls/GuestDoor";
import { useConfirmStopRecording, useRecordingField, useRoomRecordingMark } from "@/lib/calls/recordingMark";
import { appAlert, showActionSheet, type SheetItem } from "@/lib/popups";
import { boardButtonRoom, callBoardRoute } from "@/lib/calls/callBoardRoute";
import { Captions } from "@/components/calls/CallControls";
import { useConfirmStartRecording, useRoomRecordingCooling } from "@/components/calls/CallRecording";
import { useTranscribeToggle } from "@/components/calls/CallThreadSheet";

/** Everything rarer than the thumb row, in one sheet: add people, the guest
 *  link, the board, transcription, recording, and the pages behind the call. */
export function useMoreSheet(call: CallSnapshot, transcribing: boolean, addPeople: () => void): () => void {
  const router = useRouter();
  const roomKey = call.roomKey;
  const invite = useGuestInvite(call.phase === "connected" ? roomKey : null);
  const live = useQueryNoThrow(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 3 } : "skip").data as { transcript_id?: string } | null | undefined;
  const boardRoom = boardButtonRoom(call.phase, roomKey, live);
  const toggleTranscribe = useTranscribeToggle(roomKey, transcribing);
  const filming = isRecordingFilming(useRoomRecordingMark(roomKey).status);
  const configured = useRecordingField(roomKey, "recording_configured");
  const unavailable = useRecordingField(roomKey, "recording_unavailable");
  const cooling = useRoomRecordingCooling(roomKey);
  const confirmStart = useConfirmStartRecording(roomKey);
  const confirmStop = useConfirmStopRecording(roomKey);
  const parsed = roomKey ? parseRoomKey(roomKey) : null;

  // Off the call to another screen: the call folds to its pill first, as the
  // web stage collapses, so the page opens over the app, not under the call.
  const leaveTo = (href: string) => {
    const route = mobileRouteForUrl(href);
    if (!route) return;
    router.back();
    setTimeout(() => openAppRoute(router, route), 350);
  };

  return () => {
    void Haptics.selectionAsync();
    const items: SheetItem[] = [{ label: "Add people", detail: "Ring teammates into this call", icon: "user-plus", onPress: addPeople }];
    if (invite) items.push({ label: "Guest link", detail: invite.state, icon: "link", onPress: invite.open });
    if (boardRoom) items.push({ label: "Board", detail: "The call's themes and notes", icon: "layout", onPress: () => router.push(callBoardRoute(boardRoom) as any) });
    items.push(
      transcribing
        ? { label: "Stop transcribing", detail: "For everyone in the call", icon: "type", onPress: toggleTranscribe }
        : { label: "Transcribe", detail: "Captions and a transcript for everyone", icon: "type", onPress: toggleTranscribe },
    );
    if (filming) items.push({ label: "Stop recording", icon: "stop-circle", destructive: true, onPress: confirmStop });
    else if (cooling) items.push({ label: "Recording is saving", detail: RECORDING_SAVING_WORDS, icon: "circle", onPress: () => {} });
    else if (configured === true)
      items.push(
        unavailable
          ? { label: "Record", detail: unavailable, icon: "circle", onPress: () => appAlert("Recording is unavailable", unavailable) }
          : { label: "Record", detail: "Film the call for everyone", icon: "circle", onPress: confirmStart },
      );
    if (call.cameraOn) items.push({ label: "Flip camera", icon: "refresh-cw", onPress: () => void flipCamera() });
    if (live?.transcript_id) items.push({ label: "Open the call page", detail: "The whole transcript and summary", icon: "file-text", onPress: () => leaveTo(`/calls/${live.transcript_id}`) });
    if (parsed?.kind === "session") items.push({ label: "Open the session", detail: "The session this huddle is about", icon: "external-link", onPress: () => leaveTo(`/conversation/${parsed.conversationId}`) });
    showActionSheet(undefined, items);
  };
}

/** Ring teammates into the call: the team's people not already in it, one
 *  tap each (calls.invite, the web's Add people). */
export function useAddPeople(call: CallSnapshot): () => void {
  const me = useMyUserId();
  return () => {
    const roomKey = call.roomKey;
    if (!roomKey) return;
    const here = new Set(call.participants.map((p) => p.identity));
    const members = (teamMembersOf(useInboxStore.getState()) as any[]).filter((m) => {
      const id = String(m._id);
      return id !== me && !here.has(id);
    });
    if (members.length === 0) return appAlert("Everyone's here", "Every teammate is already in this call.");
    showActionSheet(
      "Ring into this call",
      members.slice(0, 12).map((m) => ({
        label: m.name ?? m.email ?? "Teammate",
        icon: "phone-call" as const,
        onPress: () => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          void ringInto(roomKey, [String(m._id)]);
        },
      })),
    );
  };
}
