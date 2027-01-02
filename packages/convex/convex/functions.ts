// Change-feed write interceptor.
//
// Drop-in replacements for `mutation` / `internalMutation` from
// `./_generated/server`. They behave identically EXCEPT that every insert /
// patch / replace / delete to a tracked table (conversations/tasks/docs/plans)
// also upserts that entity's row in `change_log` — see changeLog.ts. Completeness
// comes from this ONE interception point: any mutation that imports its builder
// from here emits automatically, no matter how it writes (direct ctx.db,
// createDataContext — all bottom out at the wrapped ctx.db). The guard test
// (functions.guard.test.ts) fails CI if a file
// that writes a tracked table imports the raw builders instead, so the discipline
// requirement is machine-checked rather than remembered.
//
// No external dependency: we wrap the handler ourselves and swap ctx.db for a
// proxy. The interceptor's own change_log writes go through the RAW db, so they
// never re-enter the proxy (no recursion; change_log is untracked anyway).
import {
  mutation as rawMutation,
  internalMutation as rawInternalMutation,
} from "./_generated/server";
import { makeChangeTrackedDb } from "./changeLog";
import { makePrincipalViewTrackedDb } from "./principalViewRevisions";
import { makeSyncAckCollector, type SyncAckPosition } from "./syncLog";
import { attachSyncOutbox } from "./syncOutboxWriter";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import { makeSessionStartsDb } from "./lib/sessionStarts";
import { makeParkedWakeDb } from "./lib/parkedWake";
import { makeQueueWaitDb } from "./lib/queueWait";
import { makeLineMarksDb } from "./lib/lineMarks";
import { makeWellFormedDb } from "./lib/wellFormed";
import { makeRemoteAddressDb } from "./lib/remoteAddressDb";
import { makeAdoptionReleaseDb } from "./lib/adoptionRelease";
import { makeDecisionParkWakeDb, makeDecisionPageReferencesDb, makeDecisionSearchDb } from "./lib/decisionParkWake";
import { withLiveSignIn } from "./lib/auth";

const SYNC_ACK = Symbol.for("codecast.syncAckCollector");

function withChangeLog(ctx: any): any {
  // Compose both infrastructural write boundaries. The principal-view wrapper
  // is outermost so it observes the final domain transition; its local head
  // writes flow through the change-feed wrapper but are intentionally untracked.
  const collector = makeSyncAckCollector();
  attachSyncOutbox(ctx, collector);
  // The lifecycle trail (lifecycleEvents.ts) is outermost: it sees each write
  // as the mutation asked for it, and records through the raw db.
  // A line number saved along a conversation goes when a message before it comes or goes (lib/lineMarks.ts).
  const tracked = makeLineMarksDb(makePrincipalViewTrackedDb(makeChangeTrackedDb(ctx.db, collector)), ctx.db);
  // session_starts follows conversation writes beneath it (lib/sessionStarts.ts),
  // and parked_wake_kind follows run, task and binding writes (lib/parkedWake.ts).
  // How long a session's queue has waited follows its messages (lib/queueWait.ts).
  // A lead brought back releases the children its close adopted (lib/adoptionRelease.ts), and a task, plan or
  // decision finishing brings back the decisions parked on it (lib/decisionParkWake.ts). A decision's words keep its
  // search row in step (lib/decisionParkWake.ts too).
  // The reference index reads the written decision, after normalization. The inner layers see well-formed strings (lib/wellFormed.ts)
  // and remote addresses without userinfo (lib/remoteAddressDb.ts).
  const wrapped: any = { ...withLiveSignIn(ctx), db: makeDecisionPageReferencesDb(makeRemoteAddressDb(makeWellFormedDb(makeDecisionSearchDb(makeDecisionParkWakeDb(makeAdoptionReleaseDb(makeLifecycleEventDb(makeQueueWaitDb(makeParkedWakeDb(makeSessionStartsDb(tracked, ctx.db, ctx.scheduler), ctx.db), ctx.db), ctx.db), ctx.db), ctx.db), ctx.db))), ctx.db) };
  wrapped[SYNC_ACK] = collector;
  return wrapped;
}

// The sync-log positions appended so far in this mutation's transaction. Empty
// for a ctx that did not come through the wrapped builders (e.g. raw tests).
export function syncAckPositions(ctx: any): SyncAckPosition[] {
  return ctx?.[SYNC_ACK]?.positions ?? [];
}

export function syncAckReceipts(ctx: any) {
  return ctx?.[SYNC_ACK]?.receipts ?? [];
}

function wrapDefinition(def: any): any {
  if (typeof def === "function") {
    return (ctx: any, args: any) => {
      return def(withChangeLog(ctx), args);
    };
  }
  return {
    ...def,
    handler: (ctx: any, args: any) => {
      return def.handler(withChangeLog(ctx), args);
    },
  };
}

// Same call signatures as the generated builders (cast preserves the rich
// validator/typing surface; the runtime wrapper only swaps ctx.db).
export const mutation = ((def: any) => rawMutation(wrapDefinition(def))) as typeof rawMutation;
export const internalMutation = ((def: any) =>
  rawInternalMutation(wrapDefinition(def))) as typeof rawInternalMutation;

// Re-export the rest of the builder surface so a writer file imports its whole
// toolkit from "./functions" with a single path swap — and so anything that
// later imports from here gets the change-tracking mutation by default. Only
// mutation/internalMutation above are wrapped; the rest are plain pass-throughs
// (queries and actions have no ctx.db to intercept).
export { query, internalQuery, action, internalAction } from "./_generated/server";
export type { QueryCtx, MutationCtx, ActionCtx } from "./_generated/server";
