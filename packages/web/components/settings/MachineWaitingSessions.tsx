"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { useMachineWaits } from "../../hooks/useMachineWaits";
import { useOpenSession } from "../../hooks/useOpenSession";
import { useT } from "../../hooks/useI18n";
import { sessionCardTitle } from "../../lib/sessionCard";
import { machineWaitCause, machineWaitDetail, machineWaitReason, rowBlock } from "../../lib/machineWait";
import { compactAge } from "../../lib/threadState";
import { useRosterDevice } from "../DeviceBadge";

const SHOWN = 8;

/** The sessions waiting on this machine, longest wait first, each opening
 *  itself. Draws nothing while the machine is keeping up. */
export function MachineWaitingSessions({ deviceId }: { deviceId: string }) {
  const t = useT();
  const { waits, now } = useMachineWaits();
  const device = useRosterDevice(deviceId);
  const openSession = useOpenSession();
  const [all, setAll] = useState(false);
  const wait = waits.find((w) => w.deviceId === deviceId);
  if (!wait) return null;
  const reason = machineWaitReason(device);
  const cause = machineWaitCause(wait.rows, reason);
  const open = (row: InboxSession) => {
    useInboxStore.getState().closeSettingsModal();
    openSession(row._id);
  };
  return (
    <div data-machine-waiting className="mt-2 rounded-md bg-sol-orange/[0.07] py-2">
      <div className="px-3 pb-1">
        <div className="text-sm font-medium text-sol-orange">{cause.label}</div>
        <div className="text-meta text-sol-text-muted">{machineWaitDetail(wait, now)}</div>
      </div>
      <ul>
        {(all ? wait.rows : wait.rows.slice(0, SHOWN)).map(({ row, since }) => (
          <li key={row._id}>
            <button
              type="button"
              onClick={() => open(row)}
              className="group flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-sol-orange/10 focus-visible:bg-sol-orange/10 focus-visible:outline-none"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-sol-text-secondary group-hover:text-sol-text">{sessionCardTitle(row)}</span>
              {!cause.shared && <span className="min-w-0 max-w-[50%] truncate text-meta text-sol-text-dim">{rowBlock(row, reason).label}</span>}
              <span className="shrink-0 text-meta tabular-nums text-sol-text-dim">{compactAge(now - since)}</span>
              <ChevronRight className="h-3 w-3 shrink-0 text-sol-text-dim" />
            </button>
          </li>
        ))}
      </ul>
      {!all && wait.rows.length > SHOWN && (
        <button type="button" onClick={() => setAll(true)} className="px-3 pt-1 text-meta text-sol-text-muted hover:text-sol-text">
          {t("Show all {n}", { n: wait.rows.length })}
        </button>
      )}
    </div>
  );
}
