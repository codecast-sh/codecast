import { useMemo, type ReactNode } from "react";
import { PanelRight } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useOverviewPanel } from "../../hooks/useOverviewPanel";
import { PANEL_W, usePanelLayout } from "../../hooks/usePanelLayout";
import { useInboxStore } from "../../store/inboxStore";
import { SessionOverview } from "./SessionOverview";
import type { ConversationData } from "./types";

/** A conversation with its overview beside it, or over its right edge when the
 *  page is too narrow for both. `children` draws the conversation around the
 *  header end it is given, which holds the button that opens the panel. */
export function ConversationWithOverview({ conversation, enabled, headerEnd, children }: {
  conversation: ConversationData;
  /** The reader may open the overview here. */
  enabled: boolean;
  headerEnd?: ReactNode;
  children: (headerEnd: ReactNode) => ReactNode;
}) {
  const t = useT();
  const { layout, measureRef } = usePanelLayout();
  const { open, setOpen } = useOverviewPanel(enabled);
  // ConversationView is memoized on its element props, so this one keeps its identity.
  const end = useMemo(() => {
    if (!enabled) return headerEnd;
    const label = open ? t("Close session overview") : t("Open session overview");
    return (
      <div className="flex items-center gap-1">
        {headerEnd}
        <button type="button" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen(!open)}
          className={`inline-flex items-center justify-center w-7 h-7 rounded-md hover:bg-sol-bg-highlight ${open ? "text-sol-blue bg-sol-blue/10" : "text-sol-text-muted hover:text-sol-text"}`}>
          <PanelRight size={16} />
        </button>
      </div>
    );
  }, [enabled, headerEnd, open, setOpen, t]);
  const close = () => setOpen(false);
  return (
    <div ref={measureRef} className="h-full w-full relative flex">
      <div className="flex-1 min-w-0 h-full overflow-y-auto relative">{children(end)}</div>
      {open && (
        <div className={`border-l border-sol-border/40 ${layout === "side" ? "shrink-0" : "absolute z-20 inset-y-0 right-0 shadow-xl"}`} style={{ width: PANEL_W, maxWidth: "95%" }}>
          <SessionOverview key={conversation._id} conversation={conversation} close={close}
            jump={(messageId, at) => {
              if (layout !== "side") close();
              useInboxStore.getState().requestNavigate(conversation._id, { scrollToMessageId: messageId, scrollToMessageTimestamp: at });
            }} />
        </div>
      )}
    </div>
  );
}
