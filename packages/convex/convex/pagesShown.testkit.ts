import { internal } from "./_generated/api";
import type { World } from "./cardPages.testkit";

/** Drive the real internal fill in tests without advancing the scheduler's clock. */
export async function finishPageIndex(w: World) {
  if (await w.t.mutation(internal.pagesShown.ensureIndex, {})) return;
  while (!(await w.t.mutation(internal.pagesShown.fillIndex, { dry_run: false })).complete) { /* one bounded page */ }
}
