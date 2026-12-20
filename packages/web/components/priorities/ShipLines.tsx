// What a priority's sessions pushed to main, on its page's History
// (components/priorities/Items DoneTimeline; data: hooks/usePriorityShips).
// One line per push: the first commit's subject, "+N commits" when it carried
// more, and a chip for each place it went (lib/priorityShips shipChip), each
// opening that deploy. A session that finished that day carries its lines
// under its own History row (ShipLines); any other day's pushes are one
// "Shipped from <session>" entry (ShipHistoryEntry). Past SHIPS_SHOWN lines,
// the rest fold under "+N more".
import { useState } from "react";
import Link from "next/link";
import { Rocket } from "lucide-react";
import { entityRoute } from "@codecast/shared/entities";
import type { PriorityShip } from "@codecast/shared/contracts/priorities";
import type { ShipGroup } from "../../lib/priorityTimeline";
import { SHIPS_SHOWN, moreCommits, shipChip, type ShipTone } from "../../lib/priorityShips";
import { RANK_COLUMN } from "../../lib/priorityList";
import { useT } from "../../hooks/useI18n";
import { cn } from "../../lib/utils";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const TONE: Record<ShipTone, string> = {
  live: "bg-sol-green/10 text-sol-green",
  moving: "bg-sol-yellow/15 text-sol-yellow",
  bad: "bg-sol-red/10 text-sol-red",
  waiting: "bg-sol-text/[0.05] text-sol-text-dim",
};

/** A day's pushes of one session, each one line with its chips. */
export function ShipLines({ ships, className }: { ships: readonly PriorityShip[]; className?: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const shown = all ? ships : ships.slice(0, SHIPS_SHOWN);
  const hidden = ships.length - shown.length;
  return (
    <div data-ship-lines className={className}>
      <ul className="space-y-1">
        {shown.map((s) => (
          <li key={s.key} data-ship={s.key} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-ui leading-5">
            <span className="min-w-0 text-sol-text">
              {s.subject}
              {moreCommits(s) && <span className="ml-1.5 text-meta text-sol-text-dim">{moreCommits(s)}</span>}
            </span>
            <span data-ship-chips className="flex flex-wrap gap-1">
              {s.targets.length === 0 ? (
                <span className={cn("whitespace-nowrap rounded px-1.5 text-meta tabular-nums", TONE.waiting)}>{t("on main")}</span>
              ) : s.targets.map((target) => {
                const chip = shipChip(target, s.at);
                const cls = cn("whitespace-nowrap rounded px-1.5 text-meta tabular-nums no-underline", TONE[chip.tone]);
                return chip.deploy ? (
                  <Link key={target.target} data-ship-chip={chip.tone} href={entityRoute("deploy", chip.deploy) ?? "#"} title={chip.deploy} className={cn(cls, "hover:underline")}>{chip.label}</Link>
                ) : (
                  <span key={target.target} data-ship-chip={chip.tone} className={cls}>{chip.label}</span>
                );
              })}
            </span>
          </li>
        ))}
      </ul>
      {(hidden > 0 || (all && ships.length > SHIPS_SHOWN)) && (
        <button
          type="button"
          data-ship-more
          onClick={() => setAll((a) => !a)}
          className="-ml-1 mt-1 inline-flex min-h-6 items-center rounded px-1 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11"
        >
          {all ? t("Show less") : t("+{count} more", { count: hidden })}
        </button>
      )}
    </div>
  );
}

/** A session's pushes on a day it did not finish: "Shipped from <session>", then its lines. */
export function ShipHistoryEntry({ group }: { group: ShipGroup<PriorityShip> }) {
  const t = useT();
  const session = group.ships[0].session;
  return (
    <li data-ship-entry={group.key} className={cn(RANK_COLUMN.wide, "items-start")}>
      <span className="flex h-7 items-center justify-center [@media(pointer:coarse)]:h-11">
        <span aria-hidden data-timeline-node="ship" className="flex size-4 items-center justify-center rounded-full border border-sol-green/50 bg-sol-bg text-sol-green">
          <Rocket className="size-2.5" strokeWidth={2.5} />
        </span>
      </span>
      <div className="min-w-0 pb-2">
        <div className="flex min-h-7 items-baseline gap-2 py-1 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3">
          <span className="min-w-0 text-ui text-sol-text-muted">
            {t("Shipped from")}{" "}
            <Link href={entityRoute("session", session.short_id) ?? "#"} data-ship-session className="font-medium text-sol-text hover:underline">{session.title || session.short_id}</Link>
          </span>
          <span className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{TIME.format(group.at)}</span>
        </div>
        <ShipLines ships={group.ships} />
      </div>
    </li>
  );
}
