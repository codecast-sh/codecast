import { useCallback, useEffect, useRef } from 'react';
import { useMessageLinks } from '@codecast/web/hooks/useMessageLinks';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { MessageLinkRow } from '@codecast/web/store/shareLinkSlice';
import { showActionSheet, type SheetItem } from '@/lib/popups';

const nameOf = (link: MessageLinkRow) => link.preview || 'Message';
const detailOf = (link: MessageLinkRow) =>
  [link.messages > 1 ? `${link.messages} messages` : '', link.by ?? ''].filter(Boolean).join(' · ') || undefined;

/** The Sharing sheet's row for a session's open message links, the same list as
 *  web's Share menu (components/MessageLinks): each opens its message or turns
 *  off. Read when the sheet opens, so it says what is open then; null with none.
 *  Pass no id for a session the viewer does not own. */
export function useMessageLinksItem(conversationId: string | undefined, openMessage: (messageId: string) => void): () => SheetItem | null {
  const links = useMessageLinks(conversationId);
  const latest = useRef({ links, openMessage });
  useEffect(() => { latest.current = { links, openMessage }; });
  return useCallback(() => {
    const { links } = latest.current;
    if (!conversationId || links.length === 0) return null;
    const turnOff = (ids?: string[]) => useInboxStore.getState().turnOffMessageLinks(conversationId, ids);
    const showLink = (link: MessageLinkRow) => showActionSheet(nameOf(link), [
      { label: 'Open message', icon: 'message-square', onPress: () => latest.current.openMessage(link.message_id) },
      { label: 'Turn off link', icon: 'x-circle', destructive: true, onPress: () => turnOff([link._id]) },
    ]);
    const showAll = () => showActionSheet('Message links', [
      ...links.map((link): SheetItem => ({ label: nameOf(link), detail: detailOf(link), icon: 'link', onPress: () => showLink(link) })),
      ...(links.length > 1 ? [{ label: 'Turn off all', icon: 'x-circle', destructive: true, onPress: () => turnOff() } satisfies SheetItem] : []),
    ]);
    return { label: 'Message links', detail: `${links.length} open`, icon: 'message-square', onPress: showAll };
  }, [conversationId]);
}
