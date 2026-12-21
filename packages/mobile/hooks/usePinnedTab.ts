import { useMemo } from 'react';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { tabPinOf, type TabPin } from '@/lib/tabPin';

/** What is pinned to the bottom bar (lib/tabPin.ts), with a pinned
 *  conversation's title, or null. Both bars (the tabs and a conversation's
 *  slide-out) read it. */
export function usePinnedTab(): { pin: TabPin; title: string | null } | null {
  // The value and title as one string, so an always-mounted bar wakes only
  // when the pin or its title changes, never on the row's heartbeats.
  const sig = useInboxStore((s) => {
    const pin = tabPinOf(s.clientState?.ui?.mobile_tab_session);
    if (!pin) return '';
    if (pin.kind === 'priorities') return s.clientState.ui!.mobile_tab_session!;
    const live = s.resolveLiveSessionId(pin.id);
    const row = (s.sessions[live] ?? s.conversations[live]) as { title?: string } | undefined;
    return `${pin.id}\u0000${row?.title ?? ''}`;
  });
  return useMemo(() => {
    const [value, title] = sig.split('\u0000');
    const pin = tabPinOf(value);
    return pin ? { pin, title: title || null } : null;
  }, [sig]);
}
