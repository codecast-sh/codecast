import { createContext, useCallback, useContext } from "react";
import { create } from "zustand";

const PREFERENCE = "cc.sessionOverview.open";
const usePreference = create<{ open: boolean }>(() => {
  try { return { open: localStorage.getItem(PREFERENCE) === "1" }; }
  catch { return { open: false }; }
});

/** Set by a page whose own panel is open beside the conversation (a role's
 *  brief): how to close it. The two take the same space, so only one shows. */
export const RolePanel = createContext<null | (() => void)>(null);

/** Whether the session overview shows, one remembered choice for every session. */
export function useOverviewPanel(enabled: boolean): { open: boolean; setOpen: (open: boolean) => void } {
  const closeRole = useContext(RolePanel);
  const preferred = usePreference((s) => s.open);
  const setOpen = useCallback((open: boolean) => {
    if (open) closeRole?.();
    usePreference.setState({ open });
    try { localStorage.setItem(PREFERENCE, open ? "1" : "0"); } catch { /* The choice still holds in this window. */ }
  }, [closeRole]);
  return { open: enabled && preferred && !closeRole, setOpen };
}
