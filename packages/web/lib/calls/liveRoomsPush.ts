import { useInboxStore } from "../../store/inboxStore";
import { roomRecordingFields } from "./roomRecordingFields";

/** One calls.getLiveRooms answer into its two homes: the room flags a person
 *  flips go to `callRooms` (localFirst, so an in-flight toggle survives a
 *  stale push) and the roster to `liveRooms`. One function, so web's
 *  useCallSync and the phone's call feeder file the same rows. */
export function applyLiveRoomsPush(d: unknown): void {
  if (!Array.isArray(d)) return;
  const store = useInboxStore.getState();
  store.syncTable("callRooms", d.map((r: any) => ({
    _id: r.room_key,
    locked: !!r.locked,
    private: !!r.private,
    owner_only: !!r.owner_only,
    members_only: !!r.members_only,
    transcribe_off: !!r.transcribe_off,
    transcribe_off_at: r.transcribe_off_at ?? null,
    words_public: !!r.words_public,
    agents_muted: r.agents_muted ?? "",
    // The room's recording, whole: the flag, the run behind it and
    // whether a press could work (hooks/useRoomRecording, "one home").
    ...roomRecordingFields(r),
  })));
  store.syncTable("liveRooms", d.map(({ locked: _l, private: _p, owner_only: _o, members_only: _m, transcribe_off: _t, transcribe_off_at: _a, words_public: _w, agents_muted: _am, recording: _r, recording_run: _run, recording_configured: _c, ...room }: any) => room));
  if (!store.callFeed.answered) store.setCallFeed({ answered: true });
}
