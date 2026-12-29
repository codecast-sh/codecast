// Reading the rows that hold one commit sha, within limits.
//
// A sha is public knowledge and any checkout can report one, so a lookup by sha
// reaches rows that other people wrote, any number of them. A row carries its
// files with their patches, up to 1 MiB, and Convex ends a function that reads
// too much. A filter does not help: what it drops was still read. So every such
// read has a Room, and a row past it counts as not found.
import { getConvexSize } from "convex/values";

/** What is left of a read. It ends with the row that uses up either, so it can pass `bytes` by that one row. */
export type Room = { rows: number; bytes: number };

const MIB = 1024 * 1024;
/** What one lookup by sha reads. */
export const SHA_ROWS = 20;
export const SHA_BYTES = MIB;

/** Rows of a query in its order, while there is room, up to and with the first one that is `enough`. */
export async function rowsWithin<T>(query: AsyncIterable<T>, room: Room, enough?: (row: T) => boolean | Promise<boolean>): Promise<T[]> {
  const rows: T[] = [];
  if (room.rows <= 0 || room.bytes <= 0) return rows;
  for await (const row of query) {
    rows.push(row);
    room.rows -= 1;
    room.bytes -= getConvexSize(row as any);
    if (room.rows <= 0 || room.bytes <= 0 || (await enough?.(row))) break;
  }
  return rows;
}

/**
 * The first row that passes `test`, for a function that looks up many shas:
 * each lookup reads `rows` rows or 1 MiB, and all of them together `bytes`.
 */
export function finderWithin(bytes: number, rows = SHA_ROWS) {
  let left = bytes;
  return async <T>(query: AsyncIterable<T>, test: (row: T) => boolean | Promise<boolean>): Promise<T | null> => {
    const share = Math.min(left, SHA_BYTES);
    const room = { rows, bytes: share };
    let found: T | null = null;
    await rowsWithin(query, room, async (row) => {
      if (!(await test(row))) return false;
      found = row;
      return true;
    });
    left -= share - room.bytes;
    return found;
  };
}

/** What a page of commits reads of the commits table. The rest of a function's 16 MiB is for what it joins. */
export const PAGE_BYTES = 8 * MIB;
