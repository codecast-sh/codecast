// Settings › Profile › Since you looked: when the tile shows by default
// (always, from N new messages, off). A session's own choice, in its "…" sheet,
// wins over this. The same `clientState.ui` keys the web's setting writes.
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { recapPrefsOf } from '@codecast/web/lib/recapSetting';
import { showActionSheet } from '@/lib/popups';
import { useAnyWorkspaceFeatureState } from '@/lib/teamFeatures';
import { recapDefaultChoices, recapDefaultLabel } from '@/lib/recapTile';
import { NavRow, SettingsGroup } from './SettingsUI';

export function RecapDefaultRow() {
  const enabled = useAnyWorkspaceFeatureState('session_recap');
  const mode = useInboxStore((s) => s.clientState.ui?.recap_mode);
  const min = useInboxStore((s) => s.clientState.ui?.recap_min);
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  if (!enabled) return null;
  const prefs = recapPrefsOf({ recap_mode: mode, recap_min: min }, undefined);
  const pick = () => showActionSheet('Since you looked', recapDefaultChoices(prefs.mode, prefs.min).map((c) => ({
    label: c.label,
    selected: c.selected,
    onPress: () => updateClientUI(c.min === undefined ? { recap_mode: c.mode } : { recap_mode: c.mode, recap_min: c.min }),
  })));
  return (
    <SettingsGroup title="Sessions" footnote="A recap of what happened since you last looked, at the top of a session. A session's own choice, in its menu, wins over this.">
      <NavRow label="Since you looked" detail={recapDefaultLabel(prefs.mode, prefs.min)} onPress={pick} />
    </SettingsGroup>
  );
}
