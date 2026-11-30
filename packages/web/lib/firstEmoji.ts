const EMOJI_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

/** The first emoji in some typed text, whole (a ZWJ family, a flag, a skin tone
 *  stays one emoji), or null while only text has landed. */
export function firstEmoji(text: string): string | null {
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (EMOJI_GRAPHEME.test(segment)) return segment;
  }
  return null;
}
