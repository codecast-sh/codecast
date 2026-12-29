import { memo } from "react";
import { ScrollText } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useOverviewEnabled } from "../../hooks/useOverviewEnabled";
import { useInboxStore } from "../../store/inboxStore";
import { toggleOverview, useOverviewRailStore, viewedConversation } from "../../store/overviewRailStore";
import { useTipActions } from "../../tips";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";
import { TopbarButton } from "../TopbarButton";

/** The session overview's header toggle, beside the comments toggle and shown under the same rule: a conversation is on screen. */
export const OverviewToggle = memo(function OverviewToggle({ isOnConversationPage, isOnInboxPage }: { isOnConversationPage: boolean; isOnInboxPage: boolean }) {
  const t = useT();
  const id = useInboxStore(viewedConversation);
  const enabled = useOverviewEnabled(id);
  const shown = useOverviewRailStore((s) => !!id && (s.shown[id]?.place ?? "hidden") !== "hidden");
  const tips = useTipActions();
  if (!enabled || !(isOnConversationPage || isOnInboxPage)) return null;
  const label = shown ? t("Hide overview") : t("Show overview");
  return (
    <ShortcutTooltip label={label} action="sidebar.toggleOverview">
      <TopbarButton onClick={(e) => { toggleOverview(); tips.whisper("sidebar.toggleOverview", e); }} active={shown} aria-label={label} aria-pressed={shown}>
        <ScrollText />
      </TopbarButton>
    </ShortcutTooltip>
  );
});
