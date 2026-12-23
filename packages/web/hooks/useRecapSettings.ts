import { useCallback, useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { foldPatch, recapPrefsOf, sessionChoicePatch, type RecapMode, type RecapPrefs, type RecapSessionChoice } from "../lib/recapSetting";
import { teamHasFeature, workspaceHasFeatureIn } from "../lib/teamFeatureRule";

/** Whether the "Since you looked" recap feature is on for this session's workspace. */
export function useSessionRecapEnabled(conversationId: string | undefined): boolean {
  return useInboxStore((s) => {
    const teamId = conversationId ? s.sessions?.[conversationId]?.team_id ?? null : null;
    return workspaceHasFeatureIn(s.teams, teamId, "session_recap");
  });
}

/** Whether any of the viewer's teams has the "Since you looked" recap feature on. */
export function useAnySessionRecapEnabled(): boolean {
  return useInboxStore((s) => (s.teams ?? []).some((t: any) => teamHasFeature(s.teams, t?._id, "session_recap")));
}

/** The person's recap settings for one session, and the writes that change them.
 *  They live in the person's client state, so a write paints at once and
 *  follows them to every device (updateClientUI is the store action). */
export function useRecapSettings(conversationId: string | undefined): {
  prefs: RecapPrefs;
  /** The tile is open (not folded) for this session. */
  open: boolean;
  setSessionChoice: (choice: RecapSessionChoice) => void;
  setOpen: (open: boolean) => void;
} {
  const mode = useInboxStore((s) => s.clientState.ui?.recap_mode);
  const min = useInboxStore((s) => s.clientState.ui?.recap_min);
  const sessions = useInboxStore((s) => s.clientState.ui?.recap_sessions);
  const folded = useInboxStore((s) => s.clientState.ui?.recap_folded);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const prefs = useMemo(() => recapPrefsOf({ recap_mode: mode, recap_min: min, recap_sessions: sessions }, conversationId), [mode, min, sessions, conversationId]);
  const setSessionChoice = useCallback((choice: RecapSessionChoice) => {
    if (conversationId) updateUI(sessionChoicePatch({ recap_sessions: sessions }, conversationId, choice));
  }, [conversationId, sessions, updateUI]);
  const setOpen = useCallback((open: boolean) => {
    if (conversationId) updateUI(foldPatch({ recap_folded: folded }, conversationId, open));
  }, [conversationId, folded, updateUI]);
  return { prefs, open: !(conversationId && folded?.[conversationId]), setSessionChoice, setOpen };
}

/** The person's own default (Settings), for every session without a choice of its own. */
export function useRecapDefault(): { mode: RecapMode; min: number; setMode: (mode: RecapMode) => void; setMin: (min: number) => void } {
  const recap_mode = useInboxStore((s) => s.clientState.ui?.recap_mode);
  const recap_min = useInboxStore((s) => s.clientState.ui?.recap_min);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const prefs = recapPrefsOf({ recap_mode, recap_min }, undefined);
  return { mode: prefs.mode, min: prefs.min, setMode: (mode) => updateUI({ recap_mode: mode }), setMin: (min) => updateUI({ recap_min: min }) };
}
