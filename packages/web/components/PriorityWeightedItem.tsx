import { Check, Scale } from "lucide-react";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { publishedHandicaps } from "../store/priorityOrder";

/**
 * The filter menu's Weighted row, under Priorities: while on, each workspace's
 * handicap for the hour, which a mod publishes (store/priorityOrder
 * priorityHandicapsOf), adds to every rank: the sort, Top N and the chips
 * ("#1 +3"). Offered only while a mod publishes handicaps. Drawn as the
 * menu's other toggle rows are (RailFilterMenu's Show rows).
 */
export function PriorityWeightedItem({ className }: { className: string }) {
  const s = useTrackedStore([
    (st) => !!publishedHandicaps(st),
    (st) => !!st.clientState.ui?.inbox_priority_weighted,
  ]);
  if (!publishedHandicaps(s)) return null;
  const weighted = !!s.clientState.ui?.inbox_priority_weighted;
  return (
    <DropdownMenuItem
      data-filter-priority-weighted
      data-term={weighted ? "include" : undefined}
      onSelect={(e) => { e.preventDefault(); useInboxStore.getState().updateClientUI({ inbox_priority_weighted: !weighted }); }}
      className={className}
    >
      <span className="w-3.5 flex-shrink-0 inline-flex items-center justify-center text-sol-text-secondary">
        {weighted && <><Check className="w-3 h-3" /><span className="sr-only">Selected: </span></>}
      </span>
      <Scale data-filter-kind-icon className="w-3.5 h-3.5 flex-shrink-0 text-sol-text-dim" />
      <span className={weighted ? "text-sol-text" : ""}>Weighted</span>
    </DropdownMenuItem>
  );
}
