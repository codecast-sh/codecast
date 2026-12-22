import { MonitorX } from "lucide-react";
import { deviceDisplayName, type MachineWait } from "@codecast/shared/contracts";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { useMachineWaits } from "../hooks/useMachineWaits";
import { useAppOffline } from "../hooks/useAppOffline";
import { useStatusNotice } from "../hooks/useStatusNotice";
import { useLocalDaemonHealth } from "../hooks/useLocalDaemonHealth";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { rosterDeviceOf } from "./DeviceBadge";
import { machineNoticeClosed, machineWaitDetail, machineWaitTitle } from "../lib/machineWait";
import { useT } from "../hooks/useI18n";

/** One notice per machine of the viewer's that sessions are waiting on
 *  (contracts/machineWait.ts): the inbox keeps those sessions out of Needs You,
 *  so this is where a frozen or dead machine is seen. */
export function MachineWaitNotices() {
  const { waits, now } = useMachineWaits();
  // With this window's own connection down, the rows are old: ConnectionBanner's story.
  const { offline } = useAppOffline();
  // This machine offline has a notice already, which carries the line and the
  // command that restarts it (CliOfflineBanner).
  const localId = useInboxStore(localDeviceIdOf);
  const localOffline = useLocalDaemonHealth().kind === "offline";
  if (offline) return null;
  return (
    <>
      {waits.filter((w) => !(localOffline && w.deviceId === localId)).map((w) => (
        <MachineWaitNotice key={w.deviceId} wait={w} now={now} />
      ))}
    </>
  );
}

function MachineWaitNotice({ wait, now }: { wait: MachineWait<InboxSession>; now: number }) {
  const name = useInboxStore((s) => {
    const device = rosterDeviceOf(s.machineRoster as any, wait.deviceId);
    return device ? deviceDisplayName(device as any) : "";
  });
  const closedKey = `machine_wait_${wait.deviceId}` as const;
  const closedAt = useInboxStore((s) => s.clientState.dismissed?.[closedKey] ?? 0);
  useStatusNotice(`machine-wait:${wait.deviceId}`, machineNoticeClosed(wait, closedAt, now) ? null : {
    tone: "orange",
    icon: MonitorX,
    title: machineWaitTitle(name),
    detail: machineWaitDetail(wait, now),
    action: <OpenMachines />,
    onDismiss: () => useInboxStore.getState().updateClientDismissed(closedKey, Date.now()),
  });
  return null;
}

/** Opens Settings > Machines, which lists the waiting sessions under their machine. */
export function OpenMachines() {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => useInboxStore.getState().openSettingsModal("devices")}
      className="px-2 py-0.5 text-xs font-medium rounded bg-sol-orange/15 text-sol-orange hover:bg-sol-orange/25"
    >
      {t("See sessions")}
    </button>
  );
}
