import { entityRoute } from "@codecast/shared/entities";
import { runHref } from "../decisionLinks";

/** Where a problem's fix is read: the change its run is an attempt at, else the card that shipped it, else the run. */
export const fixHref = (run: { _id: string; change_short_id?: string | null }, card?: string | null): string =>
  (run.change_short_id && entityRoute("change", run.change_short_id)) || (card ? `/decisions/${card}` : runHref(run._id));
