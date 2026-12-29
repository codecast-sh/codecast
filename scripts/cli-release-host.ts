// Which Linux host finalizes a CLI release (cli-release-codecast.ts --linux, --linux-room, --linux-else): the one named
// while its disk has the room asked for, else the other. A disk that cannot be read counts as short, since a host that
// does not answer cannot finalize either.

/** Free GB (GiB) on the disk `df -Pk` printed, or null when the output holds no reading. */
export function freeGbOf(df: string): number | null {
  const row = df.trim().split("\n").map((l) => l.trim().split(/\s+/)).findLast((c) => c.length >= 6 && /^\d+$/.test(c[3]!) && /^\d+%$/.test(c[4]!));
  return row ? Math.floor(Number(row[3]) / 1024 / 1024) : null;
}

/** The host to finalize on, and why when it is not the first. */
export async function finalizeHost(first: string, roomGb: number, other: string | undefined, free: (where: string) => Promise<number | null>): Promise<{ where: string; why?: string }> {
  if (!other || !roomGb) return { where: first };
  const gb = await free(first).catch(() => null);
  if (gb !== null && gb >= roomGb) return { where: first };
  return { where: other, why: gb === null ? `${first} did not say how much disk it has free` : `${first} has ${gb} GB of disk free, and a release goes there only with ${roomGb}` };
}
