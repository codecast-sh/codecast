import type { Doc, Id } from "../_generated/dataModel";
// Decision write-side indexes and wakeups share this leaf.
// A decision parked on a task, plan or another decision (decision_inbox.parked_on, decisionSnooze) comes back to its
// person's queue when that thing finishes. Tasks, plans and decisions close through many mutations, so the wake
// watches the write itself here in the db wrapper (functions.ts), as adoptionRelease does: any patch or replace that
// moves a status from open to finished clears the parks waiting on that row, found by the by_parked_on index. The
// note stays, so the returned decision still says what it waited for.
//
// A leaf: reachable from functions.ts, so it imports nothing that defines functions.
import { parkTargetFinished, type ParkOnKind } from "@codecast/shared/contracts/decisionPark";

const WATCHED: ReadonlyArray<[table: string, kind: ParkOnKind]> = [["tasks", "task"], ["plans", "plan"], ["session_decisions", "decision"]];

function kindOf(rawDb: any, id: any): ParkOnKind | null {
  for (const [table, kind] of WATCHED) if (rawDb.normalizeId(table, String(id))) return kind;
  return null;
}

/** Bring back every decision parked on the row `id`. */
export async function wakeParkedOn(db: any, id: string): Promise<number> {
  const rows = await db.query("decision_inbox").withIndex("by_parked_on", (q: any) => q.eq("parked_on.id", id)).collect();
  for (const r of rows) await db.patch(r._id, { parked_on: undefined, snoozed_until: undefined });
  return rows.length;
}

export function makeDecisionParkWakeDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const watch = async (id: any, next: string | undefined, write: () => Promise<any>) => {
    const kind = next === undefined ? null : kindOf(rawDb, id);
    const before = kind ? await rawDb.get(id) : null;
    const res = await write();
    if (kind && before && !parkTargetFinished(kind, before.status) && parkTargetFinished(kind, next)) await wakeParkedOn(db, String(id));
    return res;
  };
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    insert: (...args: any[]) => db.insert(...args),
    delete: (...args: any[]) => db.delete(...args),
    patch: (id: any, fields: any) => watch(id, fields && typeof fields.status === "string" ? fields.status : undefined, () => db.patch(id, fields)),
    replace: (id: any, doc: any) => watch(id, doc && typeof doc.status === "string" ? doc.status : undefined, () => db.replace(id, doc)),
  };
}

// A derived index of page references, never of readers. This leaf is safe to import from functions.ts.

export function decisionPageSlugs(row: Pick<Doc<"session_decisions">, "report_slug" | "options">): string[] {
  return [row.report_slug, ...(row.options ?? []).map((o) => o.page_slug)].filter((s): s is string => !!s);
}

export const PAGE_REFERENCE_INDEX = "decision-pages-v1";
export const PAGE_REFERENCE_BATCH = 25;
export const PAGE_REFERENCE_DELAY = 30_000;
export const PAGE_REFERENCE_LIMIT = 40;

/** Idempotently derive one decision's references from its current row, including edits and deletion. */
export async function syncDecisionPageReferences(db: any, decisionId: Id<"session_decisions">): Promise<number> {
  const card = await db.get(decisionId);
  const wanted = new Set<Id<"artifacts">>();
  for (const slug of card ? new Set(decisionPageSlugs(card)) : []) {
    const page = await db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    if (page) wanted.add(page._id);
  }
  const old = await db.query("decision_page_references").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).collect();
  const have = new Set<Id<"artifacts">>();
  for (const ref of old) {
    if (!wanted.has(ref.page_id) || have.has(ref.page_id)) await db.delete(ref._id);
    else have.add(ref.page_id);
  }
  for (const page_id of wanted) if (!have.has(page_id)) await db.insert("decision_page_references", { page_id, decision_id: decisionId });
  return wanted.size;
}

/** All production decision writes cross this boundary; raw reference writes do not recurse. */
export function makeDecisionPageReferencesDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const decision = (id: any) => rawDb.normalizeId("session_decisions", String(id));
  return {
    ...db,
    get: (...args: any[]) => db.get(...args), query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args), system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "session_decisions") await syncDecisionPageReferences(rawDb, id);
      return id;
    },
    async patch(id: any, fields: any) {
      const result = await db.patch(id, fields);
      if (("report_slug" in fields || "options" in fields) && decision(id)) await syncDecisionPageReferences(rawDb, id);
      return result;
    },
    async replace(id: any, doc: any) {
      const result = await db.replace(id, doc);
      if (decision(id)) await syncDecisionPageReferences(rawDb, id);
      return result;
    },
    async delete(id: any) {
      const result = await db.delete(id);
      if (decision(id)) await syncDecisionPageReferences(rawDb, id);
      return result;
    },
  };
}
