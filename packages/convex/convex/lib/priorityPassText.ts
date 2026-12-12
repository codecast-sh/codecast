// The priorities pass prompt's text helpers (lib/priorityPass buildPriorityPassPrompt): clipping, timestamps, and
// fitting a session's messages and the person's call lines into their budgets.

export const clip = (s: string, n: number) => {
  const t = s.trim().replace(/\s+\n/g, "\n");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
export const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
export const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * Every line, clipped to the longest length at which they all fit `total`:
 * short lines show whole, and only the longest are cut. A short sentence can
 * be the one that says what the person is turning to.
 */
export function fitLines(lines: string[], total: number): string[] {
  const lengths = lines.map((l) => l.length);
  let lo = 0;
  let hi = Math.max(0, ...lengths);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (lengths.reduce((sum, n) => sum + Math.min(n, mid), 0) <= total) lo = mid;
    else hi = mid - 1;
  }
  return lines.map((l) => clip(l, Math.max(lo, 1)));
}

/** The newest messages that fit the session's budget, kept oldest first. */
export function newestWithin<T extends { text: string }>(items: T[], each: number, total: number): T[] {
  const kept: T[] = [];
  let chars = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const text = clip(items[i].text, each);
    if (!text) continue;
    if (chars + text.length > total) break;
    chars += text.length;
    kept.unshift({ ...items[i], text });
  }
  return kept;
}
