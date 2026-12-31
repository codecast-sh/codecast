// A plan review the whole way: the real store (inboxStore), the dispatch binding the app builds (lib/hostedKick
// makeAppDispatch), the real convex/dispatch.ts and the plan functions on convex-test (the world of
// convex/planReview.testkit). A press, a note or a delete goes through the store action and leaves the window as the
// dispatch call the app sends, patches and all; the server's rows come back through the feeder's own applier
// (hooks/useSyncPlanReview applyPlanReviewState). A test that calls a convex function directly, or fakes the server's
// reply, cannot see a patch the server refuses (that is how Approve shipped refused).
//
// One window per file: the store is a singleton, and bun --isolate gives every file its own. `open()` opens a window as a
// person of the world; `offline` holds its calls the way a lost connection does, and `online()` lets them land.
import { api } from "@codecast/convex/convex/_generated/api";
import { NOW, text, world } from "@codecast/convex/convex/planReview.testkit";
import { applyPlanReviewState } from "../../../hooks/useSyncPlanReview";
import { applyDispatchFailure, newDispatchAckState, type DispatchCallArgs } from "../../../lib/dispatchBinding";
import { makeAppDispatch } from "../../../lib/hostedKick";
import { pressPlanCard } from "../../../lib/planReviewPress";
import type { PendingComment } from "../../../lib/quoteFormat";
import { useInboxStore } from "../../inboxStore";

type World = Awaited<ReturnType<typeof world>>;
export type Person = "ada" | "bea" | "cy";
export type Verdict = "approve" | "changes";

export const owner = {};

// The engine retries a send that did not reach the server after 1 s, 2 s and 4 s (platform engine RETRY_DELAYS) before it hands the
// press to the outbox, and a press made offline waits for that: 7 s of real clock in each of 14 tests. Those three waits run
// at a hundredth of their length: the same three tries, in the same order, with the same outcome. Any other timer is untouched.
const RETRY_WAITS = new Set([1000, 2000, 4000]);
const realSetTimeout = globalThis.setTimeout;
export function shortenRetryWaits(): void {
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => realSetTimeout(fn, RETRY_WAITS.has(ms as number) ? (ms as number) / 100 : ms, ...rest)) as typeof setTimeout;
}
export function restoreRetryWaits(): void {
  globalThis.setTimeout = realSetTimeout;
}
export const st = () => useInboxStore.getState() as any;
export const tick = () => new Promise((r) => setTimeout(r, 0));
// The sends in flight: settled once none is and a few turns of the loop have passed with none.
let inflight = 0;
export const settle = async () => { for (let quiet = 0; quiet < 6;) { await new Promise((r) => setTimeout(r, 2)); quiet = inflight === 0 ? quiet + 1 : 0; } };

// convex-test mints ids like "0000000000000010007conversations", which the store takes for stubs it cannot send
// (defaultIsServerId: 32 chars of [a-z0-9]). The window sees each as a 32-char alias, and the wire maps them back.
const TEST_ID = /0{3,}\d+[a-z_]+/g;
const ALIAS = /[a-z0-9]{31}z/g;
const aliasOf = new Map<string, string>();
const realOf = new Map<string, string>();
const alias = (id: string): string => {
  let a = aliasOf.get(id);
  if (!a) {
    a = (BigInt(Bun.hash(id)).toString(36) + BigInt(Bun.hash(id + "x")).toString(36) + "k".repeat(32)).slice(0, 31) + "z";
    aliasOf.set(id, a);
    realOf.set(a, id);
  }
  return a;
};
const mapIds = (v: any, f: (s: string) => string): any => {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapIds(x, f));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), mapIds(x, f)]));
  return v;
};
// An id inside a message (a decision answer's tag) crosses too.
const toWindow = (v: any) => mapIds(v, (s) => s.replace(TEST_ID, (m) => alias(m)));
const toServer = (v: any) => mapIds(v, (s) => s.replace(ALIAS, (m) => realOf.get(m) ?? m));

export async function planWire() {
  shortenRetryWaits();
  const w: World = await world();
  const asked = await w.ask(text("one"));
  const planRow = (await w.rows("plans"))[0];
  const planId = alias(String(planRow._id));
  const docId = alias(String(planRow.doc_id));
  const key = `doc:${docId}`;
  const who = { ada: w.asAda, bea: w.asBea, cy: w.asCy } as const;
  const idOf = { ada: alias(String(w.ids.ada)), bea: alias(String(w.ids.bea)), cy: alias(String(w.ids.cy)) } as const;

  let me: Person = "ada";
  let offline = false;
  let away: string | null = null;
  const calls: { action: string; patches: any; result: unknown; outcome: "landed" | "refused" | "lost" }[] = [];
  const outbox = new Map<string, any>();

  /** Every dispatch the window sends reaches the server by the binding the app builds. */
  const send = (args: DispatchCallArgs): Promise<any> => new Promise((resolve, reject) => {
    inflight++;
    const go = () => (away && args.action === "answerPlanReview" ? Promise.reject(new Error(away)) : who[me].mutation(api.dispatch.dispatch, toServer(args) as any)).then(
      (r) => { inflight--; const out = toWindow(r); calls.push({ action: args.action, patches: args.patches, result: out, outcome: "landed" }); resolve(out); },
      (e) => { inflight--; calls.push({ action: args.action, patches: args.patches, result: String(e?.message ?? e), outcome: "refused" }); reject(new Error(`[window] Server Error\nUncaught Error: ${String(e?.message ?? e)}`)); },
    );
    if (!offline) return void go();
    inflight--;
    calls.push({ action: args.action, patches: args.patches, result: undefined, outcome: "lost" });
    reject(new Error("Failed to fetch"));
  });

  /** The window of a person: their store, a dispatch to the server as them, the card and the notes they see. */
  async function open(person: Person): Promise<void> {
    me = person;
    useInboxStore.setState({
      currentUser: { _id: idOf[person], name: person }, pending: {}, reviewComments: {}, sessionDecisions: {}, plans: { [planId]: { _id: planId, doc_id: docId } },
    } as any);
    st()._setDispatchError(applyDispatchFailure);
    // The outbox the app keeps in IndexedDB, in memory: a send that did not reach the server waits here for `online()`.
    st()._setOutbox(
      (e: any) => void outbox.set(e.id, structuredClone(e)),
      (id: string) => void outbox.delete(id),
      async () => [...outbox.values()].sort((a, b) => a.ts - b.ts).map((e) => structuredClone(e)),
    );
    st()._setDispatch(makeAppDispatch(send, async () => {}, newDispatchAckState()), { owner });
    await pull();
  }

  /** The server's state of the plan as this person reads it, applied as the page's feeder applies it. */
  async function pull(): Promise<void> {
    const state = await who[me].query(api.reviewNotes.planReviewState, { plan_id: toServer(planId) as any });
    applyPlanReviewState(planId, docId, toWindow(state));
    await settle();
  }

  /** The viewer's queue feed (sessionDecisions.listForUser), which marks a card whose session a person closed `asker_ended`. */
  async function pullQueue(): Promise<void> {
    const rows = await who[me].query(api.sessionDecisions.listForUser, {});
    st().syncTable("sessionDecisions", toWindow(rows.filter((r: any) => r.plan_review)), { isDelta: true });
    await settle();
  }

  const card = () => (Object.values(st().sessionDecisions) as any[]).filter((d) => d.plan_review?.plan_id === planId).sort((a, b) => b.plan_review.round - a.plan_review.round)[0];
  const serverCard = async () => { const rows = (await w.rows("session_decisions")).filter((d) => d.plan_review); return rows.sort((a, b) => b.plan_review.round - a.plan_review.round)[0]; };

  /** A note as the rail writes it: added with its quote, then its words committed. */
  const write = async (id: string, body: string, over: Partial<PendingComment> = {}) => {
    st().addReviewComment(key, { id, messageId: key, blockIndex: 1, quote: "Do one.", body: "", createdAt: NOW, ...over });
    st().commitReviewComment(key, id, body);
    await settle();
  };
  const batch = () => ((st().reviewComments[key] ?? []) as PendingComment[]).map((c) => ({ id: c.id, body: c.body, round: c.round }));

  /** The press, as the bar makes it. `hash` names the text the screen drew (the card's own unless a test says otherwise). */
  const press = async (verdict: Verdict, o: { hash?: string; card?: any } = {}) => {
    const c = o.card ?? card();
    const result = await pressPlanCard({ decisionId: String(c._id), verdict, hash: o.hash ?? c.plan_review.hash, key, round: c.plan_review.round });
    await settle();
    return result;
  };

  /** The one thing the server holds about the answer: the card, the rounds, the notes and the messages the agent gets. */
  const server = async () => ({
    card: await serverCard(),
    rounds: await w.rounds(),
    notes: (await w.rows("plan_notes")).map((n) => ({ client_id: n.client_id, body: n.body, round: n.round, sent: n.sent_at !== undefined })),
    sent: await w.sent(),
  });

  return {
    w, planId, docId, key, asked, open, pull, pullQueue, card, serverCard, write, batch, press, server, calls,
    refused: () => calls.filter((c) => c.outcome === "refused"),
    offline: () => { offline = true; },
    /** The server throws at a press from now on, for good, with these words. */
    turnAway: (words: string) => { away = words; },
    /** The connection is back: what the window kept goes out again, as the outbox does. */
    online: async () => { offline = false; await st()._drainOutbox(); await settle(); },
    as: who, ada: idOf.ada,
    /** Another person answers from their own window, through the same store and dispatch. */
    answerAs: async (person: Person, verdict: Verdict) => {
      const back = me;
      await open(person);
      const c = card();
      const r = await pressPlanCard({ decisionId: String(c._id), verdict, hash: c.plan_review.hash, key, round: c.plan_review.round });
      await settle();
      await open(back);
      return r;
    },
  };
}
