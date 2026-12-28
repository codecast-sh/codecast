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
const asked = new Set<string>();
type Ref = Pick<AddressedRef, "type" | "id">;
let queue: Array<Ref & { drawn?: boolean }> = [];
let active = 0;

type Fetch = { key: string; run: (convex: ConvexReactClient) => Promise<void> };

/** What a reference drawn in a transcript needs that this window lacks: its row, never its page's detail. */
function fetchDrawn(ref: Ref): Fetch | null {
  const st = useInboxStore.getState();
  const type = ref.type ?? entityTypeInStore(st, ref.id);
  if (type === "proposal") {
    const held = findEntityInStore(st, type, ref.id) as { _id: string } | undefined;
    if (held && Object.values(st.orgProposalChanges).some((c) => c.proposal_id === held._id)) return null;
    const proposal = ref.id.split("#")[0];
    return { key: `proposal:${proposal}`, run: (c) => c.query(api.orgProposals.get, { proposal }).then(ingestProposal) };
  }
  if (!type || findEntityInStore(st, type, ref.id)) return null;
  const read = entityRead(type, ref.id);
  if (!read) return null;
  const key = answerKey(answerScope(st), read.query, read.args);
  if (heldAnswer(key) !== undefined) return null;
  return { key, run: (c) => c.query(read.query, read.args as any).then((value) => { if (value != null) keepAnswer(key, value); }) };
}

function fetchFor(ref: Ref): Fetch | null {
  const st = useInboxStore.getState() as any;
  const type = ref.type ?? entityTypeInStore(st, ref.id);
  const held = type ? findEntityInStore(st, type, ref.id) : undefined;
  const id = held?._id ? String(held._id) : ref.id;
  if (type === "task") {
    if (held && st.taskComments?.[id]) return null;
    return { key: `task:${id}`, run: (c) => c.query(api.taskMining.webGetTaskDetail, { id }).then((d) => { if (d) ingestTaskDetail(d); }) };
  }
  if (type === "plan") {
    if (held) return null;
    return { key: `plan:${id}`, run: (c) => c.query(api.plans.webGet, entityQueryArgs("plan", id) as any).then((d) => { if (d) ingestPlanDetail(d); }) };
  }
  if (type === "doc") {
    if (st.docDetails?.[id]?.content !== undefined) return null;
    return { key: `doc:${id}`, run: (c) => c.query(api.taskMining.webGetDocDetail, { id }).then((d) => ingestDocDetail(id, d)) };
  }
  return null;
}

function pump(convex: ConvexReactClient) {
  while (active < CONCURRENCY && queue.length > 0) {
    const ref = queue.shift()!;
    const job = ref.drawn ? fetchDrawn(ref) : fetchFor(ref);
    if (!job || asked.has(job.key)) continue;
    asked.add(job.key);
    active++;
    job.run(convex)
      .catch(() => { asked.delete(job.key); })
      .finally(() => { active--; pump(convex); });
  }
}

export function useAddressedPrefetch(): void {
  const convex = useConvex();
  const sig = useInboxStore((s) => addressedRefsSig(addressedRefsOf(s as any)));
  const drawnSig = useInboxStore(transcriptRefsSig);
  // eslint-disable-next-line no-restricted-syntax -- one-shot fetches per set of addressed references
  useWatchEffect(() => {
    const st = useInboxStore.getState();
    const addressed = st.syncRole === "follower" ? [] : addressedRefsOf(st as any);
    queue = [...addressed, ...transcriptRefs(st).map((r) => ({ ...r, drawn: true }))];
    pump(convex);
  }, [convex, sig, drawnSig]);
}

export function AddressedPrefetchFeeder(): null {
  useAddressedPrefetch();
  return null;
}
