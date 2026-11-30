import { useConvex, type ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { addressedRefsOf, addressedRefsSig, type AddressedRef } from "../lib/addressedRefs";
import { entityTypeInStore, findEntityInStore } from "../lib/liveEntities";
import { entityQueryArgs } from "../lib/entityDisplay";
import { ingestTaskDetail } from "./useSyncTasks";
import { ingestPlanDetail } from "./useSyncPlans";
import { ingestDocDetail } from "./useSyncDocs";
import { useWatchEffect } from "./useWatchEffect";

// The tasks, plans and docs named in chat lines and notifications addressed to
// the viewer (lib/addressedRefs), fetched into the store before anyone clicks
// them: a task with its thread, a plan's row, a doc with its body. Sessions
// are the warm loop's (hooks/inboxWarm), which keeps their transcripts.
//
// One-shot queries, never subscriptions, each object asked for once per
// window; the page a click opens mounts its own live feeder. Mounted on the
// web sync host only: the rows replicate to the other windows.

const CONCURRENCY = 2;
const asked = new Set<string>();
let queue: AddressedRef[] = [];
let active = 0;

type Fetch = { key: string; run: (convex: ConvexReactClient) => Promise<void> };

function fetchFor(ref: AddressedRef): Fetch | null {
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
    const job = fetchFor(queue.shift()!);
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
  // eslint-disable-next-line no-restricted-syntax -- one-shot fetches per set of addressed references
  useWatchEffect(() => {
    if (useInboxStore.getState().syncRole === "follower") return;
    queue = addressedRefsOf(useInboxStore.getState() as any);
    pump(convex);
  }, [convex, sig]);
}

export function AddressedPrefetchFeeder(): null {
  useAddressedPrefetch();
  return null;
}
