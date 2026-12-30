import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import {
  resolveConnectUser, storeConnection, getOwnedConnection, finishConfirm,
  deleteConnection, claimRefresh, writeRefreshOutcome, pickConnectionForUser,
} from "./googleOAuth";

// Session-authenticated ctx, the capabilities.test.ts shape.
export function dbCtx(userId: string | null, t: Record<string, any[]>) {
  return {
    auth: { async getUserIdentity() { return userId ? { subject: `${userId}|session` } : null; } },
    db: makeFakeDb(t),
  } as any;
}

// Every internal function the actions/callback reach, keyed by its REAL
// convex path — dispatch resolves the ref's name, so a wrong path throws.
const registry: Record<string, any> = {
  "googleOAuth:resolveConnectUser": resolveConnectUser,
  "googleOAuth:storeConnection": storeConnection,
  "googleOAuth:getOwnedConnection": getOwnedConnection,
  "googleOAuth:finishConfirm": finishConfirm,
  "googleOAuth:deleteConnection": deleteConnection,
  "googleOAuth:claimRefresh": claimRefresh,
  "googleOAuth:writeRefreshOutcome": writeRefreshOutcome,
  "googleOAuth:pickConnectionForUser": pickConnectionForUser,
};

// Action/httpAction ctx: no db — run* dispatches to the real registered
// handlers over the fake db, like production's runQuery/runMutation would.
/** A gate a test can hold shut: the caller stalls at that function until
 *  `open()` — how "provider answered, DB write not yet issued" is staged. */
export function gate() {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  let arrived!: () => void;
  const reached = new Promise<void>((r) => { arrived = r; });
  return { held, open, reached, arrived };
}
export function actionCtx(userId: string | null, t: Record<string, any[]>, gates: Record<string, ReturnType<typeof gate>> = {}) {
  const inner = dbCtx(userId, t);
  const dispatch = async (ref: any, args: any) => {
    const name = getFunctionName(ref);
    const fn = registry[name];
    if (!fn) throw new Error(`no test handler registered for "${name}" — typo'd function path?`);
    const g = gates[name];
    if (g) { g.arrived(); await g.held; }
    return (fn as any)._handler(inner, args);
  };
  return { runQuery: dispatch, runMutation: dispatch, _inner: inner } as any;
}
