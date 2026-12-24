// The viewer's own links to single messages of a session, in its Share menu:
// each opens the message it shares and turns off with one press. Mounted only
// while the menu is open, so nothing is read for a closed one.
import { useMessageLinks } from "../hooks/useMessageLinks";
import { useT } from "../hooks/useI18n";
import { useInboxStore } from "../store/inboxStore";

const OFF = "shrink-0 rounded px-1.5 py-0.5 text-xs text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-red [@media(pointer:coarse)]:min-h-11";

export function MessageLinks({ conversationId }: { conversationId: string }) {
  const t = useT();
  const links = useMessageLinks(conversationId);
  const turnOff = useInboxStore((s) => s.turnOffMessageLinks);
  const requestNavigate = useInboxStore((s) => s.requestNavigate);
  if (links.length === 0) return null;
  return (
    <div className="space-y-1 pt-1" data-message-links>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-sol-text-muted">{t("Message links")} <span className="tabular-nums text-sol-text-dim">{links.length}</span></span>
        {links.length > 1 && <button type="button" className={OFF} onClick={() => turnOff(conversationId)}>{t("Turn off all")}</button>}
      </div>
      <ul className="max-h-40 overflow-y-auto">
        {links.map((link) => (
          <li key={link._id} className="flex items-center gap-1">
            <button
              type="button"
              className="min-w-0 flex-1 truncate rounded py-0.5 text-left text-xs text-sol-text-secondary hover:text-sol-text"
              onClick={() => requestNavigate(conversationId, { scrollToMessageId: link.message_id })}
            >
              {link.preview || t("Message")}
            </button>
            {link.messages > 1 && <span className="shrink-0 text-xs tabular-nums text-sol-text-dim">{t("{count, plural, one {# message} other {# messages}}", { count: link.messages })}</span>}
            <button type="button" className={OFF} aria-label={t("Turn off the link to {message}", { message: link.preview || t("Message") })} onClick={() => turnOff(conversationId, [link._id])}>{t("Turn off")}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
