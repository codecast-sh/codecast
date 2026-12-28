import { HardDrive } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useStatusNotice } from "../hooks/useStatusNotice";
import { useT } from "../hooks/useI18n";

/**
 * Status notice shown while durable IndexedDB writes are not landing (the
 * middleware's enqueue watchdog, or a schema upgrade blocked by another
 * window). Delivery is unaffected — sends go straight to the server — but
 * crash recovery and offline cache are degraded until storage recovers. The
 * blocked case names the fix because it is the one the user can apply; a
 * plain stall only says what still works. Clears as soon as the store
 * reports storage healthy again, except in a window that opened while storage
 * was down ("unread"): only its reload brings the saved drafts back.
 */
export function StorageHealthBanner() {
  const t = useT();
  const degraded = useInboxStore((s) => s.storageDegraded);
  const shown = !!degraded;
  useStatusNotice(
    "storage-health",
    shown
      ? {
          tone: "orange",
          icon: HardDrive,
          title: degraded === "blocked"
            ? "Another Codecast window is blocking a storage update"
            : degraded === "unread"
            ? t("Reload to see your saved drafts")
            : "Local storage is not keeping up",
          detail:
            degraded === "blocked"
              ? "close or reload your other Codecast windows. Messages still send meanwhile."
              : degraded === "unread"
              ? t("local storage failed when this window opened. Drafts and notes saved earlier are safe but not shown, and new ones are not saved on this device until you reload, so send or copy them first.")
              : "messages still send, but offline cache and crash recovery are degraded until local saving recovers.",
        }
      : null,
  );
  return null;
}
