// Small pieces every builder of an inbox row shares (conversations.ts, orgWaiting.ts).
import type { TeamFeedFilter } from "../privacy";
import { withCtx, type MemoGet } from "./personNaming";

// Debug-only cost knobs for the temporary timing harness (debugTmp.ts): each
// flag skips one class of per-row reads so their cost can be measured from
// outside (Date.now() is frozen inside a query). Production callers pass only adopted and listed.
export type InboxEnrichSkip = {
  children?: boolean;
  /** The adopted workers past a full children page: only a read that draws
   *  owned children on a card (the web's own inbox, its crawl) needs them. */
  adopted?: boolean;
  auq?: boolean;
  refs?: boolean;
  /** Whether a child may be shown to this viewer at all (the scan's listed):
   *  the team board's, whose rows' children carry a sharing level of their own. */
  listed?: (child: any) => Promise<boolean>;
};

// A db.get memoized on the PROMISE for one recompute: rows enrich concurrently,
// and two rows asking for the same plan, task, workflow run or user must share
// one read — every duplicate counts against the system-operation budget.
export function makeMemoGet(ctx: any): MemoGet {
  const cache = new Map<string, Promise<any>>();
  return withCtx((id: any) => {
    const key = id.toString();
    let hit = cache.get(key);
    if (!hit) {
      hit = Promise.resolve(ctx.db.get(id)).catch(() => null);
      cache.set(key, hit);
    }
    return hit;
  }, ctx);
}

/** Whether a viewer may be shown a row at all. On a team's list a teammate's
 *  session, a child included, passes the team's own listing rule. */
export function listingRule(
  teamFilter: Pick<TeamFeedFilter, "isVisible"> | null,
  viewerId: unknown,
  ownerRowFor: (conv: any) => Promise<any | null>,
): (conv: any) => Promise<boolean> {
  return async (c) => !teamFilter || String(c.user_id) === String(viewerId) || teamFilter.isVisible(c) || !!(await ownerRowFor(c));
}

// An inbox row spells every absent optional as null, the spelling the
// sync-log cargo planner writes for an unset column (web lib/syncLogCargo
// planSessions). A key one feeder omits and another nulls replaces the whole
// row on every push of the other, so both row builders end here.
export function spellAbsentAsNull<T extends Record<string, any>>(row: T): T {
  for (const k of Object.keys(row)) if (row[k] === undefined) (row as any)[k] = null;
  return row;
}
