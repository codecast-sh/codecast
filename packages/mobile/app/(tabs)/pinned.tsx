import { Redirect } from 'expo-router';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { tabPinOf } from '@/lib/tabPin';
import { PrioritiesList } from '@/app/priorities';

// The bottom bar's pin (lib/tabPin.ts). The Priorities list is this tab
// itself, with the bar beneath it and the ☰ in its header. A pinned
// conversation's tab press opens it over the tabs (app/(tabs)/_layout.tsx), so
// for one this screen is only reached by address: it forwards there, or to the
// inbox when nothing is pinned.
export default function PinnedTab() {
  // The stored string, parsed outside the selector: a fresh object from it would wake this on every store change.
  const pin = tabPinOf(useInboxStore((s) => s.clientState?.ui?.mobile_tab_session));
  if (pin?.kind === 'priorities') return <PrioritiesList leading="menu" />;
  return <Redirect href={pin ? `/session/${pin.id}` : '/inbox'} />;
}
