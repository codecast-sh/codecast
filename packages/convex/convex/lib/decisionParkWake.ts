// Two layers of the db every wrapped mutation sees (functions.ts), both following decision writes.
//
// Parked decisions: a decision parked on a task, plan or another decision (decision_inbox.parked_on, decisionSnooze)
// comes back to its person's queue when that thing finishes. Tasks, plans and decisions close through many mutations,
// so the wake watches the write itself here in the db wrapper, as adoptionRelease does: any patch or replace that
// moves a status from open to finished clears the parks waiting on that row, found by the by_parked_on index. The
// note stays, so the returned decision still says what it waited for (makeDecisionParkWakeDb).
//
// Searchable answers: decision_search holds one row per answered decision with its words (question, answer, options,
// context) in one field, so the Answered view's search (decisionTeamList.searchAnswered) finds a card by any of them
// through one search index. A search index reads one field and those words live in four, and the rows live apart from
// session_decisions so the decision rows every feed sends stay as they are. Kept in step by makeDecisionSearchDb: any
// insert, replace, delete, or patch of a field the row derives from re-derives it. Rows written before it are filled
// by decisionSearchBackfill. A search row is an index, never access: every hit is read back as its decision and
// answers to userMayRead.
//
// A leaf: reachable from functions.ts, so it imports nothing that defines functions.
import type { Doc, Id } from "../_generated/dataModel";
import { parkTargetFinished, type ParkOnKind } from "@codecast/shared/contracts/decisionPark";
import { clipText } from "./wellFormed";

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

/** The decision fields a decision_search row derives from. */
const DERIVED_FROM = ["question", "context_md", "options", "answer_text", "status", "team_id", "user_id", "resolved_at", "trial"];
/** A context past this many characters is searched by its start; the whole card still opens. */
const MAX_SEARCH_TEXT = 30_000;

type Words = Pick<Doc<"session_decisions">, "question" | "context_md" | "options" | "answer_text">;

/** Words only: markdown and punctuation become spaces, so `**pelican**` and `sd-7113` index (and are searched) as words. */
export const searchWords = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function decisionSearchText(row: Words): string {
  const parts = [row.question, row.answer_text ?? ""];
  for (const o of row.options ?? []) parts.push(o.label, o.description ?? "");
  parts.push(row.context_md ?? "");
  return clipText(searchWords(parts.filter(Boolean).join(" ")), MAX_SEARCH_TEXT);
}

/** The search row a decision should have: one for an answered card, none for any other. */
export function decisionSearchFields(d: Doc<"session_decisions">) {
  if (d.status !== "answered" || d.trial) return null;
  return {
    decision_id: d._id,
    user_id: d.user_id,
    ...(d.team_id ? { team_id: d.team_id } : {}),
    resolved_at: d.resolved_at ?? d.created_at,
    text: decisionSearchText(d),
  };
}

/** Re-derive one decision's search row from what it is now: write it, rewrite it, or drop it. A dry run only says which. */
export async function syncDecisionSearch(db: any, decisionId: Id<"session_decisions">, dryRun = false): Promise<"inserted" | "replaced" | "deleted" | "same"> {
  const d: Doc<"session_decisions"> | null = await db.get(decisionId);
  const row = await db.query("decision_search").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).first();
  const next = d ? decisionSearchFields(d) : null;
  if (!next) {
    if (!row) return "same";
    if (!dryRun) await db.delete(row._id);
    return "deleted";
  }
  if (!row) {
    if (!dryRun) await db.insert("decision_search", next);
    return "inserted";
  }
  const same = row.text === next.text && String(row.user_id) === String(next.user_id) && String(row.team_id ?? "") === String(next.team_id ?? "") && row.resolved_at === next.resolved_at;
  if (same) return "same";
  if (!dryRun) await db.replace(row._id, next);
  return "replaced";
}

/**
 * The db a mutation sees, with decision_search following decision writes.
 * Rows are written through the raw db: they are a derived index, not news.
 */
export function makeDecisionSearchDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const decisionId = (id: any) => rawDb.normalizeId("session_decisions", String(id)) as Id<"session_decisions"> | null;
  // The id and the value are the last two arguments, whichever overload the caller used.
  const idOf = (args: any[]) => args[args.length - 2];
  const valueOf = (args: any[]) => args[args.length - 1];
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "session_decisions") await syncDecisionSearch(rawDb, id);
      return id;
    },
    async patch(...args: any[]) {
      const res = await db.patch(...args);
      const fields = valueOf(args);
      const id = fields && DERIVED_FROM.some((f) => f in fields) ? decisionId(idOf(args)) : null;
      if (id) await syncDecisionSearch(rawDb, id);
      return res;
    },
    async replace(...args: any[]) {
      const res = await db.replace(...args);
      const id = decisionId(idOf(args));
      if (id) await syncDecisionSearch(rawDb, id);
      return res;
    },
    async delete(...args: any[]) {
      const res = await db.delete(...args);
      const id = decisionId(args[args.length - 1]);
      if (id) await syncDecisionSearch(rawDb, id);
      return res;
    },
  };
}
