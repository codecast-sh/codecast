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
