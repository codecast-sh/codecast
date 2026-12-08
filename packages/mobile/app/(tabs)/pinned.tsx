import { Redirect } from 'expo-router';
import { useInboxStore } from '@codecast/web/store/inboxStore';

// The bottom bar's pinned conversation (lib/tabPin.ts). Its tab press opens the
// conversation over the tabs (app/(tabs)/_layout.tsx), so this screen is only
// reached by address: it forwards there, or to the inbox when nothing is pinned.
export default function PinnedTab() {
  const pinned = useInboxStore((s) => s.clientState?.ui?.mobile_tab_session ?? null);
  return <Redirect href={pinned ? `/session/${pinned}` : '/inbox'} />;
}
