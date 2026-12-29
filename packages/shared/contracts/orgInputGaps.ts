// What the analyzer inputs (`cast org inputs`) could not give: a section cut
// at its cap, or one whose read failed. The server fills the two lists, the
// CLI and the review prompt print them, so a short list never reads as the
// whole and an empty one never reads as "none".

/** A section read up to its cap, newest first. `left_out` is absent when the number of rows past the cap is not known. */
export type InputCut = { section: string; read: number; left_out?: number };
/** A section that was not read, and the error that stopped it. */
export type InputUnread = { section: string; reason: string };
export type InputGaps = { cut: InputCut[]; unread: InputUnread[] };

const n = (x: number) => x.toLocaleString("en-US");

/** One line per gap, the unread sections first. */
export function inputGapLines(gaps: Partial<InputGaps> | null | undefined): string[] {
  return [
    ...(gaps?.unread ?? []).map((u) => `not read: ${u.section} (${u.reason})`),
    ...(gaps?.cut ?? []).map((c) => `cut: ${c.section}, ${n(c.read)} read, ${c.left_out === undefined ? "more left out (number not known)" : `${n(c.left_out)} left out`}`),
  ];
}
