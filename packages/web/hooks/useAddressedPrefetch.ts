import { useConvex, type ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { addressedRefsOf, addressedRefsSig, type AddressedRef } from "../lib/addressedRefs";
import { entityTypeInStore, findEntityInStore } from "../lib/liveEntities";
import { entityRead, entityQueryArgs } from "../lib/entityReads";
import { answerKey, answerScope, heldAnswer, keepAnswer } from "../lib/queryAnswers";
import { transcriptRefs, transcriptRefsSig } from "../lib/transcriptRefs";
import { ingestProposal } from "./useSyncOrgProposals";
import { ingestTaskDetail } from "./useSyncTasks";
import { ingestPlanDetail } from "./useSyncPlans";
import { ingestDocDetail } from "./useSyncDocs";
import { principalOf } from "./useBootstrapCollection";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

// The tasks, plans and docs named in chat lines and notifications addressed to
// the viewer (lib/addressedRefs), fetched into the store before anyone clicks
// them: a task with its thread, a plan's row, a doc with its body. Sessions
// are the warm loop's (hooks/inboxWarm), which keeps their transcripts.
//
// Then the objects the transcripts most likely to be opened next name
// (lib/transcriptRefs), so a conversation opened for the first time draws its
// pills and cards whole. An object with no collection of its own is kept as
// the answer its reference reads (lib/entityReads, lib/queryAnswers).
//
// One-shot queries, never subscriptions, each object asked for once per
// window; the page a click opens mounts its own live feeder. The addressed
// ones are fetched on the web sync host only, whose rows replicate; each
// window that draws transcripts fetches for its own, since the messages and
// the answers are per window.

const CONCURRENCY = 2;
type Ref = Pick<AddressedRef, "type" | "id">;
type Fetch = { key: string; run: (convex: ConvexReactClient) => Promise<() => void> };

// The work of one signed-in account. An account change opens a new lane, and
// an answer that comes back to an old one is dropped instead of landing in the
// next account's store.
type Lane = { principal: string; epoch: number; asked: Set<string>; queue: Array<Ref & { drawn?: boolean }>; active: number };
let lane: Lane | null = null;

const isLive = (l: Lane): boolean => {
  const s = useInboxStore.getState();
  return l === lane && s.syncLogFloorEpoch === l.epoch && principalOf(s) === l.principal;
};

/** What a reference drawn in a transcript needs that this window lacks: its row, never its page's detail. */
function fetchDrawn(ref: Ref): Fetch | null {
  const st = useInboxStore.getState();
  const type = ref.type ?? entityTypeInStore(st, ref.id);
  if (type === "proposal") {
    const held = findEntityInStore(st, type, ref.id) as { _id: string } | undefined;
    if (held && Object.values(st.orgProposalChanges).some((c) => c.proposal_id === held._id)) return null;
    const proposal = ref.id.split("#")[0];
    return { key: `proposal:${proposal}`, run: (c) => c.query(api.orgProposals.get, { proposal }).then((p) => () => ingestProposal(p)) };
  }
  if (!type || findEntityInStore(st, type, ref.id)) return null;
  const read = entityRead(type, ref.id);
  if (!read) return null;
  const key = answerKey(answerScope(st), read.query, read.args);
  if (heldAnswer(key) !== undefined) return null;
  return { key, run: (c) => c.query(read.query, read.args as any).then((value) => () => { if (value != null) keepAnswer(key, value); }) };
}

function fetchFor(ref: Ref): Fetch | null {
  const st = useInboxStore.getState() as any;
  const type = ref.type ?? entityTypeInStore(st, ref.id);
  const held = type ? findEntityInStore(st, type, ref.id) : undefined;
  const id = held?._id ? String(held._id) : ref.id;
  if (type === "task") {
    if (held && st.taskComments?.[id]) return null;
    return { key: `task:${id}`, run: (c) => c.query(api.taskMining.webGetTaskDetail, { id }).then((d) => () => { if (d) ingestTaskDetail(d); }) };
  }
  if (type === "plan") {
    if (held) return null;
    return { key: `plan:${id}`, run: (c) => c.query(api.plans.webGet, entityQueryArgs("plan", id) as any).then((d) => () => { if (d) ingestPlanDetail(d); }) };
  }
  if (type === "doc") {
    if (st.docDetails?.[id]?.content !== undefined) return null;
    return { key: `doc:${id}`, run: (c) => c.query(api.taskMining.webGetDocDetail, { id }).then((d) => () => ingestDocDetail(id, d, c)) };
  }
  return null;
}

function pump(convex: ConvexReactClient, l: Lane) {
  while (isLive(l) && l.active < CONCURRENCY && l.queue.length > 0) {
    const ref = l.queue.shift()!;
    const job = ref.drawn ? fetchDrawn(ref) : fetchFor(ref);
    if (!job || l.asked.has(job.key)) continue;
    l.asked.add(job.key);
    l.active++;
    job.run(convex)
      .then((land) => { if (isLive(l)) land(); })
      .catch(() => { l.asked.delete(job.key); })
      .finally(() => { l.active--; pump(convex, l); });
  }
}

export function useAddressedPrefetch(): void {
  const convex = useConvex();
  const sig = useInboxStore((s) => addressedRefsSig(addressedRefsOf(s as any)));
  const drawnSig = useInboxStore(transcriptRefsSig);
  const authed = useServerAuthenticated();
  const principal = useInboxStore(principalOf);
  const epoch = useInboxStore((s) => s.syncLogFloorEpoch);
  // eslint-disable-next-line no-restricted-syntax -- one-shot fetches per set of addressed references
  useWatchEffect(() => {
    if (!authed || !principal) return;
    if (lane?.principal !== principal || lane.epoch !== epoch) lane = { principal, epoch, asked: new Set(), queue: [], active: 0 };
    const st = useInboxStore.getState();
    const addressed = st.syncRole === "follower" ? [] : addressedRefsOf(st as any);
    lane.queue = [...addressed, ...transcriptRefs(st).map((r) => ({ ...r, drawn: true }))];
    pump(convex, lane);
  }, [convex, sig, drawnSig, authed, principal, epoch]);
}

export function AddressedPrefetchFeeder(): null {
  useAddressedPrefetch();
  return null;
}
