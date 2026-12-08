// A conversation pinned to the bottom bar, beside Inbox and Chat. The pin
// lives in `ui.mobile_tab_session` (stamped, so it follows the person to their
// other phones) and holds one conversation id; pinning another replaces it.
// The bar's slot (app/(tabs)/pinned.tsx) shows only while a pin is set.
//
// No React Native here, so the label is tested directly (tabPin.test.ts).

/** The bar's label for a pinned conversation: its title's first word, cut to what a 7-tab bar fits. */
export function pinnedTabLabel(title: string | null | undefined): string {
  const word = (title ?? '').trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{N}_-]+$/u, '') ?? '';
  if (!word) return 'Pinned';
  return word.length > MAX_LABEL ? word.slice(0, MAX_LABEL) : word;
}

const MAX_LABEL = 8;

/** The pinned id after toggling `id`: clears it when it is the pin, else pins it. */
export function togglePinnedTab(current: string | null | undefined, id: string): string | null {
  return current === id ? null : id;
}
