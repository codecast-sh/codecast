// A resumable read over an index, for the passes of a temporary session's delete: the last check for anything that
// points at it (lib/temporaryFullTrace) and the scrub of the rows that outlive it (lib/temporaryPurge). Convex lets a
// function run one paginated query, so a pass reads pages by hand and keeps its place in the temporary row
// (`trace_scan`, `scrub_scan`), which is what lets the next pass go on instead of starting over.
//
// A leaf: no imports.

/** Where a pass stopped: the step it was in and the key it had reached (null: the start). */
export type ScanPlace = { step: string; after: string | null };

export type Range = {
  table: string;
  index: string;
  /** Leading equality fields of the index, in order. */
  eqs: ReadonlyArray<readonly [string, unknown]>;
  /** The field the cursor moves along: the one right after `eqs` in the index (`_creationTime` where nothing else is). */
  key: string;
  /** Where the first page starts (inclusive); absent: the beginning. */
  from?: number;
};

export const PAGE = 100;

// The cursor is "op:skip:value": read from `value` (gt: after it, gte: from it) and drop the first `skip` rows. A
// key that rows share (a timestamp, a path) needs the skip: a page that ends inside a run of equal keys comes back
// to the start of that run and steps past what it has seen, so no row is read twice or missed, and a run longer
// than a page still moves on.
const parse = (after: string) => {
  const [op, skip, ...rest] = after.split(":");
  return { op, skip: Number(skip), value: JSON.parse(rest.join(":")) as unknown };
};

/** One page of `range` after `after`, and where the next one starts (null: this was the last). A page reads at most `take`. */
export async function readPage(ctx: { db: any }, range: Range, after: string | null, take: number): Promise<{ rows: any[]; next: string | null }> {
  const at = after ? parse(after) : range.from !== undefined ? { op: "gte", skip: 0, value: range.from as unknown } : null;
  const skip = at?.skip ?? 0;
  const raw: any[] = await ctx.db
    .query(range.table)
    .withIndex(range.index, (q: any) => {
      let r = q;
      for (const [field, value] of range.eqs) r = r.eq(field, value);
      return at && at.value !== null ? r[at.op](range.key, at.value) : r;
    })
    .take(skip + take);
  const rows = raw.slice(skip);
  if (raw.length < skip + take || rows.length === 0) return { rows, next: null };
  const unique = range.key === "_creationTime";
  const last = rows[rows.length - 1][range.key] ?? null;
  if (unique) return { rows, next: `gt:0:${JSON.stringify(last)}` };
  let tail = 0;
  while (tail < rows.length && (rows[rows.length - 1 - tail][range.key] ?? null) === last) tail++;
  const same = at !== null && JSON.stringify(at.value) === JSON.stringify(last) && tail === rows.length;
  return { rows, next: `gte:${(same ? skip : 0) + tail}:${JSON.stringify(last)}` };
}

/** The cursor to go on from when `removed` rows of the page's last run of equal keys were deleted after the page was read.
 *  The cursor steps past the rows of that run it has seen, and the deleted ones are no longer there to step past. */
export function afterRemoving(next: string | null, removed: number): string | null {
  if (next === null || removed === 0) return next;
  const { op, skip, value } = parse(next);
  return op === "gte" ? `gte:${Math.max(0, skip - removed)}:${JSON.stringify(value)}` : next;
}
