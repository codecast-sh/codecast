"use client";

// The blocked banner's two ways out, first thing under its headline: fix every
// session that can be fixed, or put the banner away for good. With nothing to
// fix, Dismiss is the one big button.
import { useState } from "react";
import { Bell, Zap } from "lucide-react";
import { deviceDisplayName, type MachineWait } from "@codecast/shared/contracts";
import { useBulkMoveSessions, useMoveTargets } from "../hooks/useBulkMoveSessions";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useT } from "../hooks/useI18n";
import { carryOnWithClaude } from "../lib/blockedFix";
import { rowBlock, type MachineWaitReason } from "../lib/machineWait";
import { moveTargetsForWait } from "../lib/machineWaitMove";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { fixCount, fixEverythingLedger, type FixPlan } from "./consequential/fixEverythingLedger";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { useDevices } from "./DeviceBadge";
import { Button } from "./ui/button";

export function BlockedFixBar({ continues, compacts, accounts, onContinue, toClaude, waits, stuckReasons, total, busy, off, onDismiss, onShowAgain }: {
  /** What the rows' own Continue restarts, as ticked. */
  continues: number;
  compacts: number;
  accounts: string[];
  onContinue: () => void;
  toClaude: InboxSession[];
  waits: MachineWait<InboxSession>[];
  stuckReasons: ReadonlyMap<string, MachineWaitReason>;
  total: number;
  busy: boolean;
  /** Already dismissed: the header pill opened it this time. */
  off: boolean;
  onDismiss: () => void;
  onShowAgain: () => void;
}) {
  const t = useT();
  const now = useCoarseNow(30_000);
  const [reviewing, setReviewing] = useState(false);
  const { team, all: targets } = useMoveTargets();
  const { devices } = useDevices();
  const bulkMove = useBulkMoveSessions();
  const localDeviceId = useInboxStore(localDeviceIdOf);

  // Only where the row itself would pick a machine by default: a team machine
  // or a reserved one stays a choice made by hand on that row.
  const teamIds = new Set(team.map((d) => d.device_id));
  const moves = waits.flatMap((w) => {
    const reason = stuckReasons.get(w.deviceId) ?? "stalled";
    const sessions = w.rows.map(({ row }) => row).filter((row) => rowBlock(row, reason).fix === "move");
    if (sessions.length === 0) return [];
    const { options, defaultTarget } = moveTargetsForWait(w.deviceId, sessions, targets, devices.length > 0 ? devices : targets, localDeviceId, now, stuckReasons, teamIds);
    const count = options.find((o) => o.device.device_id === defaultTarget?.device_id)?.movableCount ?? 0;
    return defaultTarget && count > 0 ? [{ target: defaultTarget, sessions, count }] : [];
  });
  const plan: FixPlan = {
    continues, compacts, accounts,
    toClaude: toClaude.length,
    moves: moves.map((m) => ({ machine: deviceDisplayName(m.target), count: m.count })),
    left: 0,
  };
  const count = fixCount(plan);
  plan.left = Math.max(0, total - count);

  const fix = () => {
    setReviewing(false);
    if (continues + compacts > 0) onContinue();
    if (toClaude.length > 0) void carryOnWithClaude(toClaude);
    for (const m of moves) void bulkMove(m.sessions, m.target);
  };

  if (off && count === 0) return <div className="flex justify-end border-t border-sol-border/35 px-2.5 py-1.5"><ShowAgain onPress={onShowAgain} /></div>;
  return (
    <div data-blocked-fix className="flex items-center gap-2 border-t border-sol-border/35 px-2.5 py-2">
      {count > 0 && (
        <Button variant="signal" className="h-10 min-w-0 flex-1 text-sm font-semibold tabular-nums" disabled={busy} onClick={() => setReviewing(true)}>
          <Zap />
          <span className="truncate">{plan.left === 0 ? t("Fix everything") : t("Fix {count} of {total}", { count, total })}</span>
        </Button>
      )}
      {off ? <ShowAgain onPress={onShowAgain} /> : (
        <Button
          variant={count > 0 ? "outline" : "signal"}
          className={`h-10 text-sm font-semibold ${count > 0 ? "shrink-0" : "flex-1"}`}
          onClick={onDismiss}
          title={t("Never open this by itself again. The count in the inbox header still opens it.")}
        >
          {t("Dismiss")}
        </Button>
      )}
      {reviewing && <SwitchReview ledger={fixEverythingLedger(plan)} onClose={() => setReviewing(false)} onConfirm={fix} />}
    </div>
  );
}

function ShowAgain({ onPress }: { onPress: () => void }) {
  const t = useT();
  return (
    <Button variant="ghost" size="xs" className="shrink-0" onClick={onPress} title={t("Open this by itself when sessions stop")} aria-label={t("Open this by itself when sessions stop")}>
      <Bell />
    </Button>
  );
}
