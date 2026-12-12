// The pane strip's slot for the page it heads. A page in a split pane is
// already named by its strip (components/stage/StageSplitView PaneStrip), so
// its PageHeader draws no title row of its own: its count, status, actions and
// share go into this slot beside the strip's title, and its title and count name the
// strip (components/ui/page-header). Undefined outside a split pane's strip,
// and inside a page drawn within a page (a reveal band, an embedded doc),
// which resets it; `el` is null until the strip's slot has mounted.
import { createContext, useContext } from "react";

/** What names the strip once the page's header moved in: its title and count. */
export type PaneStripHead = { title: string; count: string | null };

export type PaneStripSlot = { el: HTMLElement | null; setHead: (head: PaneStripHead | null) => void };

export const PaneStripSlotCtx = createContext<PaneStripSlot | undefined>(undefined);

export const usePaneStripSlot = () => useContext(PaneStripSlotCtx);

/** True for what a page header put into the strip: a page's own close drops out there, since the pane's close and the way back already stand beside it. */
export const InPaneStripCtx = createContext(false);

export const useInPaneStrip = () => useContext(InPaneStripCtx);
