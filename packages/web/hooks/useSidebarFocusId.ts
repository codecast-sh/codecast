// The session the sidebar lights and holds in place while it places its rows:
// the one on stage (lib/inboxRouting sessionListActiveIdOf), read for the
// shell's path exactly as the sidebar reads it, so a page drawn as one pane of
// a split stage gets the sidebar's answer rather than its own route's. Web
// only: the phone holds its currentSessionId.
import { createContext, useContext } from "react";
import { useShellPathname } from "next/navigation";
import { sessionListActiveIdOf } from "../lib/inboxRouting";
import { useInboxStore } from "../store/inboxStore";

export function useSidebarFocusId(): string | null {
  const pathname = useShellPathname();
  return useInboxStore((st) => sessionListActiveIdOf(st, pathname));
}

/**
 * The shell's path, read once by a page (useShellPathname) and handed to its
 * many rows: the router's location changes with every query (a filter rides
 * ?hide=), and a row reading it itself would re-render with each one.
 */
export const ShellPathCtx = createContext<string | null>(null);

/** That session when `holds` claims it, else null (and null under no ShellPathCtx): a row re-renders only when the light reaches or leaves it. */
export function useSidebarFocusIn(holds: (id: string) => boolean): string | null {
  const pathname = useContext(ShellPathCtx);
  return useInboxStore((st) => {
    if (pathname == null) return null;
    const id = sessionListActiveIdOf(st, pathname);
    return id && holds(id) ? id : null;
  });
}
