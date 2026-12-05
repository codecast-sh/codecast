import { CloudOff } from "lucide-react";
import { connectionNotice, useAppOffline } from "../hooks/useAppOffline";
import { useStatusNotice } from "../hooks/useStatusNotice";

/**
 * Status notice while this app cannot sync: Offline when the device has no
 * network, Server unreachable when it does but the socket stays down past the
 * grace. Informational, not a gate.
 */
export function ConnectionBanner() {
  const state = useAppOffline();
  const notice = connectionNotice(state);
  useStatusNotice(
    "connection",
    notice
      ? {
          tone: "yellow",
          icon: CloudOff,
          title: notice.title,
          detail: notice.detail,
        }
      : null,
  );
  return null;
}
