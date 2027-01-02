// Settings › Voice writes, the clear-on-pr switch (convex prSessionClear.ts) and the telemetry opt-out, which
// shares the slice because the main store file is at its line cap. Both voice switches live on currentUser (localFirst) and
// the sample counts in the myVoiceprint singleton (localFirst); each action
// paints the draft in the same tick and rides `dispatch` to the side effect of
// the same name (convex/dispatch.ts).
import { action, asyncAction } from "./mutativeMiddleware";

/** voiceprints.myVoiceprint, as the store holds it. */
export type MyVoiceprint = { count: number; seconds: number; last_added_at: number | null };

/** The store slot this slice writes: the viewer's voice samples, counts only. */
export type VoiceSettingsSliceState = { myVoiceprint: MyVoiceprint | null };

export type VoiceSettingsSliceActions = {
  /** The viewer's voice recognition switch, `currentUser.voice_id_enabled`
   *  (voiceprints.setVoiceIdEnabled). Off deletes every sample, so the
   *  myVoiceprint counts go to zero on the press too. */
  setVoiceIdEnabled: (enabled: boolean) => Promise<unknown>;
  /** Delete every sample of the viewer's voice (voiceprints.deleteMyVoiceprints). */
  deleteMyVoiceprints: () => Promise<unknown>;
  /** `currentUser.dictation_enabled` (dictation.setDictationEnabled): the
   *  composer mic shows only while it is on. */
  setDictationEnabled: (enabled: boolean) => Promise<unknown>;
  /** `currentUser.read_aloud` (dictation.setReadAloud): "on" shows Read aloud on a
   *  reply; off clears it. */
  setReadAloud: (enabled: boolean) => Promise<unknown>;
  /** `currentUser.read_aloud_replies` (dictation.setReadAloudReplies): "on" also reads a finished reply as it arrives. Off is absent. */
  setReadAloudReplies: (enabled: boolean) => Promise<unknown>;
  /** `currentUser.clear_sessions_on_pr` (dispatch setClearSessionsOnPr), null turns it off. */
  setClearSessionsOnPr: (mode: "merged" | "merged_or_closed" | null) => void;
  /** `currentUser.auto_continue_stalled` (dispatch setAutoContinueStalled). Off is absent. */
  setAutoContinueStalled: (on: boolean) => void;
  /** `currentUser.telemetry_opt_out` (dispatch setTelemetryOptOut, convex users.setTelemetryOptOut). Off is absent. */
  setTelemetryOptOut: (enabled: boolean) => void;
};

type VoiceSettingsDraft = {
  currentUser?: Record<string, unknown> | null;
  myVoiceprint: MyVoiceprint | null;
};

function clearVoiceSamples(mine: MyVoiceprint) {
  mine.count = 0;
  mine.seconds = 0;
  mine.last_added_at = null;
}

export function createVoiceSettingsSlice(): VoiceSettingsSliceActions {
  return {
    setVoiceIdEnabled: asyncAction(function (this: VoiceSettingsDraft, enabled: boolean) {
      if (this.currentUser) this.currentUser.voice_id_enabled = enabled;
      if (this.myVoiceprint && !enabled) clearVoiceSamples(this.myVoiceprint);
      return { enabled };
    }) as unknown as VoiceSettingsSliceActions["setVoiceIdEnabled"],
    deleteMyVoiceprints: asyncAction(function (this: VoiceSettingsDraft) {
      if (this.myVoiceprint) clearVoiceSamples(this.myVoiceprint);
    }) as unknown as VoiceSettingsSliceActions["deleteMyVoiceprints"],
    setDictationEnabled: asyncAction(function (this: VoiceSettingsDraft, enabled: boolean) {
      if (this.currentUser) this.currentUser.dictation_enabled = enabled;
      return { enabled };
    }) as unknown as VoiceSettingsSliceActions["setDictationEnabled"],
    setReadAloud: asyncAction(function (this: VoiceSettingsDraft, enabled: boolean) {
      if (this.currentUser) {
        this.currentUser.read_aloud = enabled ? "on" : undefined;
        if (!enabled) this.currentUser.read_aloud_replies = undefined;
      }
      return { enabled };
    }) as unknown as VoiceSettingsSliceActions["setReadAloud"],
    setReadAloudReplies: asyncAction(function (this: VoiceSettingsDraft, enabled: boolean) {
      if (this.currentUser) this.currentUser.read_aloud_replies = enabled && this.currentUser.read_aloud === "on" ? "on" : undefined;
      return { enabled };
    }) as unknown as VoiceSettingsSliceActions["setReadAloudReplies"],
    setClearSessionsOnPr: action(function (this: VoiceSettingsDraft, mode: "merged" | "merged_or_closed" | null) {
      if (this.currentUser) this.currentUser.clear_sessions_on_pr = mode ?? undefined;
    }) as unknown as VoiceSettingsSliceActions["setClearSessionsOnPr"],
    setAutoContinueStalled: action(function (this: VoiceSettingsDraft, on: boolean) {
      if (this.currentUser) this.currentUser.auto_continue_stalled = on || undefined;
    }) as unknown as VoiceSettingsSliceActions["setAutoContinueStalled"],
    setTelemetryOptOut: action(function (this: VoiceSettingsDraft, enabled: boolean) {
      if (this.currentUser) this.currentUser.telemetry_opt_out = enabled || undefined;
    }) as unknown as VoiceSettingsSliceActions["setTelemetryOptOut"],
  };
}
