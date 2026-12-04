import { useContext, useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { Split } from "lucide-react";
import { useInboxStore, type ForkChild } from "../store/inboxStore";
import { branchSizeOf, originSizeSinceFork } from "../lib/branchCounts";
import { attemptLineLabel, familyHeading, isAttemptFamily } from "../hooks/useForkTree";
import { HoverCardsOff } from "../lib/hoverCardsOff";
import type { MainLine } from "../lib/cleanThread";

// Sentinel loadingBranchId for the origin-line chip, which has no fork id.
const MAIN_BRANCH = "main";

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

// Messages that arrived since you last left this branch. Baseline is your seen
// count (or the inherited history if you've never opened it), so a never-opened
// branch reads as fully unread and a fully-read one reads as zero.
function unreadOf(fork: ForkChild, seenCount: number | undefined, isActive: boolean): number {
  if (isActive) return 0;
  const total = fork.message_count ?? 0;
  const floor = typeof fork.fork_copied === "number" ? fork.fork_copied : 0;
  const baseline = Math.max(seenCount ?? floor, floor);
  return Math.max(0, total - baseline);
}

const Spinner = () => (
  <svg className="w-3 h-3 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
  </svg>
);

// Branch/fork glyph: lucide "Split" (diverging arrows). Replaces the old
// git-branch icon (vertical stroke + node) per explicit request.
const BranchIcon = ({ className }: { className?: string }) => (
  <Split className={className} />
);

export function BranchSelector({
  forkChildren,
  activeBranchId,
  onSwitchBranch,
  loadingBranchId,
  mainLine,
  onFork,
}: {
  forkChildren: ForkChild[];
  activeBranchId: string | null;
  onSwitchBranch: (convId: string | null) => void;
  loadingBranchId?: string | null;
  mainLine?: MainLine;
  onFork?: () => void;
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // The fork preview portals to the body; a surface that opens nothing on hover keeps it shut.
  const previewsOff = useContext(HoverCardsOff);
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number } | null>(null);
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const seenMessageCount = useInboxStore((s) => s._seenMessageCount);
  // The origin line's live total, read here (a scalar subscription on the one
  // small component that shows it) rather than threaded through the
  // conversation view, which would re-render the whole thread on every message
  // the origin receives. The inbox row is live for every cached session; the
  // conversation record covers an origin the inbox window no longer holds.
  const originId = forkChildren.find((f) => f.origin_id)?.origin_id;
  const originMessageCount = useInboxStore((s) =>
    originId ? s.sessions[originId]?.message_count ?? s.conversations[originId]?.message_count : undefined,
  );
  // A clean thread sizes the line by the rows it draws (cleanMainLines).
  const mainSize = (mainLine?.drawnSize !== undefined ? mainLine.drawnSize : originSizeSinceFork(forkChildren, originMessageCount)) ?? 0;

  useEffect(() => {
    if (!hoveredId || hoveredId === MAIN_BRANCH) {
      setTooltipPos(null);
      return;
    }
    const btn = buttonRefs.current[hoveredId];
    if (btn) {
      const rect = btn.getBoundingClientRect();
      setTooltipPos({ top: rect.bottom + 4, left: rect.left });
    }
  }, [hoveredId]);

  const hoveredFork = hoveredId && hoveredId !== MAIN_BRANCH ? forkChildren.find(f => f._id === hoveredId) : null;
  const hoveredUnread = hoveredFork
    ? unreadOf(hoveredFork, seenMessageCount[hoveredFork._id], activeBranchId === hoveredFork._id)
    : 0;
  const hoveredBranchSize = hoveredFork ? branchSizeOf(hoveredFork) : 0;

  // Every continuation of the fork point — the origin line plus each fork — is a
  // peer branch. They render through one path; the only distinction is which one
  // is active, and each is labeled by the prompt that sent it its own way. The
  // origin line falls back to "main" when it has no distinguishing prompt after
  // the fork point (common on orchestration lines that just keep running tools).
  // A cloud agent's other attempts at this prompt are named by attempt (isAttemptFamily).
  const attempts = isAttemptFamily(forkChildren);
  const branches = [
    {
      key: MAIN_BRANCH,
      id: null as string | null,
      label: (attempts ? attemptLineLabel(true, null) : mainLine?.preview) || "main",
      size: mainSize,
      unread: 0,
      isActive: !activeBranchId,
      isLoading: loadingBranchId === MAIN_BRANCH,
    },
    ...forkChildren.map((fork) => {
      const isActive = activeBranchId === fork._id;
      return {
        key: fork._id,
        id: fork._id as string | null,
        label: (attempts ? attemptLineLabel(false, fork.title) : fork.first_divergent_preview || fork.title) || fork.short_id || "fork",
        size: branchSizeOf(fork),
        unread: unreadOf(fork, seenMessageCount[fork._id], isActive),
        isActive,
        isLoading: loadingBranchId === fork._id,
      };
    }),
  ];

  return (
    <div className="mt-3 ml-8 mr-4">
      <div className="flex items-center gap-1.5 mb-1.5">
        <BranchIcon className="w-3.5 h-3.5 text-sol-cyan" />
        <span className="text-mark text-sol-text-dim uppercase tracking-wider font-medium">
          {familyHeading(forkChildren, branches.length)}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {branches.map(({ key, id, label, size, unread, isActive, isLoading }) => {
          const isHovered = hoveredId === key;
          // All-new (never opened): tint the size itself. Partially-read: keep a
          // muted size and add a "+N" unread pill so both numbers stay legible.
          const allUnread = unread > 0 && unread >= size;
          const partialUnread = unread > 0 && unread < size;

          return (
            <div key={key} className="relative">
              <button
                ref={(el) => { buttonRefs.current[key] = el; }}
                onClick={() => onSwitchBranch(id)}
                onMouseEnter={() => setHoveredId(key)}
                onMouseLeave={() => setHoveredId(null)}
                className={`text-xs px-2.5 py-1 rounded border transition-all flex items-center gap-1.5 max-w-[240px] ${
                  isActive
                    ? "bg-sol-cyan/10 text-sol-cyan border-sol-cyan/30 font-medium"
                    : isHovered
                      ? "bg-sol-bg-alt text-sol-text-secondary border-sol-border"
                      : "text-sol-text-dim border-sol-border/50 hover:border-sol-border"
                }`}
              >
                {isLoading && <Spinner />}
                {!isLoading && unread > 0 && (
                  <span className="w-1.5 h-1.5 rounded-full bg-sol-cyan flex-shrink-0" aria-hidden />
                )}
                <span className="truncate">{label}</span>
                {size > 0 && (
                  <span
                    className={`text-meta tabular-nums flex-shrink-0 inline-flex items-center gap-0.5 ${
                      allUnread
                        ? "text-sol-cyan font-semibold"
                        : isActive ? "text-sol-cyan/70" : "text-sol-text-dim"
                    }`}
                    title={`${size} message${size === 1 ? "" : "s"} in this branch since the fork`}
                  >
                    <BranchIcon className="w-2.5 h-2.5 opacity-70" />
                    {size}
                  </span>
                )}
                {partialUnread && (
                  <span className="text-meta tabular-nums flex-shrink-0 px-1 rounded-full bg-sol-cyan text-sol-bg font-semibold leading-tight">
                    +{unread}
                  </span>
                )}
              </button>
            </div>
          );
        })}

        {onFork && (
          <button
            onClick={onFork}
            className="text-xs px-2.5 py-1 rounded border border-dashed border-sol-border/60 text-sol-text-dim hover:text-sol-cyan hover:border-sol-cyan/50 hover:bg-sol-cyan/10 transition-all flex select-none items-center gap-1.5"
            title="Fork the conversation from this message"
          >
            <BranchIcon className="w-3 h-3" />
            <span>Fork here</span>
          </button>
        )}
      </div>

      {hoveredFork && tooltipPos && !previewsOff && createPortal(
        <div
          className="fixed z-[9999] px-3 py-2 rounded-lg bg-sol-bg border border-sol-border shadow-xl text-meta text-sol-text-secondary pointer-events-none ring-1 ring-black/5 max-w-[300px]"
          style={{ top: tooltipPos.top, left: tooltipPos.left }}
        >
          <div className="font-medium text-sol-text truncate">{hoveredFork.title || "Untitled fork"}</div>
          <div className="flex items-center gap-1.5 mt-1 text-sol-text-dim flex-wrap">
            {hoveredFork.username && <span>{hoveredFork.username}</span>}
            {hoveredFork.updated_at && (
              <>
                <span className="text-sol-border">·</span>
                <span>{relativeTime(hoveredFork.updated_at)}</span>
              </>
            )}
            {hoveredFork.status === "active" && (
              <>
                <span className="text-sol-border">·</span>
                <span className="text-sol-green">active</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5 mt-1 text-sol-text-dim flex-wrap">
            {hoveredFork.agent_type && <span className="text-sol-cyan">{hoveredFork.agent_type}</span>}
            <span className="text-sol-border">·</span>
            <span>
              <span className="text-sol-text-secondary tabular-nums">{hoveredBranchSize}</span> in branch
            </span>
            {hoveredUnread > 0 && (
              <>
                <span className="text-sol-border">·</span>
                <span className="text-sol-cyan tabular-nums">{hoveredUnread} unread</span>
              </>
            )}
            {hoveredFork.message_count != null && (
              <>
                <span className="text-sol-border">·</span>
                <span className="opacity-70 tabular-nums">{hoveredFork.message_count} total</span>
              </>
            )}
          </div>
          {hoveredFork.last_message_preview && (
            <div className="mt-1.5 pt-1.5 border-t border-sol-border/50 text-sol-text-dim line-clamp-2 whitespace-normal">
              {hoveredFork.last_message_role === "user" && <span className="text-sol-text-dim/70">You: </span>}
              {hoveredFork.last_message_preview}
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
