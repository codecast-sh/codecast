import { View } from 'react-native';
import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import { goToTab, isTabAddress } from '@/lib/tabNavigation';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/constants/Theme';
import type { EntityType } from '@codecast/shared/entities';
import { EntityKindIcon } from '@/components/marks';
import { DrawerHeading, DrawerRow } from '@/components/nav/DrawerRow';
import { LivePulse, useCallsOn, useLiveRooms } from '@/components/calls/LiveRooms';
import { useAnyWorkspaceFeatureState, useWorkspaceFeatureState } from '@/lib/teamFeatures';
import { useDecisionQueue } from '@codecast/web/hooks/useDecisionQueue';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { PRIORITIES_PIN } from '@/lib/tabPin';

/** What waits in the app menu: the decisions on you and whether a huddle is
 *  live, shown on the menu's rows. */
export function useMenuSignals(): { waiting: number; live: boolean } {
  const live = useLiveRooms(useCallsOn()).length > 0;
  const waiting = useDecisionQueue().length;
  return { waiting, live };
}

/** Where a drawer row goes and when it is the page on screen. */
/** `kind`: the page lists one kind of thing, and wears that kind's own glyph. */
type Place = { page: string; name: string; icon?: keyof typeof Feather.glyphMap; kind?: EntityType; route: string; count?: number; live?: boolean };

/** The app's pages as the desktop's left rail groups them (web
 *  lib/navRegistry), holding the ones the phone has a screen for, the page on
 *  screen lit. `onLeave` closes the panel the rows sit in. */
export function Places({ onLeave }: { onLeave: () => void }) {
  const Theme = useTheme();
  const router = useRouter();
  const pathname = usePathname();
  const { segment } = useGlobalSearchParams<{ segment?: string }>();
  const orgOn = useWorkspaceFeatureState('org');
  // Priorities lists every workspace the viewer holds: its row shows while any has it on.
  const prioritiesOn = useAnyWorkspaceFeatureState('priorities');
  const prioritiesPinned = useInboxStore((s) => s.clientState?.ui?.mobile_tab_session === PRIORITIES_PIN);
  const { waiting, live } = useMenuSignals();

  const go = (route: string) => {
    void Haptics.selectionAsync();
    onLeave();
    if (isTabAddress(route)) goToTab(router, route);
    else router.navigate(route as never);
  };
  // The Tasks tab holds Docs and Triggers as segments: each lights its own row. The pinned tab is Priorities while it holds the list.
  const here = pathname === '/tasks' ? (segment === 'docs' ? '/docs' : segment === 'routines' ? '/triggers' : '/tasks') : pathname === '/' ? '/inbox' : pathname === '/pinned' ? '/priorities' : pathname;
  const groups: Array<[string | null, Place[]]> = [
    [null, [
      { page: '/inbox', name: 'Inbox', icon: 'inbox', route: '/(tabs)/inbox' },
      { page: '/decisions', name: 'Decisions', icon: 'help-circle', route: '/decisions', count: waiting || undefined },
    ]],
    ['Team', [
      { page: '/chat', name: 'Chat', icon: 'message-square', route: '/(tabs)/chat' },
      { page: '/calls', name: 'Calls', icon: 'phone', route: '/calls', live },
    ]],
    ['Work', [
      { page: '/tasks', name: 'Tasks', icon: 'check-square', route: '/(tabs)/tasks?segment=tasks' },
      { page: '/docs', name: 'Docs', icon: 'file-text', route: '/(tabs)/tasks?segment=docs' },
      // Pinned to the bottom bar, the list is that tab, so the row goes there rather than stacking a second copy.
      ...(prioritiesOn === true ? [{ page: '/priorities', name: 'Priorities', icon: 'target' as const, route: prioritiesPinned ? '/(tabs)/pinned' : '/priorities' }] : []),
      ...(orgOn === true ? [{ page: '/org', name: 'Org', icon: 'users' as const, route: '/org' }] : []),
      { page: '/week', name: 'Week', icon: 'calendar', route: '/week' },
    ]],
    ['Automation', [
      { page: '/triggers', name: 'Triggers', icon: 'zap', route: '/(tabs)/tasks?segment=routines' },
    ]],
    ['Code & Ops', [
      { page: '/changes', name: 'Changes', kind: 'change', route: '/changes' },
      { page: '/deploys', name: 'Deploys', icon: 'upload-cloud', route: '/deploys' },
    ]],
  ];

  return (
    <View>
      {groups.map(([heading, rows]) => (
        <View key={heading ?? 'top'}>
          {heading && <DrawerHeading>{heading}</DrawerHeading>}
          {rows.map((r) => (
            <DrawerRow
              key={r.page}
              icon={r.kind ? <EntityKindIcon type={r.kind} size={17} color={here === r.page ? Theme.text : Theme.textMuted} /> : r.icon ? <Feather name={r.icon} size={17} color={here === r.page ? Theme.text : Theme.textMuted} /> : null}
              name={r.name}
              count={r.count}
              selected={here === r.page}
              trailing={r.live ? <LivePulse color={Theme.green} size={7} /> : undefined}
              onPress={() => go(r.route)}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
