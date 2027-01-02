import { useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { SlackDelivery } from "../lib/slackDelivery";
import { useWatchEffect } from "./useWatchEffect";

/** Whether a Slack connect just finished for the chat composer named by
 *  `composerKey`. Slack finishes in a browser tab, which returns to the room
 *  with `?slack=connected`; the window that started it (the desktop app, or
 *  the first tab) only sees its own `auth` turn ready. Either one counts. It
 *  holds until dismissed, because the person is usually still in the other
 *  window when it happens. */
export function useSlackConnected(channelId: string, composerKey: string, auth: SlackDelivery["auth"] | undefined) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const returned = pathname === `/chat/${channelId}` && search.get("slack") === "connected";
  const [connectedKey, setConnectedKey] = useState<string | null>(null);
  const askedKey = useRef<string | null>(null);

  useWatchEffect(() => {
    if (!returned) return;
    setConnectedKey(composerKey);
    const rest = new URLSearchParams(search.toString());
    rest.delete("slack");
    const query = rest.toString();
    router.replace(`${pathname}${query ? `?${query}` : ""}`, { scroll: false });
  }, [returned, composerKey]);

  useWatchEffect(() => {
    if (auth === "connect" || auth === "reconnect") askedKey.current = composerKey;
    else if (auth === "ready" && askedKey.current === composerKey) {
      askedKey.current = null;
      setConnectedKey(composerKey);
    }
  }, [auth, composerKey]);

  return { connected: connectedKey === composerKey, dismiss: () => setConnectedKey(null) };
}
