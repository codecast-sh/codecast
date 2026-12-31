import type { ComponentType, HTMLAttributes, ReactNode } from "react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { useTitlebarHead } from "../../hooks/useTitlebarHead";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { cn } from "../../lib/utils";
import { crumbsForTitle, type PlaceCrumb } from "../../lib/navPlace";
import { usePlaceCrumbs } from "../../hooks/usePlace";
import { useIsListBesideItem } from "../../lib/detailSplitContext";
import { BackControl } from "../nav/BackControl";
import { useBackTarget } from "../../hooks/useNavTrail";
import { PlaceCrumbs } from "../nav/PlaceCrumbs";
import { PageHeaderTitle } from "./page-header-title";
import { InPaneStripCtx, usePaneStripSlot } from "../stage/paneStripSlot";
import "./page-header.css";

// THE page header of the Modern style. Every top-level page names itself with
// this one bar, so the title sits in the same place, at the same size, on
// every page: one row of crumbs, icon, title and count on the left, tabs after
// them, actions and the share control on the right, and an optional second row
// for filters or a search field. There is no lede: a screen is not a document
// (AGENTS.md, UI conventions), so a sentence that used to sit under a title
// either states live state, and becomes the count or a chip in the actions, or
// goes.
//
// Classic and Minimal keep each page's own header: a page passes it as
// `legacy`, and outside Modern that is all this renders.
//
// The bar is the page's titlebar in zen mode (hooks/useTitlebarHead), so a
// page that draws it never lends a TitlebarStrip of its own. Sizes and
// wrapping live in page-header.css.
//
// In a split pane the strip above the page already names it, so the header
// draws no title row: its title and count name the strip, and its status,
// tabs, way back, actions and share go into it (components/stage/paneStripSlot);
// a second row (filters, a search field) stays at the page's top. A header
// whose title is the page's own content (renamable, or drawn by the page),
// one that asks to (`ownRow`: its class styles what it holds), and a list
// beside its open item, keep their row.
//
// Wayfinding: the row opens with the back control, which names where it goes
// (the trail's last step, else the page's parent), then the page's place as
// crumbs (Section › Parent), then the title. A person always knows where they
// are and how to get back to where they were.

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title" | "children"> {
  /** The page's own header, drawn instead of the bar in Classic and Minimal. */
  legacy: ReactNode;
  /** The page's name as the sidebar spells it (lib/navRegistry). */
  title: string;
  /** A 16px lucide icon before the title. */
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  /** How many things the page shows, said quietly after the title. */
  count?: number | string | null;
  /** Where a detail page sits, before the title; the header draws the chevron.
   *  Left out, the header draws the page's place from its address
   *  (lib/navPlace): Section › Parent, each a link. */
  crumbs?: ReactNode;
  /** Its place, where the page knows it better than its address does. */
  place?: PlaceCrumb[];
  /** The page's views, normally a SegmentedToggle, after the title and count. */
  tabs?: ReactNode;
  /** Right-aligned controls: ui/button at size sm, icon buttons with aria-labels. */
  actions?: ReactNode;
  /** The share control, always the last thing on the right. */
  share?: ReactNode;
  /** A second row for filters or a search field. */
  children?: ReactNode;
  /** The way back, first in the row. Left out, the back control that names
   *  where it goes (components/nav/BackControl); false for none (a page drawn
   *  inside another page, which owns the way out). */
  back?: ReactNode | false;
  /** With no trail to walk back along, the parent Back goes up to, when the
   *  page knows it better than its address does. */
  backFallback?: { label: string; href: string } | null;
  /** In place of the icon: the object's own mark (a project's diamond, a face). */
  glyph?: ReactNode;
  /** The object's state, right after its name: a status chip or picker. */
  status?: ReactNode;
  /** Present when the viewer may rename the object: click the title to edit. */
  onRename?: (next: string) => void;
  renameLabel?: string;
  /** The title as the page draws it (its own rename field), in place of the h1. */
  titleNode?: ReactNode;
  /** The object is named by a sentence (a task): its name takes a line of its own, under the way back
   *  and the actions, so it reads whole rather than squeezed beside them. */
  titleLine?: boolean;
  /** Keeps the header's own row in a split pane rather than moving into the pane's strip: for a page
   *  whose header styles what it holds through its own class (Ops' named container, Changes' tokens). */
  ownRow?: boolean;
}

export function PageHeader({ legacy, ...props }: PageHeaderProps) {
  return useIsModernStyle() ? <PageHeaderBar {...props} /> : <>{legacy}</>;
}

/** The page's place from its address, minus any crumb the title already says. */
function AutoCrumbs({ title, backLabel }: { title: string; backLabel?: string | null }) {
  return <PlaceCrumbs crumbs={crumbsForTitle(usePlaceCrumbs(), title, backLabel)} />;
}

function PageHeaderBar({ title, icon: Icon, count, crumbs, place, tabs, actions, share, children, className, back, backFallback, glyph, status, onRename, renameLabel, titleNode, titleLine, ownRow, ...rest }: Omit<PageHeaderProps, "legacy">) {
  // The first row is the titlebar, not the whole header: it holds the side
  // padding the zen inset replaces, and it sits on the header's own surface.
  const titlebarRef = useTitlebarHead<HTMLDivElement>();
  // The list beside an open item leaves the way back to the item's header.
  const besideItem = useIsListBesideItem();
  const backTarget = useBackTarget(backFallback);
  const backShown = back === undefined && !besideItem;
  // A list beside its open item keeps its own row: the item's header heads the pane.
  const strip = usePaneStripSlot();
  const inStrip = strip !== undefined && !besideItem && !onRename && !titleNode && !ownRow;
  const setStripHead = inStrip ? strip.setHead : null;
  // The count names the pane beside its title.
  const stripCount = count != null && count !== "" ? String(count) : null;
  // eslint-disable-next-line no-restricted-syntax -- hands the title to the strip that draws it, and takes it back on unmount
  useEffect(() => {
    if (!setStripHead) return;
    setStripHead({ title, count: stripCount });
    return () => setStripHead(null);
  }, [setStripHead, title, stripCount]);
  if (inStrip) {
    if (!strip.el) return null;
    // Out of room, the strip's title gives way first, then these wrap onto a second line rather than clip.
    const head = createPortal(
      <InPaneStripCtx.Provider value={true}>
        <div data-cc-page-head-strip className="flex min-w-0 grow flex-wrap items-center gap-x-1.5 gap-y-0.5 py-0.5">
          {status ? <div data-cc-page-status className="flex min-w-0 flex-wrap items-center gap-1.5">{status}</div> : null}
          {tabs ? <div data-cc-page-tabs className="flex min-w-0 flex-wrap items-center gap-1.5">{tabs}</div> : null}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            {back === undefined ? <BackControl fallback={backFallback} /> : back || null}
            {actions}
            {share}
          </div>
        </div>
      </InPaneStripCtx.Provider>,
      strip.el,
    );
    // The second row (filters, a search field) is the page's own: it stays at the page's top.
    return children ? (
      <>
        {head}
        <header data-cc-page-head className={cn("border-b border-sol-border bg-sol-bg", className)} {...rest}>
          <div className="cc-page-head__sub pt-2">{children}</div>
        </header>
      </>
    ) : head;
  }
  const backNode = back === undefined ? (besideItem ? null : <BackControl fallback={backFallback} divider className={titleLine ? "shrink" : undefined} />) : back || null;
  const crumbsNode = place ? <PlaceCrumbs crumbs={place} /> : crumbs === undefined ? (
    <AutoCrumbs title={title} backLabel={backShown ? backTarget?.label : null} />
  ) : crumbs ? (
    <>
      <div className="flex shrink-0 items-center gap-1 text-ui text-sol-text-dim">{crumbs}</div>
      <ChevronRight className="size-3.5 shrink-0 text-sol-text-dim" aria-hidden />
    </>
  ) : null;
  const lead = backNode || crumbsNode ? <>{backNode}{crumbsNode}</> : null;
  // On its own line the name may wrap: what sits beside it centres on its first line (h-6, text-read's line height).
  const firstLine = titleLine ? "h-6" : "";
  const name = (
    <>
      {glyph ? <span className={cn("inline-flex shrink-0 items-center", firstLine)}>{glyph}</span> : Icon ? <Icon className="size-4 shrink-0 text-sol-text-muted" aria-hidden /> : null}
      {titleNode ?? <PageHeaderTitle title={title} onRename={onRename} renameLabel={renameLabel} />}
      {status ? <div data-cc-page-status className={cn("flex shrink-0 items-center gap-1.5", firstLine)}>{status}</div> : null}
      {count != null && count !== "" ? (
        <span data-cc-page-count className={cn("inline-flex shrink-0 items-center text-meta tabular-nums text-sol-text-dim", firstLine)}>{count}</span>
      ) : null}
    </>
  );
  return (
    <header data-cc-page-head className={cn("border-b border-sol-border bg-sol-bg", className)} {...rest}>
      <div ref={titlebarRef} className="cc-page-head__row">
        {titleLine ? (
          <>
            {/* The way back and the place give way (truncate) before the actions leave their line. */}
            {lead ? <div data-cc-page-lead className="flex min-w-[6rem] flex-1 basis-0 items-center gap-2">{lead}</div> : null}
            <div data-cc-page-name className={cn("flex min-w-0 items-start gap-2", lead ? "order-last basis-full" : "flex-1 basis-0")}>{name}</div>
          </>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            {lead}
            {name}
          </div>
        )}
        {tabs ? <div className="flex min-w-0 items-center gap-2">{tabs}</div> : null}
        {actions || share ? (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            {actions}
            {share}
          </div>
        ) : null}
      </div>
      {children ? <div className="cc-page-head__sub">{children}</div> : null}
    </header>
  );
}

type DataProps = { [key: `data-${string}`]: unknown };

/**
 * A page whose Classic header sits at the top of its own column. In Classic
 * and Minimal this is that page exactly: the scroller (`legacyScroll`, absent
 * when the shell scrolls the page) around the column (`legacyColumn`) that
 * opens with the header. In Modern the header is pinned above a scroller
 * that spans the pane, and the column (`column`) scrolls under it.
 */
export function PageFrame({ header, legacyScroll, legacyScrollProps, legacyColumn, legacyColumnProps, column, rootProps, children }: {
  /** A PageHeader: the page's own header in Classic, the bar in Modern. */
  header: ReactNode;
  legacyScroll?: string;
  legacyScrollProps?: DataProps;
  legacyColumn: string;
  legacyColumnProps?: DataProps;
  /** Modern: the column under the bar. */
  column: string;
  /** Modern: data attributes the page's root carries. */
  rootProps?: DataProps;
  children: ReactNode;
}) {
  if (useIsModernStyle()) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-sol-bg" {...rootProps}>
        {header}
        <div data-main-scroll className="min-h-0 flex-1 overflow-y-auto">
          <div className={column}>{children}</div>
        </div>
      </div>
    );
  }
  const page = (
    <div className={legacyColumn} {...legacyColumnProps}>
      {header}
      {children}
    </div>
  );
  return legacyScroll === undefined ? page : <div className={legacyScroll} {...legacyScrollProps}>{page}</div>;
}
