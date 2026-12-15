import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Target, User } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { badgeVariants } from "../ui/badge";
import { HoverCard } from "../ui/HoverCard";
import { TeamIcon } from "../TeamIcon";
import { PriorityCard, PrioritySheet } from "../priorities/PriorityRef";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import { useEntityResolution } from "../../lib/entityDisplay";
import { priorityHref } from "../../lib/priorities";
import { Mark } from "../Mark";
import { useInboxStore } from "../../store/inboxStore";
import { handicapText, rankTitle, workspaceMarkOf, type PriorityRankLabel } from "../../store/priorityOrder";

/**
 * On a session card filed under one of the viewer's priorities: the
 * priority's target glyph when the card is the session that runs it, its rank
 * ("#2"; the title is in its card and its label), the handicap its workspace
 * carries this hour, which a mod publishes ("#2 +1"), then that
 * workspace's icon when the priority is in another workspace than the active
 * one. It behaves as the `pri-N` pill does (priorities/PriorityRef): a mouse
 * hovers it for the priority's card and clicks through to its page; a finger
 * taps it for the same card as a sheet. The card's row is asked for only when
 * it opens, so a list of chips fetches nothing. `neutral`: grey, on a row that
 * asks nothing of the eye (Shipping, Sleeping); `workspaceMark` false leaves
 * the workspace's icon off (a Shipping row, whose own mark is a rocket a team
 * icon can be too), and its label still names the workspace. `sessionId`:
 * the session the card is for, which the page opens at and highlights.
 */
export function PriorityRankChip({ rank, sessionId, neutral = false, workspaceMark = true }: { rank: NonNullable<PriorityRankLabel>; sessionId?: string; neutral?: boolean; workspaceMark?: boolean }) {
  const teams = useInboxStore((s) => (rank.workspace ? s.teams : null));
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = rank.workspace ? workspaceMarkOf(rank.workspace, teams, viewerId) : null;
  // The card it sits on selects its session on a click; nothing in the chip,
  // its hover card or its sheet (portals, which bubble through React) does.
  // The data attributes sit on the outermost element: the compact card's
  // stylesheet keeps `[data-priority-rank]` on its one line.
  return (
    <span
      data-priority-rank={rank.rank}
      data-priority-workspace={rank.workspace ?? undefined}
      data-priority-neutral={neutral ? "" : undefined}
      className="inline-flex shrink-0"
      onClick={(e) => e.stopPropagation()}
    >
      <PriorityChipLink shortId={rank.shortId} sessionId={sessionId} neutral={neutral} label={rankTitle(rank, mark)}>
        {rank.own && <Mark id="inbox.priority_own" quiet><Target className="size-3 shrink-0" aria-hidden /></Mark>}
        <Mark id="inbox.priority_rank" quiet><span className="tabular-nums">#{rank.rank}</span></Mark>
        {!!rank.handicap && <Mark id="inbox.priority_handicap" quiet><span data-priority-handicap={rank.handicap} className="tabular-nums opacity-70">{handicapText(rank.handicap)}</span></Mark>}
        {mark && workspaceMark && (
          <Mark id="inbox.priority_workspace" tinted quiet>
            {mark.personal
              ? <User className="size-3 shrink-0 text-sol-text-muted" aria-hidden />
              : <TeamIcon icon={mark.icon} color={neutral ? null : mark.color} className="size-3 shrink-0" />}
          </Mark>
        )}
      </PriorityChipLink>
    </span>
  );
}

/**
 * A priority chip's badge and what pressing it does, for any chip that names a priority (this rank chip, the calls
 * board's owner and rank): a cyan badge (grey when `neutral`) linking to the priority's page, where a mouse hovers
 * for the priority's card and a finger taps for the same card as a sheet. `children` is what the badge says; `label`
 * spells it out for a screen reader.
 */
export function PriorityChipLink({ shortId, sessionId, neutral = false, label, className = "", children }: {
  shortId: string; sessionId?: string; neutral?: boolean; label: string; className?: string; children: ReactNode;
}) {
  const touch = useCoarsePointer();
  const [sheet, setSheet] = useState(false);
  return (
    <>
      <HoverCard card={<ChipCard shortId={shortId} session={sessionId} />} className="w-80 overflow-hidden" triggerClassName="inline-flex min-w-0 max-w-full" disabled={touch}>
        <Link
          href={priorityHref(shortId, sessionId)}
          data-priority-chip={shortId}
          aria-label={label}
          onClick={(e) => {
            if (!touch || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            setSheet(true);
          }}
          className={`${badgeVariants({ variant: neutral ? "neutral" : "cyan" })} min-w-0 gap-1 overflow-hidden no-underline hover:underline ${className}`}
        >
          {children}
        </Link>
      </HoverCard>
      {touch && sheet && <ChipSheet shortId={shortId} session={sessionId} onClose={() => setSheet(false)} />}
    </>
  );
}

/** The priority's row, asked for by its `pri-N` (lib/entityDisplay, which feeds priorities.show). */
function usePriorityRow(shortId: string): PriorityRow | null {
  return (useEntityResolution(shortId, "priority").entity as PriorityRow | null) ?? null;
}

// The card and the sheet open the page at the chip's session, as the chip itself does.
function ChipCard({ shortId, session }: { shortId: string; session?: string }) {
  const row = usePriorityRow(shortId);
  return row ? <PriorityCard row={row} session={session} /> : <div className="p-3 text-meta text-sol-text-dim">Loading {shortId}…</div>;
}

function ChipSheet({ shortId, session, onClose }: { shortId: string; session?: string; onClose: () => void }) {
  const row = usePriorityRow(shortId);
  return row ? <PrioritySheet row={row} open session={session} onOpenChange={(open) => { if (!open) onClose(); }} /> : null;
}
