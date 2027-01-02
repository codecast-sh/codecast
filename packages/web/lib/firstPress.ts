import type { MouseEvent } from "react";

/**
 * A menu's toggle that answers the first press of a double-click alone. The second used to shut the menu a tenth of a
 * second after it opened, and the bell then marked every line it listed as read (ct-123525). The browser counts the
 * presses, so a separate later press counts as a first one, and so does the keyboard, which has no count.
 */
export const firstPress = (toggle: (e: MouseEvent<HTMLButtonElement>) => void) => (e: MouseEvent<HTMLButtonElement>): void => {
  if (e.detail <= 1) toggle(e);
};
