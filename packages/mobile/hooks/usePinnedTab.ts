import { useMemo } from 'react';
import { useInboxStore } from '@codecast/web/store/inboxStore';

/** The conversation pinned to the bottom bar (lib/tabPin.ts), with its title,
 *  or null. Both bars (the tabs and a conversation's slide-out) read it. */
export function usePinnedTab(): { id: string; title: string | null } | null {
  // The id and title as one string, so an always-mounted bar wakes only when
  // the pin or its title changes, never on the row's heartbeats.
  const sig = useInboxStore((s) => {
    const id = s.clientState?.ui?.mobile_tab_session;
    if (!id) return '';
    const live = s.resolveLiveSessionId(id);
    const row = (s.sessions[live] ?? s.conversations[live]) as { title?: string } | undefined;
    return `${id}\u0000${row?.title ?? ''}`;
  });
  return useMemo(() => {
    if (!sig) return null;
    const [id, title] = sig.split('\u0000');
    return { id, title: title || null };
  }, [sig]);
}
