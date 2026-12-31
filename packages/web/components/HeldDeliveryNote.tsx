import type { ReactNode } from "react";
import { describeHold } from "@codecast/shared/contracts";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { useConversationOwnerDevice } from "../hooks/useConversationOwnerDevice";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useDaemonHealth } from "../hooks/useDaemonHealth";
import { useT } from "../hooks/useI18n";
import { sendIsHeld } from "../store/inboxOverlays";
import { useInboxStore } from "../store/inboxStore";
import { useRosterDevice } from "./DeviceBadge";
import { HoldFixButton } from "./HoldFixButton";
import { PendingDeliveryNote } from "./PendingDeliveryNote";

/**
 * Under a message its machine is holding: the cause in plain words, and the
 * press that clears it. A machine that has since gone offline is the nearer
 * cause, so the offline note stands in its place (PendingDeliveryNote).
 */
export function HeldDeliveryNote({
  conversationId,
  reason,
  screenOpen,
  onToggleScreen,
  onCancel,
  cancelling,
  children,
}: {
  conversationId?: string | null;
  reason: string;
  screenOpen: boolean;
  /** Set when the terminal rows the hold was read from can be shown. */
  onToggleScreen?: () => void;
  onCancel: () => void;
  cancelling: boolean;
  /** The Cancel control. */
  children: ReactNode;
}) {
  const t = useT();
  const ownerDeviceId = useConversationOwnerDevice(conversationId);
  const device = useRosterDevice(ownerDeviceId);
  const health = useDaemonHealth(ownerDeviceId);
  const agentType = useInboxStore((s) => (conversationId ? (s.sessions[conversationId] ?? s.conversations[conversationId])?.agent_type : undefined));
  const now = useCoarseNow(30_000);
  const stalled = useInboxStore((s) => !!conversationId && sendIsHeld(s.sessions[conversationId], now));
  const hold = describeHold(reason, stalled);
  const label = hold.onMachine && device ? t("{cause} on {machine}", { cause: hold.label, machine: deviceDisplayName(device) }) : hold.label;
  const note = (
    <div className="flex items-center flex-wrap gap-2 mt-2 pl-8 text-xs text-sol-text-muted" data-testid="pending-message-held" title={reason}>
      <span className="w-1.5 h-1.5 rounded-full bg-amber-400/70 flex-shrink-0" />
      {onToggleScreen ? (
        <button type="button" onClick={(e) => { e.stopPropagation(); onToggleScreen(); }} aria-expanded={screenOpen} className="underline underline-offset-2 decoration-dotted hover:decoration-solid" data-testid="pending-message-held-screen-toggle">
          {label}
        </button>
      ) : (
        <span>{label}</span>
      )}
      {conversationId && <HoldFixButton fix={hold.fix} session={{ _id: conversationId, agent_type: agentType }} device={device} />}
      {children}
    </div>
  );
  if (health.kind !== "offline" && health.kind !== "quiet") return note;
  return <PendingDeliveryNote state="queued" restartInFlight={false} conversationId={conversationId} onCancel={onCancel} cancelling={cancelling}>{note}</PendingDeliveryNote>;
}
