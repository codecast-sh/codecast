import { useCallback, useEffect, useRef } from 'react';
import { useConvex } from 'convex/react';
import { loadMessageLinks, messageLinksOf } from '@codecast/web/hooks/useMessageLinks';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { MessageLinkRow } from '@codecast/web/store/shareLinkSlice';
import { showActionSheet, type SheetItem } from '@/lib/popups';

const LOAD_WAIT_MS = 10_000;
const nameOf = (link: MessageLinkRow) => link.preview || 'Message';
const detailOf = (link: MessageLinkRow) =>
  [link.messages > 1 ? `${link.messages} messages` : '', link.by ?? ''].filter(Boolean).join(' · ') || undefined;

/** The Sharing sheet's row for a session's open message links, the same list as
 *  web's Share menu (components/MessageLinks): each opens its message or turns
 *  off. The list is read once as the Sharing sheet opens, never subscribed: the
 *  session's screen stays mounted long after the sheet has gone. */
export function useMessageLinksItem(conversationId: string, openMessage: (messageId: string) => void, notify: (text: string) => void): () => SheetItem {
  const convex = useConvex();
  const latest = useRef({ openMessage, notify });
  useEffect(() => { latest.current = { openMessage, notify }; });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return useCallback(() => {
    let answered = false;
    const loaded = loadMessageLinks(convex, conversationId).then(() => { answered = true; }, () => {});
    const turnOff = (ids?: string[]) => useInboxStore.getState().turnOffMessageLinks(conversationId, ids);
    const showLink = (link: MessageLinkRow) => showActionSheet(nameOf(link), [
      { label: 'Open message', icon: 'message-square', onPress: () => latest.current.openMessage(link.message_id) },
      { label: 'Turn off link', icon: 'x-circle', destructive: true, onPress: () => turnOff([link._id]) },
    ]);
    const showAll = (links: MessageLinkRow[]) => showActionSheet('Message links', [
      ...links.map((link): SheetItem => ({ label: nameOf(link), detail: detailOf(link), icon: 'link', onPress: () => showLink(link) })),
      ...(links.length > 1 ? [{ label: 'Turn off all', icon: 'x-circle', destructive: true, onPress: () => turnOff() } satisfies SheetItem] : []),
    ]);
    const open = async () => {
      // What the store holds shows at once; with nothing held, the answer decides.
      if (!answered && messageLinksOf(conversationId).length === 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([loaded, new Promise<void>((done) => { timer = setTimeout(done, LOAD_WAIT_MS); })]);
        clearTimeout(timer);
        if (!mounted.current) return;
      }
      const links = messageLinksOf(conversationId);
      if (links.length > 0) showAll(links);
      else latest.current.notify(answered ? 'No message links' : "Couldn't load message links");
    };
    return { label: 'Message links', icon: 'message-square', onPress: () => { void open(); } };
  }, [conversationId, convex]);
}
