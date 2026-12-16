// The session the sidebar lights and holds in place while it places its rows:
// the one on stage (lib/inboxRouting sessionListActiveIdOf), read for the
// shell's path exactly as the sidebar reads it, so a page drawn as one pane of
// a split stage gets the sidebar's answer rather than its own route's. Web
// only: the phone holds its currentSessionId.
import { useShellPathname } from "next/navigation";
import { sessionListActiveIdOf } from "../lib/inboxRouting";
import { useInboxStore } from "../store/inboxStore";

export function useSidebarFocusId(): string | null {
  const pathname = useShellPathname();
  return useInboxStore((st) => sessionListActiveIdOf(st, pathname));
}

