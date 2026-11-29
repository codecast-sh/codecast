// /priorities' sections as lib/prioritySections sectionItems lays them out,
// one flat keyed list: a heading per workspace or person, a subheading per
// person or workspace inside it, each group's priorities, and "Set aside and
// quiet n" as each group's last row (completed ones are the timeline's,
// CompletedTimeline). Faces, workspace icons and ranks share the rank column;
// every heading and priority title starts at the text edge after it
// (lib/priorityList RANK_COLUMN, TEXT_EDGE). Each heading folds to one line
// (its count, a person's milestone counts, and a summary of what it folds);
// the keyboard focus (usePriorityFocus) reaches a row as its `focus` and a
// folded heading by its key.
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { PriorityRow } from "../../lib/priorities";
import { FACE_TEXT_EDGE, RANK_COLUMN, TEXT_EDGE, type ListLayout } from "../../lib/priorityList";
import type { SectionItem } from "../../lib/prioritySections";
import type { PersonCounts, StateCountKind } from "../../lib/priorityGlance";
import { headingFocusKey } from "../../lib/priorityNav";
import { AvatarImg } from "../../lib/avatarCache";
import { cn } from "../../lib/utils";
import { WorkspaceMark } from "./PrioritiesToolbar";
import { FoldChevron } from "./FoldToggle";
import { KB_FOCUS } from "./glance";
import { StateCounts } from "./StateCounts";

/** Draws one priority: `face` puts its owner's face after the rank (Workspace grouping). */
export type BlockOf = (row: PriorityRow, opts?: { face?: boolean }) => ReactNode;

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
 * A heading: its mark centred in the rank column, its name at the text edge.
 * `top` is a section's own heading (a workspace, or a person grouped first);
 * otherwise it is a group's small-caps label inside one.
 */
function Heading({ mark, name, count, top, gap, level, layout, folded, onFold, summary, counts, focused, ...data }: {
  mark: ReactNode;
  name: string;
  count?: number;
  top?: boolean;
  gap?: boolean;
  level: number;
  layout: ListLayout;
  folded: boolean;
  onFold: () => void;
  /** What a folded heading folds away, in a line. */
  summary?: string;
  /** A person's milestone counts, drawn after the count. */
  counts?: ReactNode;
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
      className={cn(RANK_COLUMN[layout], "items-center", top ? "border-b border-sol-border/60 pb-2 pt-1" : "pt-2", gap && "mt-6", focused && KB_FOCUS)}
    >
      <span className="flex justify-center">{mark}</span>
      <span className={cn("flex min-w-0 items-center gap-2", top ? "text-ui font-semibold text-sol-text" : LABEL)}>
        {/* The name toggles the fold too; the chevron is the control a keyboard or screen reader uses. */}
        {/* The summary is cut first: its flex basis is 0, so it takes only the width left after the name, count, chevron and
            state counts (none of which shrink) and vanishes when none is left. The name gives way only when it alone overflows. */}
        <span data-heading-name onClick={onFold} className="min-w-0 truncate cursor-pointer">{name}</span>
        {count != null && <span data-heading-count className="shrink-0 font-normal tabular-nums text-sol-text-dim">{count}</span>}
        <FoldChevron folded={folded} onToggle={onFold} label={name} />
        {counts}
        {folded && summary && <span data-fold-summary className="min-w-0 flex-1 truncate text-meta font-normal normal-case tracking-normal text-sol-text-dim">{summary}</span>}
      </span>
    </div>
  );
}

/** A group's set-aside and quiet priorities, folded, starting at the title edge (past the face column in Workspace grouping). */
function PastFold({ rows, block, layout, face, group, open, onToggle }: { rows: PriorityRow[]; block: BlockOf; layout: ListLayout; face?: boolean; group: string; open: boolean; onToggle: () => void }) {
  return (
    // Not a priority: the list counts its rows, the fold's own list counts what it holds.
    <div role="presentation" data-past-priorities data-priority-group={group}>
      <div className={cn(face ? FACE_TEXT_EDGE[layout] : TEXT_EDGE[layout], "py-1")}>
        <button
          type="button"
          data-past-toggle
          aria-expanded={open}
          onClick={onToggle}
          className={cn("-ml-1 inline-flex min-h-6 items-center gap-1 rounded px-1 hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11", LABEL)}
        >
          Set aside and quiet <span className="font-normal tabular-nums">{rows.length}</span>
          <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} aria-hidden />
        </button>
      </div>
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
export function PrioritySections({ items, face, block, layout, folded, onFold, summaries, counts, activeCounts, onPickCount, openPast, onTogglePast, focused }: {
  items: readonly SectionItem[];
  /** Workspace grouping: each row and fold starts past its owner's face. */
  face: boolean;
  block: BlockOf;
  layout: ListLayout;
  folded: ReadonlySet<string>;
  onFold: (heading: string) => void;
  /** Each folded heading's one line, by its key. */
  summaries: ReadonlyMap<string, string>;
  /** Each person heading's milestone counts, by its key. */
  counts: ReadonlyMap<string, PersonCounts>;
  /** A heading sectionItems gives no count (a group inside a section): its active priorities, by its key. */
  activeCounts: ReadonlyMap<string, number>;
  /** A count pressed: the list narrows to that person and state. */
  onPickCount: (uid: string, kind: StateCountKind) => void;
  /** The "Set aside and quiet" folds open, by their item key. */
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
          return <PastFold key={item.key} rows={item.rows} block={block} layout={layout} face={face} group={item.key.slice(0, -"/past".length)} open={openPast.has(item.key)} onToggle={() => onTogglePast(item.key)} />;
        }
        const top = item.level === "section";
        // Sections space themselves from each other, never from the toolbar before the first.
        const gap = top && !firstSection;
        if (top) firstSection = false;
        const mark = item.mark == null ? null : "workspace" in item.mark ? <WorkspaceMark workspace={item.mark.workspace} className={WORKSPACE_ICON} /> : <OwnerFace row={item.mark.face} />;
        const person = counts.get(item.key);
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
            summary={summaries.get(item.key)}
            counts={person && <StateCounts counts={person.counts} who={person.who} onPick={(kind) => onPickCount(person.uid, kind)} />}
            focused={isFolded && focused === headingFocusKey(item.key) ? focused : undefined}
          />
        );
      })}
    </div>
  );
}
