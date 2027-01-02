// When a machine counts as short of memory. A leaf: the daemon's boot and the check queue both read it.

/** What admission leaves free for everything else to grow into: 2 GB or a twentieth of the machine, whichever is more. */
export function memoryMarginBytes(total: number): number {
  return Math.max(2 * 2 ** 30, Math.round(total * 0.05));
}

/**
 * Whether so little memory is available that a stall or full swap means the machine itself is short: under twice the
 * margin, so 4 GB or a tenth of the machine. A machine that swaps its working set has next to nothing available. One
 * with more than this free stalls for another reason, such as a session held back at its own soft limit
 * (memoryScope.ts), whose waiting counts in the whole machine's /proc/pressure/memory.
 */
export function shortOfMemory(availableBytes: number, totalBytes: number): boolean {
  return availableBytes < 2 * memoryMarginBytes(totalBytes);
}
