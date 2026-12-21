// Where a jump to a message goes on the phone's transcript, decided once for
// every surface that cites a message: the message navigator, Ask this session's
// `msg N` chips, and the recap tile's bullets. Pure, so the decision is tested
// without React Native; the screen (app/session/[id].tsx, jumpToMessage) does
// the scrolling, the highlight and the window load this plan names.
//
// The transcript list is inverted: its index 0 is the newest message.

export type MessageJump =
  /** The message is in the loaded window: scroll the inverted list to `index`. */
  | { kind: 'scroll'; index: number }
  /** It is outside the window: load one around it, then scroll. `timestamp`
   *  is the message's own when the store knows it (the hook then centres a
   *  window on it); without one the target id goes in the route and the
   *  conversation hook looks the timestamp up (getMessageTimestamp). */
  | { kind: 'load'; timestamp?: number };

/** The inverted-list index of a loaded message, or -1. `messages` is oldest first. */
export function invertedIndexOf(messages: ReadonlyArray<{ _id: string }>, messageId: string): number {
  const at = messages.findIndex((m) => m._id === messageId);
  return at < 0 ? -1 : messages.length - 1 - at;
}

/** What jumping to `messageId` takes. `timestampOf` is what the caller already
 *  holds of a message it has not loaded (the user messages the navigator keeps). */
export function planMessageJump(
  messages: ReadonlyArray<{ _id: string }>,
  messageId: string,
  timestampOf?: (messageId: string) => number | undefined,
): MessageJump {
  const index = invertedIndexOf(messages, messageId);
  if (index >= 0) return { kind: 'scroll', index };
  const timestamp = timestampOf?.(messageId);
  return timestamp === undefined ? { kind: 'load' } : { kind: 'load', timestamp };
}
