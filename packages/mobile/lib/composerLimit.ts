// A composer keeps every character a person puts in it. React Native's own
// `maxLength` does not: iOS trims a paste to whatever still fits, then refuses
// each further character, and nothing on screen says either happened. So the
// phone's message boxes take text of any length, and a receiver with a real
// limit (team chat, the hosted assistant) holds the send and shows the count
// beside it, the way web's MessageInput does. The text stays in the box for
// the person to shorten.

export type ComposerLimit = {
  /** The send is held: what would go out is longer than the receiver takes. */
  over: boolean;
  /** Characters that would go out, when over; 0 otherwise. */
  count: number;
};

const WITHIN: ComposerLimit = { over: false, count: 0 };

/** `max` is the most characters the receiver takes; none means no limit. What
 *  goes out is the trimmed text, so padding alone never holds a send. */
export function composerLimit(text: string, max: number | null | undefined): ComposerLimit {
  if (max == null || text.length <= max) return WITHIN;
  const count = text.trim().length;
  return count > max ? { over: true, count } : WITHIN;
}

/** "8,412 / 8,000", beside the held send. */
export function composerLimitLabel(count: number, max: number): string {
  return `${count.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`;
}
