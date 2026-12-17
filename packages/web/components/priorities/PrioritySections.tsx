// /priorities' sections as lib/prioritySections sectionItems lays them out,
// one flat keyed list: a heading per workspace or person, a subheading per
// person or workspace inside it, each group's priorities, then its
// "Sleeping n" and "Stashed n" folds (completed ones are the timeline's,
// CompletedTimeline). Faces, workspace icons and ranks share the rank column;
// every heading and priority title starts at the text edge after it
// (lib/priorityList RANK_COLUMN, TEXT_EDGE). A heading is drawn as the inbox
// rail's sections are (components/inbox/ModernSectionHeader): its mark, its
// name, its count, a rule, and its fold's chevron at the right edge; the
// keyboard focus (usePriorityFocus) reaches a row as its `focus` and a folded
// heading by its key. After the sections, before the Completed timeline, the
// Evaluating section (EvaluatingSection): the priorities whose work is done
// and whose sessions are checking their goals, unranked. Its header, the
// Sleeping and Stashed folds' and the History timeline's are one FoldHeader.
import type { ReactNode } from "react";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { ChevronDown, Hourglass } from "lucide-react";
import type { PriorityRow } from "../../lib/priorities";
import { FACE_TEXT_EDGE, RANK_COLUMN, TEXT_EDGE, type ListLayout } from "../../lib/priorityList";
import type { SectionItem } from "../../lib/prioritySections";
import { headingFocusKey } from "../../lib/priorityNav";
import { AvatarImg } from "../../lib/avatarCache";
import { cn } from "../../lib/utils";
import { WorkspaceMark } from "./PrioritiesToolbar";
import { KB_FOCUS } from "./glance";

/** Draws one priority: `face` puts its owner's face after the rank (Workspace grouping); `mark` ends its head with its workspace's mark (rows of several workspaces under no workspace heading). */
export type BlockOf = (row: PriorityRow, opts?: { face?: boolean; mark?: boolean }) => ReactNode;

const LABEL = "text-mark font-semibold uppercase tracking-wide text-sol-text-dim";

/** A person's face, the size of a rank's digit. */
export function Face({ name, label = name, image, size = 16 }: { name: string; label?: string; image?: string | null; size?: number }) {
  const initial = name.trim()[0]?.toUpperCase() || "?";
  const box = { width: size, height: size };
  return (
    <span data-face={label} title={label} className="flex shrink-0">
      <AvatarImg
        src={image}
        alt={name}
        style={box}
        className="rounded-full object-cover"
        fallback={<span style={box} className="flex items-center justify-center rounded-full border border-sol-border/60 bg-sol-bg-highlight text-mark font-medium leading-none text-sol-text-muted">{initial}</span>}
      />
    </span>
  );
}

/** A priority's owner's face; the viewer's reads "You". */
export function OwnerFace({ row }: { row: Pick<PriorityRow, "owner" | "owner_image" | "mine"> }) {
  return <Face name={row.owner} label={row.mine ? "You" : row.owner} image={row.owner_image} />;
}

/**
 * A heading: its mark centred in the rank column, its name at the text edge,
 * its count, a rule to the right edge and the chevron there; the whole line
 * folds it. `top` is a section's own heading (a workspace, or a person grouped
 * first), in the body face; otherwise it is a group's small-caps label inside one.
 */
function Heading({ mark, name, count, top, gap, level, layout, folded, onFold, focused, ...data }: {
  mark: ReactNode;
  name: string;
  count?: number;
  top?: boolean;
  gap?: boolean;
  level: number;
  layout: ListLayout;
  folded: boolean;
  onFold: () => void;
  /** The keyboard focus's key, when it is on this (folded) heading. */
  focused?: string;
} & Record<`data-${string}`, string>) {
  // A heading among the rows, never one of them: the list counts priorities alone.
  return (
    <div
      role="heading"
      aria-level={level}
      {...data}
      data-folded={folded || undefined}
      data-kb-focus={focused}
      className={cn(RANK_COLUMN[layout], "items-center", top ? "pb-1 pt-1" : "pt-2", gap && "mt-5", focused && KB_FOCUS)}
    >
      <span className="flex justify-center">{mark}</span>
      <button
        type="button"
        data-fold-toggle
        aria-expanded={!folded}
        aria-label={folded ? `Expand ${name}` : `Collapse ${name}`}
        onClick={onFold}
        className="flex min-h-6 min-w-0 items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-sol-text-dim/60 [@media(pointer:coarse)]:min-h-11"
      >
        <span data-heading-name className={cn("min-w-0 truncate", top ? "text-ui font-semibold text-sol-text" : LABEL)}>{name}</span>
        {count != null && <span data-heading-count className="shrink-0 text-mark tabular-nums text-sol-text-dim">{count}</span>}
        <span aria-hidden className="h-px min-w-4 flex-1 bg-sol-border" />
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-sol-text-dim transition-transform", folded && "-rotate-90")} />
      </button>
    </div>
  );
}

/**
 * The header every fold under the ranked list draws alike (Sleeping, Stashed,
 * Evaluating, History): its mark in the rank column, its name, its count, a
 * rule to the right edge, then `end` (History's day bars) and the chevron. The
 * whole line folds it. `level` makes it a heading (a section of the page);
 * with no `onToggle` it is that heading alone, unfoldable (a priority page's
 * History).
 */
export function FoldHeader({ mark, name, count, end, layout, open = true, onToggle, level, className, ...data }: {
  mark: ReactNode;
  name: string;
  count?: number;
  end?: ReactNode;
  layout: ListLayout;
  open?: boolean;
  onToggle?: () => void;
  level?: number;
  className?: string;
} & Record<`data-${string}`, string>) {
  const line = (
    <>
      <span className="flex justify-center">{mark}</span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="text-ui font-medium text-sol-text-muted">{name}</span>
        {count != null && <span className="shrink-0 text-meta tabular-nums text-sol-text-dim">{count}</span>}
        <span aria-hidden className="h-px min-w-4 flex-1 bg-sol-border/60" />
        {end}
        {onToggle && <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-sol-text-dim transition-transform", !open && "-rotate-90")} />}
      </span>
    </>
  );
  const box = cn(RANK_COLUMN[layout], "min-h-8 w-full items-center", className);
  const heading = level ? { role: "heading", "aria-level": level } : {};
  if (!onToggle) return <div {...heading} {...data} className={box}>{line}</div>;
  const button = (
    <button
      type="button"
      {...data}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(box, "rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-sol-text-dim/60 [@media(pointer:coarse)]:min-h-11")}
    >
      {line}
    </button>
  );
  return level ? <div {...heading}>{button}</div> : button;
}

/** A group's sleeping priorities, or its stashed and quiet ones, folded under a heading with the sessions' own mark (dormant, stashed). */
function PastFold({ rows, fold, block, layout, face, group, open, onToggle }: { rows: PriorityRow[]; fold: "sleeping" | "stashed"; block: BlockOf; layout: ListLayout; face?: boolean; group: string; open: boolean; onToggle: () => void }) {
  const sleeping = fold === "sleeping";
  return (
    // Not a priority: the list counts its rows, the fold's own list counts what it holds.
    <div role="presentation" {...(sleeping ? { "data-sleeping-priorities": "" } : { "data-past-priorities": "" })} data-priority-group={group}>
      <FoldHeader
        {...(sleeping ? { "data-sleeping-toggle": "" } : { "data-past-toggle": "" })}
        mark={<SessionStatusMark status={sleeping ? "dormant" : "stashed"} />}
        name={sleeping ? "Sleeping" : "Stashed"}
        count={rows.length}
        layout={layout}
        open={open}
        onToggle={onToggle}
        className="mt-3"
      />
      {open && <ol>{rows.map((r) => block(r, { face }))}</ol>}
    </div>
  );
}

const WORKSPACE_ICON = "size-3.5 shrink-0";

/** A heading item's data attribute, by what it heads: a section's workspace or person, a group's workspace or person label. */
function headingData(item: Extract<SectionItem, { kind: "heading" }>): Record<`data-${string}`, string> {
  const inner = item.key.slice(item.key.lastIndexOf("/") + 1);
  const workspace = inner.startsWith("ws:");
  const id = inner.slice(inner.indexOf(":") + 1);
  if (item.level === "section") return workspace ? { "data-section": id, "data-section-heading": id } : { "data-section": id, "data-person-heading": id };
  return workspace ? { "data-workspace-label": id } : { "data-person-label": id };
}

/**
 * lib/prioritySections sectionItems drawn as siblings of one list, each keyed
 * (a row by its short id), so Group by moves a row's block instead of
 * mounting it afresh under a new parent. A row draws a top border only after
 * another row, which is where each group's own list drew one between rows.
 * `items` are the ones the folds leave (lib/priorityGlance visibleItems).
 */
export function PrioritySections({ items, face, block, layout, folded, onFold, activeCounts, openPast, onTogglePast, focused }: {
  items: readonly SectionItem[];
  /** Workspace grouping: each row and fold starts past its owner's face. */
  face: boolean;
  block: BlockOf;
  layout: ListLayout;
  folded: ReadonlySet<string>;
  onFold: (heading: string) => void;
  /** A heading sectionItems gives no count (a group inside a section): its active priorities, by its key. */
  activeCounts: ReadonlyMap<string, number>;
  /** The Sleeping and Stashed folds open, by their item key. */
  openPast: ReadonlySet<string>;
  onTogglePast: (key: string) => void;
  /** The keyboard focus's key (usePriorityFocus). */
  focused: string | null;
}) {
  // The page title is the h1; a group's label sits a level under its section's heading when one is drawn.
  const nested = items.some((i) => i.kind === "heading" && i.level === "section");
  let firstSection = true;
  return (
    <div role="list" data-priority-list>
      {items.map((item) => {
        if (item.kind === "row") return block(item.row, item.face ? { face: true } : undefined);
        if (item.kind === "past") {
          return <PastFold key={item.key} rows={item.rows} fold={item.fold} block={block} layout={layout} face={face} group={item.key.slice(0, item.key.lastIndexOf("/"))} open={openPast.has(item.key)} onToggle={() => onTogglePast(item.key)} />;
        }
        const top = item.level === "section";
        // Sections space themselves from each other, never from the toolbar before the first.
        const gap = top && !firstSection;
        if (top) firstSection = false;
        const mark = item.mark == null ? null : "workspace" in item.mark ? <WorkspaceMark workspace={item.mark.workspace} className={WORKSPACE_ICON} /> : <OwnerFace row={item.mark.face} />;
        const isFolded = folded.has(item.key);
        return (
          <Heading
            key={item.key}
            {...headingData(item)}
            top={top}
            gap={gap}
            level={top || !nested ? 2 : 3}
            layout={layout}
            mark={mark}
            name={item.name}
            count={item.count ?? activeCounts.get(item.key)}
            folded={isFolded}
            onFold={() => onFold(item.key)}
            focused={isFolded && focused === headingFocusKey(item.key) ? focused : undefined}
          />
        );
      })}
    </div>
  );
}

/**
 * The evaluating priorities, each the list's own block with no rank (they
 * left the ranking), under a FoldHeader as the Stashed fold's: the hourglass
 * in the rank column, the name, its count. Nothing while none is evaluating.
 */
export function EvaluatingSection({ rows, block, layout, face, workspaces, open, onToggle }: {
  rows: readonly PriorityRow[];
  block: BlockOf;
  layout: ListLayout;
  /** A teammate's priority is on the page: each row shows its owner's face. */
  face?: boolean;
  /** More than one workspace is shown: each row ends with its workspace's mark. */
  workspaces?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  if (rows.length === 0) return null;
  return (
    // As far from the list above as the Completed timeline keeps (CompletedTimeline).
    <section data-evaluating-priorities aria-label="Evaluating" className="mt-5">
      <FoldHeader
        data-evaluating-header=""
        mark={<Hourglass aria-hidden className="size-3.5 text-sol-text-dim" />}
        name="Evaluating"
        count={rows.length}
        layout={layout}
        level={2}
        open={open}
        onToggle={onToggle}
      />
      {open && <ol role="list">{rows.map((r) => block(r, { face, mark: workspaces }))}</ol>}
    </section>
  );
}
