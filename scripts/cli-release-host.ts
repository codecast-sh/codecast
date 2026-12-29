// Which Linux host finalizes a CLI release (cli-release-codecast.ts --linux, --linux-room, --linux-else,
// --linux-else-room): the first while its disk has the room asked for, else the other while that has its own, and the
// first after all when both are short, since a release is never held for disk. A host that does not say how much it has
// free cannot be counted on to finalize, so the one that answers takes it.

/** Free MB (MiB, as `df -m`) on the disk `df -Pk` printed, or null when the output holds no reading. */
export function freeMbOf(df: string): number | null {
  const row = df.trim().split("\n").map((l) => l.trim().split(/\s+/)).findLast((c) => c.length >= 6 && /^\d+$/.test(c[3]!) && /^\d+%$/.test(c[4]!));
  return row ? Math.floor(Number(row[3]) / 1024) : null;
}

export type HostRoom = { where: string; roomMb: number };

/** The host to finalize on, and why when the first is short or silent. */
export async function finalizeHost(first: HostRoom, other: HostRoom | undefined, free: (where: string) => Promise<number | null>): Promise<{ where: string; why?: string }> {
  if (!other || !first.roomMb) return { where: first.where };
  const read = (h: HostRoom) => free(h.where).catch(() => null);
  const said = (h: HostRoom, mb: number | null) => (mb === null ? `${h.where} did not say how much disk it has free` : `${h.where} has ${mb} MB of disk free, under ${h.roomMb}`);
  const mb = await read(first);
  if (mb !== null && mb >= first.roomMb) return { where: first.where };
  const why = said(first, mb);
  if (mb === null) return { where: other.where, why };
  const otherMb = await read(other);
  if (otherMb !== null && otherMb >= other.roomMb) return { where: other.where, why };
  return { where: first.where, why: `${why}, and ${said(other, otherMb)}` };
}
