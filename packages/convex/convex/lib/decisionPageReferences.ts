// A derived index of page references, never of readers. This leaf is safe to import from functions.ts.
import type { Doc, Id } from "../_generated/dataModel";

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
