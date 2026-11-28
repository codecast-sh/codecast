import { createContext, useContext } from "react";

/** Where a dropdown's content portals when nothing nearer says: the right-click
 *  menu's own layer under <body> (components/ui/context-menu), so mounting and
 *  removing a menu never adds or removes a direct child of <body>. Null keeps
 *  Radix's default, document.body. */
export const MenuPortalContainer = createContext<HTMLElement | null>(null);

export function useMenuPortalContainer(): HTMLElement | null {
  return useContext(MenuPortalContainer);
}
