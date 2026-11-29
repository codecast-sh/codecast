// A person's open milestones on active priorities by state, drawn after
// their heading's name and count (lib/priorityGlance stateCounts): each
// non-zero count is the milestone's state mark and its number, needs you
// (the bordered yellow mark, small), working, sleeping. `onPick` makes each
// count a button (the page narrows the list to that person and state). A
// count's one tooltip is its words ("2 need Ashot"): its mark stays quiet.
// Under a coarse pointer each count is a 44px box (COARSE_TARGET).
import { Mark } from "../Mark";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { STATE_COUNT_KINDS, stateCountLabel, type StateCountKind, type StateCounts as Counts } from "../../lib/priorityGlance";
import { cn } from "../../lib/utils";
import { COARSE_TARGET } from "./glance";

/** The bordered yellow Needs you mark (parts NeedsYouMark), at a heading's text size. */
function SmallNeedsYou() {
  return (
    <Mark id="session.needs_you" quiet>
      <span className="flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-sol-yellow/70 bg-sol-yellow/15">
        <SessionStatusMark status="needs_you" size={10} quiet />
      </span>
    </Mark>
  );
}

function CountMark({ kind }: { kind: StateCountKind }) {
  if (kind === "needs_you") return <SmallNeedsYou />;
  return <span className="flex size-4 shrink-0 items-center justify-center"><SessionStatusMark status={kind} size={12} quiet /></span>;
}

export function StateCounts({ counts, who, onPick }: {
  counts: Counts;
  /** Whose milestones: "you", or the teammate's first name. */
  who: string;
  onPick?: (kind: StateCountKind) => void;
}) {
  const shown = STATE_COUNT_KINDS.filter((k) => counts[k] > 0);
  if (!shown.length) return null;
  return (
    <span data-state-counts className="inline-flex shrink-0 items-center gap-2.5 text-mark font-normal normal-case tracking-normal tabular-nums text-sol-text-muted">
      {shown.map((kind) => {
        const label = stateCountLabel(kind, counts[kind], who);
        const body = <><CountMark kind={kind} />{counts[kind]}</>;
        if (!onPick) {
          return <span key={kind} data-state-count={kind} role="img" aria-label={label} title={label} className="inline-flex items-center gap-1">{body}</span>;
        }
        return (
          <button
            key={kind}
            type="button"
            data-state-count={kind}
            aria-label={label}
            title={label}
            onClick={() => onPick(kind)}
            className={cn("inline-flex items-center gap-1 rounded-control px-0.5 outline-none hover:text-sol-text focus-visible:ring-2 focus-visible:ring-sol-text-dim/60", COARSE_TARGET)}
          >
            {body}
          </button>
        );
      })}
    </span>
  );
}
