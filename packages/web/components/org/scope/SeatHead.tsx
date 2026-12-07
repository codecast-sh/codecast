"use client";
// The way back from a role's plain conversation to its role page
// (docs/architecture/initiatives-projects-role-page.md I3). On the role page
// itself the session header is the page's header: ScopePage puts the role's
// face and name in the title's place and its menu and panel toggle at the end.
import { PanelRight } from "lucide-react";
import { ShortcutTooltip } from "../../KeyboardShortcutsHelp";
const TEXT_BUTTON = "h-[22px] inline-flex items-center gap-1 px-1.5 rounded text-meta text-sol-text-dim hover:text-sol-text-secondary hover:bg-sol-bg-alt transition-colors whitespace-nowrap";

/** The way back, on the plain conversation a person opened from a seat. */
export function RolePageControl({ onRolePage }: { onRolePage: () => void }) {
  return (
    <div className="flex items-center pr-1">
      <ShortcutTooltip label="Back to the role's page: the conversation with its work beside it" side="bottom">
        <button type="button" onClick={onRolePage} className={TEXT_BUTTON} data-seat-role-page>
          <PanelRight className="w-3 h-3" /> Role page
        </button>
      </ShortcutTooltip>
    </div>
  );
}
