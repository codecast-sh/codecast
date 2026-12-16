// The session the sidebar lights and holds in place while it places its rows:
// the one on stage (lib/inboxRouting sessionListActiveIdOf), read for the
// shell's path exactly as the sidebar reads it, so a page drawn as one pane of
// a split stage gets the sidebar's answer rather than its own route's. Web
// only: the phone holds its currentSessionId.
import { createContext, useContext } from "react";
import { useShellPathname, useShellPathSelector } from "next/navigation";
import { sessionListActiveIdOf } from "../lib/inboxRouting";
import { useInboxStore } from "../store/inboxStore";

export function useSidebarFocusId(): string | null {
  const pathname = useShellPathname();
  return useInboxStore((st) => sessionListActiveIdOf(st, pathname));
}

/**
 * The shell's path as a store selector (useShellPathSelector), read once by a
 * page and handed to its many rows. It carries the selector, not the path: the
 * path moves with every focus change between the panes of a split, and a
 * context value that moved would re-render every row though at most one row's
 * light changed (ct-112329: all 112 priorities, twice per pick).
 */
export const ShellPathCtx = createContext<ReturnType<typeof useShellPathSelector> | null>(null);

/** That session when `holds` claims it, else null (and null under no ShellPathCtx): a row re-renders only when the light reaches or leaves it. */
export function useSidebarFocusIn(holds: (id: string) => boolean): string | null {
  const shellPathOf = useContext(ShellPathCtx);
  return useInboxStore((st) => {
    if (shellPathOf == null) return null;
    const id = sessionListActiveIdOf(st, shellPathOf(st));
    return id && holds(id) ? id : null;
  });
}
