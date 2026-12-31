"use client";

// The blocked banner's top line: the one machine everything waits on, or how
// many sessions stopped, on what, and since when.
import { AlertTriangle } from "lucide-react";
import type { MachineWait } from "@codecast/shared/contracts";
import { useT } from "../hooks/useI18n";
import type { Device } from "../lib/deviceRow";
import { machineWaitCause, machineWaitReason } from "../lib/machineWait";
import { compactAge } from "../lib/threadState";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { DeviceIcon, deviceDisplayName, rosterDeviceOf } from "./DeviceBadge";

const FALLBACK_WAIT_DEVICE: Pick<Device, "platform" | "is_remote"> = { platform: "darwin", is_remote: false };

export function BlockedBannerHeadline({ blocked, waits, now, localDeviceId, singleWait, singleUnlanedOnly, countLabel, cause: headlineOn, latestBlockAt }: {
  blocked: InboxSession[];
  waits: MachineWait<InboxSession>[];
  now: number;
  localDeviceId?: string | null;
  /** Set when one waiting machine is all the banner holds. */
  singleWait: MachineWait<InboxSession> | null;
  singleUnlanedOnly: boolean;
  /** "3 sessions and 19 workers". */
  countLabel: string;
  cause: string;
  latestBlockAt: number;
}) {
  const t = useT();
  const machineRoster = useInboxStore((st) => st.machineRoster as Device[]);
  const hasBlocked = blocked.length > 0;
  const hasWaits = waits.length > 0;
  const stuckTotal = waits.reduce((sum, w) => sum + w.rows.length, 0);
  const singleWaitDevice = singleWait ? rosterDeviceOf(machineRoster, singleWait.deviceId) : undefined;
  const singleWaitReason = singleWait ? machineWaitReason(singleWaitDevice) : null;
  const singleWaitCause = singleWait && singleWaitReason ? machineWaitCause(singleWait.rows, singleWaitReason) : null;
  const singleWaitIsLocal = !!singleWait && !!localDeviceId && singleWait.deviceId === localDeviceId;
  const singleWaitName = singleWaitDevice ? deviceDisplayName(singleWaitDevice) : t("Machine");
  const oldestWaitSince = hasWaits ? Math.min(...waits.map((w) => w.since)) : 0;
  return singleWait && singleWaitReason ? (
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <DeviceIcon d={singleWaitDevice ?? FALLBACK_WAIT_DEVICE} className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
          <span className="min-w-0 truncate text-meta font-semibold text-sol-text">
            {singleWaitName}
            {singleWaitIsLocal && <span className="ml-1 font-normal text-mark text-sol-text-dim">{t("(here)")}</span>}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-1 pl-5 text-mark tabular-nums">
          <span className={`font-medium ${singleWaitReason === "offline" || singleWaitReason === "unreachable" ? "text-sol-orange" : singleWaitReason === "overloaded" ? "text-sol-amber" : "text-sol-text-muted"}`}>
            {singleWaitCause!.label}
          </span>
          <span className="text-sol-text-dim">·</span>
          <span className="text-sol-text-dim">{compactAge(now - singleWait.since)}</span>
          {singleWaitCause!.shared && <>
            <span className="text-sol-text-dim">·</span>
            <span className="text-sol-text-dim">
              {t("{count, plural, one {# waiting} other {# waiting}}", { count: singleWait.rows.length })}
            </span>
          </>}
        </div>
      </div>
    ) : (
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
        <span className="min-w-0 flex-1 truncate text-meta font-semibold text-sol-text">
          {hasBlocked && hasWaits
            ? t("{blocked} blocked · {waiting} waiting", { blocked: blocked.length, waiting: stuckTotal })
            : hasWaits
              ? t("{count, plural, one {# session} other {# sessions}} waiting on {machines} machines", { count: stuckTotal, machines: waits.length })
              : singleUnlanedOnly
                ? t("1 session · {cause}", { cause: headlineOn })
                : t("{count} blocked on {cause}", { count: countLabel, cause: headlineOn })}
        </span>
        {!hasWaits && latestBlockAt > 0 && (
          <span
            className="ml-auto shrink-0 text-mark tabular-nums text-sol-text-dim whitespace-nowrap"
            title={`${blocked.length > 1 ? t("Most recent block: ") : t("Blocked ")}${new Date(latestBlockAt).toLocaleString()}`}
          >
            {compactAge(Math.max(0, now - latestBlockAt))}
          </span>
        )}
        {!hasBlocked && hasWaits && oldestWaitSince > 0 && (
          <span
            className="ml-auto shrink-0 text-mark tabular-nums text-sol-text-dim whitespace-nowrap"
            title={t("Oldest waiting session: {time}", { time: new Date(oldestWaitSince).toLocaleString() })}
          >
            {compactAge(Math.max(0, now - oldestWaitSince))}
          </span>
        )}
      </div>
    );
}
