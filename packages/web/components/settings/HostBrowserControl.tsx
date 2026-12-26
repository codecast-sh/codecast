"use client";

import { useState } from "react";
import { HOST_BROWSER_POSITIONS, hostBrowserPosition, widensHostBrowser, type HostBrowserPosition } from "@codecast/shared/contracts/hostBrowser";
import { useInboxStore } from "../../store/inboxStore";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { HOST_BROWSER_LABEL, HOST_BROWSER_NAME, hostBrowserLedger } from "../consequential/hostBrowserLedger";
import { deviceDisplayName, type Device } from "../DeviceBadge";
import { SegmentedToggle } from "../SegmentedToggle";

const ITEMS = HOST_BROWSER_POSITIONS.map((key) => ({ key, label: HOST_BROWSER_LABEL[key] }));

/**
 * Whether agents may open pages in this machine's own Chrome
 * (devices.host_browser). Letting them open more is reviewed first; less is one
 * press. `ownerUserId` names an agent box's bot account.
 */
export function HostBrowserControl({ d, ownerUserId }: { d: Pick<Device, "device_id" | "label" | "platform" | "host_browser">; ownerUserId?: string }) {
  const setHostBrowser = useInboxStore((s) => s.setHostBrowser);
  const [asking, setAsking] = useState<HostBrowserPosition | null>(null);
  const now = hostBrowserPosition(d.host_browser);
  const set = (to: HostBrowserPosition) => setHostBrowser(d.device_id, to, ownerUserId);

  return (
    <div data-host-browser={now} className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-meta text-sol-text-muted">
      <span className="font-medium">{HOST_BROWSER_NAME}</span>
      {/* No released CLI reads the setting yet. The CLI that refuses takes this line out (ct-119288). */}
      <span data-host-browser-pending className="text-sol-yellow">Not enforced yet</span>
      <span className="ml-auto">
        <SegmentedToggle
          size="sm"
          value={now}
          items={ITEMS}
          onChange={(key) => {
            const to = hostBrowserPosition(key);
            if (to === now) return;
            if (widensHostBrowser(now, to)) setAsking(to);
            else set(to);
          }}
        />
      </span>
      {asking && (
        <SwitchReview
          ledger={hostBrowserLedger({ machine: deviceDisplayName(d as Device), from: now, to: asking, bot: !!ownerUserId })}
          onClose={() => setAsking(null)}
          onConfirm={() => { set(asking); setAsking(null); }}
        />
      )}
    </div>
  );
}
