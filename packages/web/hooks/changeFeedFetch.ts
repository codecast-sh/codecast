import { api as _api } from "@codecast/convex/convex/_generated/api";

// The sync log's read by id: the current state of a set of rows, per
// collection, in chunks the server serves whole.

const api = _api as any;

export type FeedCollection =
  | "sessions"
  | "tasks"
  | "docs"
  | "plans"
  | "projects";

// Every server-side *byIds query hard-caps its input at 300 ids (they
// `ids.slice(0, 300)`). Fetch in ≤300-id chunks so ids past the cap are never
// silently un-fetched — an un-returned id is treated as "gone or no longer
// visible" and would be pruned.
export const BYIDS_CHUNK = 300;

// tasks.webGetByIds sends each task with its whole comment thread and every
// commenting session's identity and access check (tasks.ts enrichTasks). 300
// comment-heavy tasks pass Convex's 4,096 reads per call, the call throws, and
// the sync log's catch-up retries the same page forever, so that scope stops
// applying changes (2026-12-19 from 23:00 UTC, ~50 refused calls an hour).
export const TASK_THREADS_PER_CALL = 50;

function byIdsChunkFor(coll: FeedCollection): number {
  return coll === "tasks" ? TASK_THREADS_PER_CALL : BYIDS_CHUNK;
}

export function chunkIds(ids: string[], size: number = BYIDS_CHUNK): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

async function batchGetChunk(convex: any, coll: FeedCollection, ids: string[]): Promise<any[]> {
  switch (coll) {
    case "sessions":
      return (await convex.query(api.conversations.getInboxSessionsByIds, { ids }))?.sessions ?? [];
    case "tasks":
      return (await convex.query(api.tasks.webGetByIds, { ids }))?.items ?? [];
    case "docs":
      return (await convex.query(api.docs.webGetByIds, { ids }))?.docs ?? [];
    case "plans":
      return (await convex.query(api.plans.webGetByIds, { ids })) ?? [];
    case "projects":
      return (await convex.query(api.projects.webGetByIds, { ids })) ?? [];
  }
}

// Per-collection batch fetch of CURRENT state for a set of ids. Each returns rows
// in the exact shape its live channel syncs, so syncTable merges them cleanly.
export async function batchGet(convex: any, coll: FeedCollection, ids: string[]): Promise<any[]> {
  if (!ids.length) return [];
  const rows: any[] = [];
  for (const chunk of chunkIds(ids, byIdsChunkFor(coll))) {
    rows.push(...(await batchGetChunk(convex, coll, chunk)));
  }
  return rows;
}
