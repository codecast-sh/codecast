// The Decisions list's view as the page holds it: the address when it names
// any field (a link is a view), else Mine, with the filters and sort the ui
// prefs bag last held when that was a view of Mine. So the page always opens
// on Mine, however it was last left. A decision opened from the list carries
// the view in its own address, so the list beside it stays as it was. Every
// change is written to both. A scoped list (Flows' For you) keeps its view for
// as long as it is open and never rewrites the page's. Saved views store the
// same fields, and open by an address that names them.
import { useCallback, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useInboxStore } from "../store/inboxStore";
import { useActiveTabAddress } from "../src/compat/shellTab";
import { useTabContext } from "../lib/tabParams";
import { sharePageUrl } from "../lib/utils";
import { VIEW_ID_KEY } from "../lib/savedViews";
import { addressedView, decisionsHref, decisionView, isDecisionsPath, shownPrefs, viewFields, withView, type DecisionView } from "../lib/decisions/decisionRows";

export type DecisionViewState = {
  view: DecisionView;
  /** The stored fields (what a saved view compares and keeps), the open saved view's id included. */
  prefs: Record<string, string>;
  set: (patch: Partial<DecisionView>) => void;
  /** Replace the whole view: restoring a saved one has to drop the fields it does not carry. */
  replace: (prefs: Record<string, string>) => void;
  shareUrl: () => string;
};

const decisionsAddress = (address: string) => (isDecisionsPath(address.split(/[?#]/)[0]) ? address : "");

/** The list view this address names: on the Decisions page or a decision opened from it. Any other page's params are
 *  its own. Outside every pane (the sidebar) it is the active tab's address: a move inside a tab never reaches the
 *  router's params. */
export function useAddressedDecisionView(): Record<string, string> {
  const inPane = !!useTabContext();
  const params = useSearchParams();
  const pathname = usePathname();
  const tabAddress = useActiveTabAddress(decisionsAddress);
  const address = !inPane && tabAddress !== null ? tabAddress : `${pathname}?${params ?? ""}`;
  return useMemo(() => addressedView(address), [address]);
}

/** The stored fields the Decisions page shows at this address (what the sidebar lights a saved view by). */
export function useShownDecisionPrefs(): Record<string, string> {
  const addressed = useAddressedDecisionView();
  const saved = useInboxStore((s) => s.clientState.ui?.decision_view);
  return useMemo(() => shownPrefs(addressed, saved, VIEW_ID_KEY), [addressed, saved]);
}

export function useDecisionView(opts: { scoped?: Partial<DecisionView> } = {}): DecisionViewState {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? "/decisions";
  const shown = useShownDecisionPrefs();
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  const [scopedPrefs, setScopedPrefs] = useState<Record<string, string>>(() => viewFields(decisionView(opts.scoped ?? {})));
  const scoped = !!opts.scoped;

  const prefs = scoped ? scopedPrefs : shown;
  const view = useMemo(() => decisionView(prefs), [prefs]);

  const replace = useCallback((next: Record<string, string>) => {
    if (scoped) { setScopedPrefs(next); return; }
    updateClientUI({ decision_view: next });
    // The page's other params (its mode, the set or queue an open decision is walked in) ride along.
    const here = params?.toString();
    router.replace(withView(here ? `${pathname}?${here}` : pathname, viewFields(decisionView(next))));
  }, [scoped, updateClientUI, pathname, router, params]);

  const set = useCallback((patch: Partial<DecisionView>) => {
    const next = { ...view, ...patch };
    // A new tab starts from that tab's grouping; a new sort from its own direction.
    if (patch.tab && patch.group === undefined) { next.group = decisionView({ tab: patch.tab }).group; next.sub = "none"; }
    // Mine is one person's, so an owner picked on another tab would empty it.
    if (patch.tab === "mine") next.owner = "";
    if (patch.sort && patch.dir === undefined) next.dir = decisionView({ sort: patch.sort }).dir;
    if (patch.group === "none") next.sub = "none";
    const fields = viewFields(decisionView(next));
    replace(prefs[VIEW_ID_KEY] ? { ...fields, [VIEW_ID_KEY]: prefs[VIEW_ID_KEY] } : fields);
  }, [view, prefs, replace]);

  const shareUrl = useCallback(() => sharePageUrl(decisionsHref(view)), [view]);

  return { view, prefs, set, replace, shareUrl };
}
