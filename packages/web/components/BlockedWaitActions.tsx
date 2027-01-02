"use client";

// What a person can do for the blocked banner's waiting rows, drawn once under
// all of them. Machines wait on separate rows because their own accounts
// differ, while the way out is usually the same account for each, so a button
// per row would repeat one choice.
import { formatCountdown, worstUsagePercent } from "@codecast/shared/contracts";
import { useAccountRecoveryToggles } from "../hooks/useAccountRecoveryToggles";
import { useT } from "../hooks/useI18n";
import { WHERE_ACCOUNTS_RUN_ID } from "../lib/accountMachineAnchors";
import { openedDeviceIds, sharedOffers, type BlockedLane, type SharedOffer } from "../lib/blockedLanes";
import { useInboxStore } from "../store/inboxStore";
import type { RecoveryDevice } from "./BlockedLaneRow";
import { ConsequentialSwitch } from "./consequential/ConsequentialSwitch";
import { openAccountLedger } from "./consequential/ledgers";

export function BlockedWaitActions({ lanes, now, recoveryDevice }: { lanes: BlockedLane[]; now: number; recoveryDevice?: RecoveryDevice }) {
  const t = useT();
  const waiting = lanes.filter((lane) => lane.state === "wait");
  if (waiting.length === 0) return null;
  return (
    <div data-blocked-wait-actions className="flex flex-wrap items-center gap-2 px-2.5 py-1.5">
      {sharedOffers(waiting).map((offer) => <OpenAccount key={offer.account.email} offer={offer} now={now} />)}
      {recoveryDevice && waiting.some((lane) => lane.resumesAt) && <ResumeAtReset device={recoveryDevice} />}
      {waiting.some((lane) => lane.keptOff.length === 0) && (
        <button
          type="button"
          onClick={openWhereAccountsRun}
          className="text-meta text-sol-text-dim underline decoration-dotted hover:text-sol-text"
        >
          {t("Accounts")}
        </button>
      )}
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

/** With recovery off a waiting row stays stopped past its reset; this turns on the one mode that continues it. */
function ResumeAtReset({ device }: { device: RecoveryDevice }) {
  const t = useT();
  const { recovery } = useAccountRecoveryToggles(device);
  if (recovery.mode !== "off") return null;
  return (
    <button
      type="button"
      onClick={() => void recovery.set("resume")}
      disabled={recovery.pending}
      className="rounded border border-sol-border/60 px-2 py-0.5 text-meta text-sol-text-muted hover:text-sol-text disabled:opacity-60 modern:rounded-control"
      title={t("Turn on continue-after-reset for your machines")}
    >
      {t("Resume at reset")}
    </button>
  );
}

function OpenAccount({ offer: { account, measured, lanes }, now }: { offer: SharedOffer; now: number }) {
  const t = useT();
  const setAccountDevices = useInboxStore((s) => s.setAccountDevices);
  const devices = lanes.flatMap((lane) => lane.devices);
  const percent = measured ? worstUsagePercent(account.usage, now) : null;
  const resets = lanes.flatMap((lane) => (lane.resumesAt ? [lane.resumesAt] : [])).sort((a, b) => a - b);
  const waits = [...new Set([resets[0], resets[resets.length - 1]].filter(Boolean).map((at) => formatCountdown(at - now)))];
  const machines = devices.map((d) => d.label);
  const ledger = openAccountLedger({
    email: account.email,
    percent,
    machines,
    lineHosts: devices.some((d) => d.line_host),
    sessions: lanes.reduce((n, lane) => n + lane.sessionIds.length, 0),
    resumesIn: waits.length > 0 ? waits.join(" to ") : null,
  });
  return (
    <ConsequentialSwitch
      on={false}
      ledger={ledger}
      onTurnOn={() => setAccountDevices(account.email, openedDeviceIds(account, { devices }))}
      onTurnOff={() => {}}
      trigger={({ press }) => (
        <button
          type="button"
          data-open-account={account.email}
          onClick={press}
          className="rounded border border-sol-amber/40 px-2 py-0.5 text-meta font-medium text-sol-amber hover:bg-sol-amber/10 modern:rounded-control"
          title={`${account.email}: ${machines.join(", ")}`}
        >
          {t("Use {account} now", { account: account.email.split("@")[0] })}
          {percent != null && <span className="ml-1 font-normal text-sol-text-dim">{t("{percent}% used", { percent: Math.round(percent) })}</span>}
        </button>
      )}
    />
  );
}
