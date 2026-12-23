import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useSessionRecapEnabled } from '@codecast/web/hooks/useRecapSettings';
import { recapPrefsOf, sessionChoicePatch } from '@codecast/web/lib/recapSetting';
import type { SessionRow } from '@/components/session/SessionActionsSheet';
import { showActionSheet } from '@/lib/popups';
import { RECAP_SESSION_CHOICES, recapSessionValue } from '@/lib/recapTile';

/** The session's "…" sheet row for the "Since you looked" tile: this session's own
 *  choice (use my default, always, off), which wins over the person's default in
 *  both directions. It writes the same `clientState.ui` keys the web's session menu
 *  does, through the store's updateClientUI, so both apps agree. Narrow selectors:
 *  the screen re-renders when this setting changes and for nothing else. */
export function useRecapSessionRow(conversationId: string | undefined): SessionRow | null {
  const enabled = useSessionRecapEnabled(conversationId);
  const mode = useInboxStore((s) => s.clientState.ui?.recap_mode);
  const min = useInboxStore((s) => s.clientState.ui?.recap_min);
  const choice = useInboxStore((s) => (conversationId ? s.clientState.ui?.recap_sessions?.[conversationId] : undefined));
  if (!enabled || !conversationId) return null;
  const prefs = recapPrefsOf({ recap_mode: mode, recap_min: min, recap_sessions: choice ? { [conversationId]: choice } : undefined }, conversationId);
  return {
    key: 'recap',
    label: 'Since you looked',
    icon: 'clock',
    value: recapSessionValue(prefs),
    onPress: () => showActionSheet('Since you looked', RECAP_SESSION_CHOICES.map((c) => ({
      label: c.label,
      selected: c.value === prefs.session,
      onPress: () => {
        const state = useInboxStore.getState();
        state.updateClientUI(sessionChoicePatch(state.clientState.ui, conversationId, c.value));
      },
    }))),
  };
}
