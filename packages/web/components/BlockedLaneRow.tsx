"use client";

// One lane of the blocked banner (lib/blockedLanes): the machines a group of
// parked sessions runs on, and the one thing that can happen to them there.
// A lane that can continue carries its own account
// picker, since accounts belong to machines. A lane that must wait says when it
// resumes and, when one of your accounts with room is kept off its machines,
// offers to open it there through the shared review.
import type { ReactNode } from "react";
import { ChevronRight, Server } from "lucide-react";
import { formatCountdown, isWindowRolled, worstUsagePercent } from "@codecast/shared/contracts";
import { usageTone } from "../lib/usageTone";
import { WHERE_ACCOUNTS_RUN_ID } from "../lib/accountMachineAnchors";
import { useT } from "../hooks/useI18n";
import { ContinueAccountPicker } from "./ContinueAccountPicker";
import { ConsequentialSwitch } from "./consequential/ConsequentialSwitch";
import { openAccountLedger } from "./consequential/ledgers";
import { useAccountRecoveryToggles } from "../hooks/useAccountRecoveryToggles";
import { useInboxStore } from "../store/inboxStore";
import { openedDeviceIds, type BlockedLane, type LaneAccount } from "../lib/blockedLanes";
import { DeviceIcon, rosterDeviceOf } from "./DeviceBadge";

const short = (email?: string) => email?.split("@")[0] ?? "account";

/** The person's machine, whose recovery mode every lane recovers under (hostRecovery.recoveryFleet). */
export type RecoveryDevice = { device_id: string; auto_switch: boolean; auto_continue?: boolean; ask_first?: boolean };

export function BlockedLaneRow({
  lane,
  now,
  target,
  recommendedKey,
  localDeviceId,
  busy,
  onPick,
  recoveryDevice,
  countLabel,
  expanded,
  onToggleExpand,
  children,
}: {
  lane: BlockedLane;
  now: number;
  target?: LaneAccount;
  recommendedKey?: string;
  localDeviceId?: string | null;
  busy: boolean;
  onPick: (key: string) => void;
  recoveryDevice?: RecoveryDevice;
  /** What the lane holds, e.g. "3 sessions · 49 workers". */
  countLabel: string;
  expanded?: boolean;
  onToggleExpand?: () => void;
  /** The lane's sessions, drawn under it when the banner is expanded. */
  children?: ReactNode;
}) {
  const t = useT();
  const n = lane.sessionIds.length;
  const isThisMachine = lane.devices.length === 1 && lane.devices[0].device_id === localDeviceId;
  const singleDeviceId = lane.devices.length === 1 ? lane.devices[0].device_id : null;
  const rosterDevice = useInboxStore((s) => (singleDeviceId ? rosterDeviceOf(s.machineRoster as any, singleDeviceId) : undefined));
  const usage = lane.state === "wait" ? waitingUsage(lane) : target ? target.usage : lane.fleetUsage;
  const windows = [
    { label: t("5h"), reading: usage?.session },
    { label: t("Week"), reading: usage?.weekly },
  ].filter(({ reading }) => reading && !isWindowRolled(reading, now));
  // What a waiting lane says is too long to share a line with its machine.
  const oneLine = lane.state !== "wait";
  // The machine's shrink is huge so the account gives up nothing: a sub-pixel loss already draws its ellipsis.
  return (
    <div className="[container-type:inline-size] px-2.5 py-1.5" data-blocked-lane={lane.state}>
      {/* The account and its usage sit under the machine, or beside it where the rail has room; the count stays at the top right. */}
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-meta ${oneLine ? "[@container_(min-width:560px)]:flex-nowrap" : ""}`}>
        <div className={`flex min-w-28 flex-1 items-center gap-1.5 ${oneLine ? "[@container_(min-width:560px)]:[flex:0_99999_auto]" : ""}`} title={lane.devices.map((d) => d.label).join(", ")}>
          {rosterDevice ? (
            <DeviceIcon d={rosterDevice} className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" />
          ) : (
            <Server className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" />
          )}
          <span className="min-w-0 truncate font-medium text-sol-text">{isThisMachine ? (lane.devices[0].codex ? t("This machine · Codex") : t("This machine")) : lane.label}</span>
          {lane.state === "offline" && (
            <span className="inline-flex shrink-0 items-center rounded bg-sol-orange/12 px-1.5 py-px text-mark font-medium leading-tight text-sol-orange modern:rounded-[4px]">
              {t("Offline")}
            </span>
          )}
        </div>
        {lane.state !== "offline" && (
          <div className={`order-last flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 ${oneLine ? "[@container_(min-width:560px)]:order-none [@container_(min-width:560px)]:flex-auto [@container_(min-width:560px)]:flex-nowrap" : ""}`}>
            {(lane.state === "continue" || lane.state === "switch") && (
              lane.accounts.length === 0 ? (
                <span className="text-meta text-sol-text-muted">{lane.fleetEmails[0] ?? t("Current account")}</span>
              ) : (
                <ContinueAccountPicker
                  machines={lane.devices.map((d) => ({
                    deviceId: d.device_id,
                    label: d.label,
                    isLocal: d.device_id === localDeviceId,
                    email: lane.fleetEmails.length === 1 ? lane.fleetEmails[0] : d.active_email,
                    usage: lane.fleetUsage,
                    sessions: n,
                  }))}
                  accounts={lane.accounts}
                  unavailable={lane.unavailable}
                  value={target?.key ?? ""}
                  canStay={!lane.cannotStay}
                  recommendedKey={recommendedKey}
                  onChange={onPick}
                  disabled={busy}
                  now={now}
                />
              )
            )}
            {windows.length > 0 && (
              <span className="inline-flex items-center gap-2 whitespace-nowrap tabular-nums text-sol-text-muted">
                {windows.map(({ label, reading }) => reading && (
                  <span key={label} title={reading.resets_at ? t("Resets in {time}", { time: formatCountdown(reading.resets_at - now) }) : undefined}>
                    {label} <span className="font-medium" style={{ color: usageTone(reading.percent) }}>{Math.round(reading.percent)}%</span>
                  </span>
                ))}
                {t("used")}
              </span>
            )}
            {lane.state === "wait" && <WaitLane lane={lane} now={now} recoveryDevice={recoveryDevice} />}
          </div>
        )}
        {onToggleExpand ? (
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 tabular-nums text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text transition-colors modern:rounded-control"
          >
            <span>{countLabel}</span>
            <ChevronRight className={`h-3 w-3 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="ml-auto shrink-0 tabular-nums text-sol-text-dim">{countLabel}</span>
        )}
      </div>
      {children}
    </div>
  );
}

/** Settings › Claude Accounts, scrolled to the accounts × machines grid once the modal draws it. */
function openWhereAccountsRun() {
  useInboxStore.getState().openSettingsModal("claude-accounts");
  const started = Date.now();
  const find = () => {
    const el = document.getElementById(WHERE_ACCOUNTS_RUN_ID);
    if (el) el.scrollIntoView({ block: "start" });
    else if (Date.now() - started < 3000) requestAnimationFrame(find);
  };
  requestAnimationFrame(find);
}

// The login can be signed out while a different account is out of room.
function waitingUsage(lane: BlockedLane) {
  if (lane.heldAccounts.length !== 1) return undefined;
  const [held] = lane.heldAccounts;
  return lane.devices.flatMap((d) => d.profiles)
    .find((p) => p.usage && (p.email?.toLowerCase() || p.name) === held)?.usage;
}

function WaitLane({ lane, now, recoveryDevice }: { lane: BlockedLane; now: number; recoveryDevice?: RecoveryDevice }) {
  const resumesIn = lane.resumesAt ? formatCountdown(lane.resumesAt - now) : null;
  // The one account they can run is the spent one; the login they run now may only be signed out.
  const only = lane.heldAccounts[0] ?? (lane.fleetEmails.length === 1 ? lane.fleetEmails[0] : undefined);
  const spent = lane.signIn && lane.heldAccounts.length === 0 ? "Signed out" : lane.heldAccounts.length > 1 ? `All ${lane.heldAccounts.length} accounts used up` : `${only ? short(only) : "Its account"} used up`;
  const accounts = [...lane.fleetEmails, ...lane.unavailable.map(([e, why]) => `${e} (${why})`)].join(", ");
  return (
    <>
      <span
        className="text-meta text-sol-amber"
        title={`${accounts}${resumesIn ? `. ${lane.resumesOn} resets first.` : ""}${lane.arriving.length > 0 ? ` Arriving: ${lane.arriving.join(", ")}.` : ""}`}
      >
        {spent}
        {resumesIn && (recoveryDevice ? <ResetLine device={recoveryDevice} resumesIn={resumesIn} /> : <ResetText verb="resets" resumesIn={resumesIn} />)}
      </span>
      {lane.keptOff[0] ? (
        <OpenAccountHere lane={lane} now={now} resumesIn={resumesIn} />
      ) : (
        <button
          type="button"
          onClick={openWhereAccountsRun}
          className="text-meta text-sol-text-dim underline decoration-dotted hover:text-sol-text"
        >
          Accounts
        </button>
      )}
    </>
  );
}

function ResetText({ verb, resumesIn }: { verb: string; resumesIn: string }) {
  return <span className="tabular-nums text-sol-text-muted"> · {verb} in {resumesIn}</span>;
}

/** With recovery on the lane comes back by itself at the reset; off, it offers the one mode that does. */
function ResetLine({ device, resumesIn }: { device: RecoveryDevice; resumesIn: string }) {
  const { recovery } = useAccountRecoveryToggles(device);
  if (recovery.mode !== "off") return <ResetText verb="resumes by itself" resumesIn={resumesIn} />;
  return (
    <>
      <ResetText verb="resets" resumesIn={resumesIn} />
      <button
        type="button"
        onClick={() => void recovery.set("resume")}
        disabled={recovery.pending}
        className="ml-2 rounded border border-sol-border/60 px-1.5 text-meta text-sol-text-muted hover:text-sol-text disabled:opacity-60"
        title="Turn on continue-after-reset for your machines"
      >
        Resume at reset
      </button>
    </>
  );
}

function OpenAccountHere({ lane, now, resumesIn }: { lane: BlockedLane; now: number; resumesIn: string | null }) {
  const setAccountDevices = useInboxStore((s) => s.setAccountDevices);
  const account = lane.keptOff[0];
  const percent = account.measured ? worstUsagePercent(account.usage, now) : null;
  const ledger = openAccountLedger({
    email: account.email,
    percent,
    machines: lane.devices.map((d) => d.label),
    lineHosts: lane.devices.some((d) => d.line_host),
    sessions: lane.sessionIds.length,
    resumesIn,
  });
  return (
    <ConsequentialSwitch
      on={false}
      ledger={ledger}
      onTurnOn={() => setAccountDevices(account.email, openedDeviceIds(account, lane))}
      onTurnOff={() => {}}
      trigger={({ press }) => (
        <button
          type="button"
          data-open-account={account.email}
          onClick={press}
          className="rounded border border-sol-amber/40 px-2 py-0.5 text-meta font-medium text-sol-amber hover:bg-sol-amber/10 modern:rounded-control"
          title={account.measured ? `${account.email} has room but is kept off ${lane.label}` : `${account.email} is kept off ${lane.label}. Its usage has not been read since its last reset.`}
        >
          Use {short(account.email)} now
          {percent != null && <span className="ml-1 font-normal text-sol-text-dim">{Math.round(percent)}% used</span>}
        </button>
      )}
    />
  );
}
