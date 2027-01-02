"use client";

// How much room the person's Claude and Codex accounts have left together,
// when it runs out at the last day's pace, and Add account when nothing resets
// in time. `AccountRunways` is the view (Settings › Account pool);
// `AccountRunwayWarning` is its one line where sessions have stopped.

import { Suspense, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { formatCountdown, isWindowRolled, livePercent, rankByHeadroom, type CcUsage } from "@codecast/shared/contracts";
import { isOldReading, needsAccount, type PoolAccount, type Runway } from "@codecast/shared/contracts/accountRunway";
import { useAccountRunways, type PoolRunway } from "../../hooks/useAccountRunways";
import { useT } from "../../hooks/useI18n";
import { PROVIDER_NAME, type AccountProvider } from "../../lib/addAccount";
import { usageTone } from "../../lib/usageTone";
import { AddAccountButton } from "../AddAccountDialog";
import { SettingsBadge, SettingsSection } from "../settings/ui";
import { lazy } from "../../lib/lazyNamed";

const AccountPoolChart = lazy(() => import("./AccountPoolChart"));
/** Rows shown before the rest are asked for. */
const ROWS = 6;

type T = ReturnType<typeof useT>;

function headline(r: Runway, now: number, t: T): string {
  switch (r.state) {
    case "none": return t("No account signed in");
    case "empty": return r.unread ? t("No known room") : t("No room left");
    case "unknown": return t("Not read yet");
    case "short": return t("Runs out in {time}", { time: formatCountdown(r.dry_at! - now) });
    case "measuring": return t("Has room");
    case "lasts": return t("Room all week");
  }
}

export function AccountRunways() {
  const { pools, now } = useAccountRunways();
  return <>{pools.map((p) => <ProviderRunway key={p.pool.provider} {...p} now={now} />)}</>;
}

function ProviderRunway({ pool, runway, now }: PoolRunway & { now: number }) {
  const t = useT();
  const short = needsAccount(runway);
  const facts = [
    runway.accounts > 0 && t("{room} of {count, plural, one {# account} other {# accounts}} with room", { room: runway.with_room, count: runway.accounts }),
    runway.unread > 0 && runway.unread < runway.accounts && t("{count} not read", { count: runway.unread }),
    (short || runway.state === "unknown") && runway.room_at && t("next reset in {time}", { time: formatCountdown(runway.room_at - now) }),
  ].filter(Boolean);
  return (
    <SettingsSection title={PROVIDER_NAME[pool.provider]} className="[&_[data-cc-settings-title]]:normal-case">
      <div data-runway={pool.provider} data-runway-state={runway.state}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xl font-semibold tabular-nums text-sol-text">
              {short && <TriangleAlert className="h-4 w-4 shrink-0 text-sol-orange" aria-hidden />}
              {headline(runway, now, t)}
            </div>
            {facts.length > 0 && <div className="mt-0.5 text-xs tabular-nums text-sol-text-muted">{facts.join(" · ")}</div>}
          </div>
          <AddAccountButton provider={pool.provider} prominent={short || runway.state === "none"} />
        </div>
        {pool.line.length + runway.line.length > 1 && (
          <div className="px-2 pt-2 sm:px-3">
            <Suspense fallback={<div className="h-[168px]" />}>
              <AccountPoolChart past={pool.line} runway={runway} now={now} />
            </Suspense>
          </div>
        )}
        <AccountRows provider={pool.provider} accounts={pool.accounts} now={now} />
      </div>
    </SettingsSection>
  );
}

/** Each account's two windows, the roomiest first and those that are no room last. */
function AccountRows({ provider, accounts, now }: { provider: AccountProvider; accounts: PoolAccount[]; now: number }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const ordered = [...rankByHeadroom(accounts.filter((a) => a.state === "usable"), now), ...accounts.filter((a) => a.state !== "usable")];
  const shown = all ? ordered : ordered.slice(0, ROWS);
  return (
    <div className="mt-3 border-t border-sol-border/40">
      <table className="w-full table-fixed text-xs">
        <thead>
          <tr className="text-left text-meta text-sol-text-dim">
            <th className="w-[40%] py-2 pl-4 pr-3 font-normal sm:pl-5">{t("Account")}</th>
            <th className="py-2 pr-3 font-normal">{t("5 hours")}</th>
            <th className="py-2 pr-4 font-normal sm:pr-5">{t("Week")}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((a) => (
            <tr key={a.key} className="border-t border-sol-border/40 align-middle" data-runway-account={a.state}>
              <td className="py-2 pl-4 pr-3 sm:pl-5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={a.state === "usable" ? "min-w-0 truncate text-sol-text" : "min-w-0 truncate text-sol-text-muted"} title={a.label}>{a.label}</span>
                  <AccountState provider={provider} account={a} />
                </div>
              </td>
              <td className="py-2 pr-3"><WindowCell usage={a.usage} window="session" now={now} muted={a.state !== "usable"} /></td>
              <td className="py-2 pr-4 sm:pr-5"><WindowCell usage={a.usage} window="weekly" now={now} muted={a.state !== "usable"} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {ordered.length > ROWS && (
        <button
          type="button"
          aria-expanded={all}
          aria-label={all ? t("Show fewer accounts") : t("Show all accounts")}
          onClick={() => setAll(!all)}
          className="flex w-full items-center justify-center gap-1.5 border-t border-sol-border/40 py-2 text-xs tabular-nums text-sol-text-muted hover:bg-sol-bg-highlight/40 hover:text-sol-text"
        >
          {!all && `+${ordered.length - ROWS}`}
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${all ? "rotate-180" : ""}`} aria-hidden />
        </button>
      )}
    </div>
  );
}

function AccountState({ provider, account }: { provider: AccountProvider; account: PoolAccount }) {
  const t = useT();
  const router = useRouter();
  if (account.state === "usable") return null;
  if (account.state === "reserved") return <SettingsBadge tone="muted">{t("kept for {purpose}", { purpose: account.reserved_for ?? "" })}</SettingsBadge>;
  const badge = <SettingsBadge tone="red">{account.state === "refused" ? t("refused") : t("signed out")}</SettingsBadge>;
  // Signing in again is done from the account's own row.
  if (provider !== "claude") return badge;
  return <button type="button" className="hover:opacity-80" onClick={() => router.push("/settings/claude-accounts")}>{badge}</button>;
}

function WindowCell({ usage, window, now, muted }: { usage?: CcUsage | null; window: "session" | "weekly"; now: number; muted: boolean }) {
  const t = useT();
  const w = usage?.[window];
  const used = w && livePercent(w, now);
  // An old reading still holds for a full window until its reset. Any other value has moved since, so it draws none.
  if (!w || used === undefined || (used < 100 && isOldReading(usage!, now))) return <span className="text-sol-text-dim">{"–"}</span>;
  const resets = w.resets_at != null && !isWindowRolled(w, now) ? formatCountdown(w.resets_at - now) : null;
  return (
    <div className={muted ? "opacity-50" : undefined}>
      <div className="h-[5px] overflow-hidden rounded-full bg-sol-bg-inset" aria-hidden>
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, used)}%`, minWidth: used > 0 ? 3 : 0, background: usageTone(used) }} />
      </div>
      <div className="mt-1 flex justify-between gap-2 text-meta tabular-nums">
        <span className="text-sol-text">{Math.round(used)}%</span>
        {resets && <span className="truncate text-sol-text-dim" title={t("Resets in {time}", { time: resets })}>{resets}</span>}
      </div>
    </div>
  );
}

/** One line per provider whose accounts run out before a reset helps. Nothing while there is room. */
export function AccountRunwayWarning() {
  const t = useT();
  const { pools, now } = useAccountRunways();
  const short = pools.filter((p) => needsAccount(p.runway));
  if (!short.length) return null;
  return (
    <div className="divide-y divide-sol-border/35 border-t border-sol-border/35" data-runway-warning>
      {short.map(({ pool, runway }) => (
        <div key={pool.provider} className="flex items-center justify-between gap-3 px-2.5 py-2">
          <div className="min-w-0 text-meta leading-snug tabular-nums text-sol-text">
            <span className="font-medium">
              {runway.state === "empty"
                ? t(runway.unread ? "No {provider} account is known to have room" : "No {provider} account has room", { provider: PROVIDER_NAME[pool.provider] })
                : t("{provider} accounts run out in {time}", { provider: PROVIDER_NAME[pool.provider], time: formatCountdown(runway.dry_at! - now) })}
            </span>
            {runway.unread > 0 && <span className="text-sol-text-muted"> · {t("{count} not read", { count: runway.unread })}</span>}
            {runway.room_at && <span className="text-sol-text-muted"> · {t("next reset in {time}", { time: formatCountdown(runway.room_at - now) })}</span>}
          </div>
          <AddAccountButton provider={pool.provider} prominent size="xs" />
        </div>
      ))}
    </div>
  );
}
