// What sits pinned in the bottom bar's one slot, beside Inbox and Chat: a
// conversation, or the Priorities list. The pin lives in
// `ui.mobile_tab_session` (stamped, so it follows the person to their other
// phones) and holds a conversation id or PRIORITIES_PIN; pinning another
// replaces it. Read it only through tabPinOf, never as a raw id. The bar's
// slot (app/(tabs)/pinned.tsx) shows only while a pin is set: a conversation
// opens over the tabs, the Priorities list is a tab of its own.
//
// No React Native here, so the label is tested directly (tabPin.test.ts).

/** The slot's value while the Priorities list is pinned. No conversation id is ever this word. */
export const PRIORITIES_PIN = 'priorities';

export type TabPin = { kind: 'priorities' } | { kind: 'session'; id: string };

/** The pin a stored value names, or null when nothing is pinned. */
export function tabPinOf(value: string | null | undefined): TabPin | null {
  if (!value) return null;
  return value === PRIORITIES_PIN ? { kind: 'priorities' } : { kind: 'session', id: value };
}

/** The bar's label for a pinned conversation: its title's first word, cut to what a 7-tab bar fits. */
export function pinnedTabLabel(title: string | null | undefined): string {
  const word = (title ?? '').trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{N}_-]+$/u, '') ?? '';
  if (!word) return 'Pinned';
  return word.length > MAX_LABEL ? word.slice(0, MAX_LABEL) : word;
}

const MAX_LABEL = 8;

/** How the slot draws a pin: its label, its icon (FontAwesome) and what a screen reader says. `title` is a pinned conversation's. */
export function pinFace(pin: TabPin, title: string | null): { label: string; icon: 'bullseye' | 'thumb-tack'; a11y: string } {
  if (pin.kind === 'priorities') return { label: 'Priorities', icon: 'bullseye', a11y: 'Priorities' };
  return { label: pinnedTabLabel(title), icon: 'thumb-tack', a11y: title ? `Pinned: ${title}` : 'Pinned conversation' };
}

/** The stored value after toggling `value` (a conversation id or PRIORITIES_PIN): clears it when it is the pin, else pins it. */
export function togglePinnedTab(current: string | null | undefined, value: string): string | null {
  return current === value ? null : value;
}
