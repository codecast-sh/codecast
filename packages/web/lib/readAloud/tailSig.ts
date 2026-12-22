// A number that changes when the tail of a conversation does, for a store subscription that must not compare rows.

export type Row = { _id: string; role: string; timestamp: number; content?: string };


/** The last few rows' ids, times and lengths, folded into one number. */
export function tailSig(rows: readonly Row[] | undefined): number {
  let h = 17;
  for (const m of (rows ?? []).slice(-8)) {
    for (const part of [m._id, m.role, String(m.timestamp), String(m.content?.length ?? 0)]) {
      for (let i = 0; i < part.length; i++) h = (Math.imul(h, 31) + part.charCodeAt(i)) | 0;
    }
  }
  return h;
}
