// A resumable read over an index, for the passes of a temporary session's delete: the last check for anything that
// points at it (lib/temporaryFullTrace) and the scrub of the rows that outlive it (lib/temporaryScrub). Convex lets a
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
  /** Where the range ends (inclusive); absent: the end. Only on a range that moves along `_creationTime`. */
  to?: number;
};

export const PAGE = 100;

// The cursor says where the next page starts. "gt:value" and "gte:value" start after or at a key (the first page of a range
// with a `from` starts at "gte"). "run:created:value" goes on inside a run of rows that share a key, after the last row
// read: the index orders a run by _creationTime, so the page is one range read (`eq` on the key, `gt` on _creationTime) and
// reads only rows it returns, however long the run. A page that ends inside a run hands over a "run" cursor, a run that is
// used up hands over "gt:value", and a delete from a run moves nothing, since the cursor names a row and not a count.
const parse = (after: string) => {
  const [op, ...rest] = after.split(":");
  if (op === "run") {
    const [created, ...value] = rest;
    return { op, created: Number(created), value: JSON.parse(value.join(":")) as unknown };
  }
  return { op, created: 0, value: JSON.parse(rest.join(":")) as unknown };
};
const at = (value: unknown) => (value === null ? undefined : value);

/** One page of `range` after `after`, and where the next one starts (null: this was the last). A page reads at most `take`
 *  rows, and every row it reads is in `rows`: the caller charges its budget by `rows.length`. */
export async function readPage(ctx: { db: any }, range: Range, after: string | null, take: number): Promise<{ rows: any[]; next: string | null }> {
  const from = after ? parse(after) : range.from !== undefined ? { op: "gte", created: 0, value: range.from as unknown } : null;
  const rows: any[] = await ctx.db
    .query(range.table)
    .withIndex(range.index, (q: any) => {
      let r = q;
      for (const [field, value] of range.eqs) r = r.eq(field, value);
      if (from?.op === "run") return r.eq(range.key, at(from.value)).gt("_creationTime", from.created);
      if (from) r = r[from.op](range.key, from.value);
      return range.to !== undefined ? r.lte(range.key, range.to) : r;
    })
    .take(take);
  // A run read short is used up: the next page starts after its key.
  if (rows.length < take) return { rows, next: from?.op === "run" ? `gt:${JSON.stringify(from.value)}` : null };
  const last = rows[rows.length - 1];
  return { rows, next: range.key === "_creationTime" ? `gt:${JSON.stringify(last._creationTime)}` : `run:${last._creationTime}:${JSON.stringify(last[range.key] ?? null)}` };
}
