import { useMemo } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/constants/Theme';
import { DrawerHeading, DrawerRow } from '@/components/nav/DrawerRow';
import { useInboxStore, type SavedViewRow } from '@codecast/web/store/inboxStore';
import { useT } from '@codecast/web/hooks/useI18n';
import { sortedWorkbenches, workbenchLanding, workspaceLabel } from '@codecast/web/lib/workbenchList';
import { filterSig } from '@/lib/inboxFilterMenu';
import { isLayoutOn, openLayout } from '@/lib/savedLayouts';
import { goToTab, isTabAddress } from '@/lib/tabNavigation';
import { showFailure } from '@/lib/undoBar';

/** The layouts saved on the desktop, in the desktop rail's order; a tap opens
 *  one (lib/savedLayouts). A layout from another workspace names it. Saving
 *  and changing them stays on the desktop, so with none the section is gone. */
export function Layouts({ onLeave }: { onLeave: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const savedViews = useInboxStore((s) => s.savedViews);
  const teamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  const order = useInboxStore((s) => s.clientState.ui?.layout_order);
  const hidden = useInboxStore((s) => s.clientState.ui?.hidden_layouts);
  // What isLayoutOn and workbenchLanding read, so the rows wake with them.
  useInboxStore((s) => s.activeWorkbenchId);
  useInboxStore((s) => s.clientState.ui?.inbox_scope);
  useInboxStore((s) => s.buckets);
  useInboxStore((s) => s.teams);
  useInboxStore((s) => filterSig(s as never));
  const layouts = useMemo(
    () => sortedWorkbenches({ savedViews: savedViews ?? {}, clientState: { ui: { active_team_id: teamId, layout_order: order, hidden_layouts: hidden } } }),
    [savedViews, teamId, order, hidden],
  );
  if (layouts.length === 0) return null;
  const st = useInboxStore.getState();

  const open = (v: SavedViewRow) => {
    void Haptics.selectionAsync();
    onLeave();
    const { route, reachable } = openLayout(v);
    if (!reachable) showFailure(t('"{name}" opened in this workspace', { name: v.name }), t('No access to the workspace it was saved in'));
    if (isTabAddress(route)) goToTab(router, route);
    else router.navigate(route as never);
  };

  return (
    <View>
      <DrawerHeading>{t('Layouts')}</DrawerHeading>
      {layouts.map((v) => {
        const { workspace } = workbenchLanding(st, v);
        const on = isLayoutOn(st, v);
        return (
          <DrawerRow
            key={v._id}
            icon={<Feather name={v.is_mine === false ? 'users' : 'layout'} size={17} color={on ? Theme.text : Theme.textMuted} />}
            name={v.name}
            detail={workspace !== (teamId ?? null) ? workspaceLabel(st, workspace) : undefined}
            selected={on}
            onPress={() => open(v)}
          />
        );
      })}
    </View>
  );
}
