"use client";

// Header chip: live model usage for ONE provider — the one backing the
// session you're viewing (sticky to the last shown when the selection is
// neither Claude nor Codex). A small bar carries its most-utilized limit
// window: green with headroom, orange near the limit, red once sessions on
// it are blocked. Last-known accounts stay in the bar while the daemon is
// quiet or offline so a session-limit surprise (or a missing switcher) never
// is one; switching itself stays blocked until the machine is back.
// The chip never leaves the bar: with no account it holds the slot with a dim
// placeholder that opens the accounts page. A control that disappears is one the reader has to go looking for.
// Hovering the chip opens the full panel with the real meters: the ACTIVE
// accounts broken out on top (what's "on" right now), the rest grouped by
// email below, the auto-switch toggle, and the path to Settings.

import { useRef, useState, type ReactNode } from "react";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { useT } from "../hooks/useI18n";
import { useRouter } from "next/navigation";
import { KeyRound, Zap, ZapOff } from "lucide-react";
import { ClaudeIcon, OpenAIIcon } from "./BrandIcons";
import { Switch } from "./ui/switch";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useLiveSettings, useSettingsData } from "../hooks/useSyncSettings";
import { useLocalDeviceId } from "../hooks/useLocalDeviceId";
import { useAccountRecoveryToggles } from "../hooks/useAccountRecoveryToggles";
import { RecoveryModeSelect, RecoveryDecisionNote } from "./RecoveryModeSelect";
import { useMachineAccountSwitch } from "../hooks/useMachineAccountSwitch";
import { useTrackedStore } from "../store/inboxStore";
import { exhaustionBannerCopy, isExhaustionCurrent, profileHasSetupToken, worstUsagePercent, type CcUsage } from "@codecast/convex/convex/ccAccountsShared";
import { describeLastAction, formatAgo, headroomScore, describeDecision, planTypeLabel, profileLabel } from "@codecast/shared/contracts";
import { planAgentType, resolveAccountChip } from "../lib/accountUsageChip";
import { machineSwitchBlock, machineSwitchPendingCopy, profileIsCurrentLogin } from "../lib/machineAccountSwitch";
import { usageTone } from "../lib/usageTone";
import { AccountUsageBars, LoginExpiredBadge, ProfileSignInButton, ReservedBadge, UsageRefreshButton } from "./AccountUsageMeter";
import { MintTokenButton, SetupTokenBadge } from "./MintTokenDialog";
import { TopbarChip } from "./TopbarButton";

type ProfileRow = {
  name: string;
  email?: string;
  tier?: string;
  subscription?: string;
  usage?: CcUsage;
  login_expired_at?: number;
  setup_token?: { stored_at: number; expires_at: number };
  reserved_for?: string;
  pool_share_id?: string;
};

function ClaudeSwitchControl({
  profile,
  email,
  loginExpired,
  tokenLive,
  online,
  isRemote,
  switching,
  onSwitch,
}: {
  profile: string;
  email?: string;
  loginExpired: boolean;
  tokenLive: boolean;
  online?: boolean;
  isRemote?: boolean;
  switching: boolean;
  onSwitch: (profile: string, email?: string) => void;
}) {
  const blocked = machineSwitchBlock({
    isActive: false,
    online,
    isRemote,
    loginExpired,
    tokenLive,
    thisProfile: profile,
  });
  if (blocked?.block === "login_expired") {
    return (
      <span className="shrink-0 text-meta text-sol-text-dim" title={blocked.label}>
        sign in to switch
      </span>
    );
  }
  if (blocked) {
    return (
      <span className="shrink-0 cursor-default text-meta text-sol-text-dim" title={blocked.label}>
        switch →
      </span>
    );
  }
  return (
    <button
      type="button"
      onPointerDown={(ev) => ev.stopPropagation()}
      disabled={switching}
      onClick={() => onSwitch(profile, email)}
      title={`Switch this machine to "${profile}". Running sessions keep the account they started on.`}
      className="shrink-0 text-meta font-medium text-sol-cyan/70 hover:text-sol-cyan hover:underline disabled:opacity-40 disabled:pointer-events-none"
    >
      switch →
    </button>
  );
}

// The chip's visible slice: provider icon + a small meter of the worst limit
// window, filled and tinted by how close it is to full. The account name and
// exact percent live in the hover panel; the bar answers the one
// question the chip is for at a glance. It pulses once the window is pegged:
// that is the state that parks sessions, and the one the reader must not miss.
function ProviderSegment({
  icon,
  percent,
  tone,
  title,
}: {
  icon: ReactNode;
  percent: number | null;
  tone: string;
  title: string;
}) {
  const fill = percent == null ? 0 : Math.min(100, Math.max(0, percent));
  return (
    <span className="flex items-center gap-1.5" aria-label={title}>
      {icon}
      <span className="relative h-1 w-8 shrink-0 overflow-hidden rounded-full bg-sol-border/60">
        <span
          className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-500 ${fill >= 100 ? "animate-pulse" : ""}`}
          style={{ width: `${fill}%`, background: tone }}
        />
      </span>
    </span>
  );
}

function AccountChipEmpty({ onManage }: { onManage: () => void }) {
  return (
    <div className="relative hidden md:block">
      <TopbarChip onClick={onManage} title="Manage accounts by machine in Settings">
        <KeyRound className="h-3 w-3 shrink-0" />
        <span className="max-w-[88px] truncate">accounts</span>
      </TopbarChip>
    </div>
  );
}

export function AccountUsageChip() {
  const { data } = useSettingsData("accountProfiles");
  const localDeviceId = useLocalDeviceId(!!data);
  const router = useRouter();
  const now = useCoarseNow(30_000);
  // Hovering the chip expands the full usage panel DOWN from it. The panel is
  // a child of the same wrapper, so it stays open while the mouse is over it.
  // Closing goes through a short grace timer: a diagonal pointer path can
  // briefly exit the wrapper on its way into the panel, and an instant close
  // makes that read as a dropped hover.
  const [open, setOpen] = useState(false);
  useLiveSettings("accountProfiles", open);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerInside = useRef(false);
  const openNow = () => {
    pointerInside.current = true;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    setOpen(true);
  };
  // The chip shows ONE provider: the one backing the session you're viewing.
  // Sticky across selections that map to neither provider (other agent types,
  // nothing selected) so the chip doesn't blink to a default; the other
  // provider stays a popover away.
  const s = useTrackedStore([
    (st) => {
      const id = st.currentSessionId;
      return id ? planAgentType(st.conversations[id] ?? st.sessions[id]) : null;
    },
  ]);
  const currentId = s.currentSessionId;
  const currentAgentType = currentId ? planAgentType(s.conversations[currentId] ?? s.sessions[currentId]) : null;
  const lastShownProvider = useRef<"claude" | "codex" | null>(null);

  const resolved = resolveAccountChip({
    devices: data?.devices,
    localDeviceId,
    currentAgentType,
    lastShown: lastShownProvider.current,
    now,
  });
  const device = resolved?.device;
  // Hooks run unconditionally; the placeholder device is never flipped because
  // the panel (and its switches) only render once a real device exists.
  const recovery = useAccountRecoveryToggles(
    device ?? { auto_switch: false, auto_continue: undefined },
  );
  const t = useT();
  const [review, setReview] = useState<{ profile: string; email: string; from: string; device: string } | null>(null);
  const codexSwitch = useMachineAccountSwitch({
    deviceId: device?.device_id, activeEmail: device?.codex_accounts?.active_email, codex: true,
  });
  const sw = useMachineAccountSwitch({
    deviceId: device?.device_id,
    activeEmail: device?.active_email,
    launchProfile: device?.launch_profile,
  });
  const closeSoon = () => {
    pointerInside.current = false;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (pointerInside.current) return;
      setOpen(false);
      sw.clearOutcome();
    }, 160);
  };
  const profiles: ProfileRow[] = device?.profiles ?? [];
  const active = resolved?.active;
  const codexProfiles: ProfileRow[] = device?.codex_accounts?.profiles ?? [];
  const activeCodex = resolved?.activeCodex;
  if (!resolved || !device) return <AccountChipEmpty onManage={() => router.push("/settings/claude-accounts")} />;

  // Time-aware: a window whose reset has passed contributes 0, so a dormant
  // account's old 100% never keeps the chip pegged red.
  const worst = active ? worstUsagePercent(active.usage, now) : null;
  const codexWorst = activeCodex ? worstUsagePercent(activeCodex.usage, now) : null;
  const claudeTone = worst != null ? usageTone(worst) : "var(--sol-text-dim)";
  const codexTone = codexWorst != null ? usageTone(codexWorst) : "var(--sol-text-dim)";
  // The segment reads as: account name + worst LIMIT window. (The label used
  // to be the week's dominant model, which made "sol 0%" in the chip
  // contradict the popover's "SOL 100%" token-share row.)
  const codexLabel = activeCodex?.name ?? "codex";
  const claudeUsed = !!active && worst != null && worst > 0;
  const codexUsed =
    !!activeCodex && ((activeCodex.usage?.models?.length ?? 0) > 0 || (codexWorst ?? 0) > 0);
  const shown = resolved.shown;
  lastShownProvider.current = shown;
  // The chip border speaks for the shown provider.
  const tone = shown === "codex" ? codexTone : claudeTone;
  // Panel list: the ACTIVE accounts (the Claude and Codex login actually in
  // use) break out into their own section on top — that's the "what is on"
  // answer. Everything else groups by email below: the same login usually
  // exists on both providers, so one email header covers its Claude and
  // Codex rows.
  type AccountEntry = { provider: "claude" | "codex"; p: ProfileRow; isActive: boolean };
  const allEntries: AccountEntry[] = [
    ...profiles.map((p) => ({
      provider: "claude" as const,
      p,
      isActive: p === active,
    })),
    ...codexProfiles.map((p) => ({ provider: "codex" as const, p, isActive: p === activeCodex })),
  ];
  // Most room left first, inside a group and between groups: the top of the
  // "Available" list is then the account a switch would land on. A group's
  // rank is its roomiest account, since that is what switching to that email
  // buys. Rolled-window accounts score behind every measured one (headroomScore).
  const buildGroups = (entries: AccountEntry[]) => {
    const byEmail = new Map<string, AccountEntry[]>();
    for (const e of entries) {
      const key = e.p.email ?? e.p.name;
      byEmail.set(key, [...(byEmail.get(key) ?? []), e]);
    }
    const rank = (e: AccountEntry) => headroomScore(e.p.usage, now);
    return [...byEmail.entries()]
      .map(([email, list]) => {
        const sorted = [...list].sort((a, b) => rank(a) - rank(b));
        return { email, entries: sorted, score: rank(sorted[0]) };
      })
      .sort((a, b) => a.score - b.score);
  };
  const activeGroups = buildGroups(allEntries.filter((e) => e.isActive));
  const otherGroups = buildGroups(allEntries.filter((e) => !e.isActive));
  // The chip's bolt says whether this machine recovers on its own. Ask-first
  // counts: it acts, it just stops for approval first — and a proposal waiting
  // on the human is exactly what the chip should surface.
  const mode = recovery.recovery.mode;
  const autoOn = mode === "auto" || mode === "ask";
  const state = device.auto_switch_state;
  const proposal = device.codex_proposal;
  const awaitingApproval = !!proposal || state?.last_decision?.kind === "propose";
  // Only a re-check clears the stamp, so an old one keeps claiming "everything
  // is spent" after the windows rolled — read it against the clock.
  const exhausted = isExhaustionCurrent(state?.exhausted_at, [...profiles, ...codexProfiles], now);
  const handleSwitch = (profile: string, email?: string) => {
    setOpen(true);
    void sw.switchTo(profile, email);
  };
  const panelOpen = open;

  // One email group card, shared by both panel sections; the active section
  // gets the green treatment.
  const renderGroup = (g: { email: string; entries: AccountEntry[] }, activeGroup: boolean) => (
    <div
      key={g.email}
      className={`rounded-md border p-2 ${
        activeGroup ? "border-sol-green/30 bg-sol-green/[0.05]" : "border-sol-border/50"
      }`}
    >
      <div className="mb-1 flex items-center gap-1.5">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${activeGroup ? "bg-sol-green" : "bg-sol-border"}`}
        />
        <span className="min-w-0 truncate text-meta font-medium text-sol-text">{g.email}</span>
      </div>
      <div className="space-y-1.5">
        {g.entries.map((e, i) => (
          <div
            key={`${e.provider}:${e.p.name}`}
            className={i > 0 ? "border-t border-sol-border/40 pt-1.5" : undefined}
          >
            <div className="mb-1 flex items-center gap-1.5">
              <KeyRound
                className={`h-3 w-3 shrink-0 ${e.isActive ? "text-sol-cyan" : "text-sol-text-dim"}`}
              />
              {e.provider === "claude" ? (
                <span title="Claude" className="shrink-0 text-sol-orange">
                  <ClaudeIcon className="h-3 w-3" />
                </span>
              ) : (
                <span title="Codex" className="shrink-0 text-emerald-400">
                  <OpenAIIcon className="h-3 w-3" />
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-meta text-sol-text-dim">
                {profileLabel(e.p.name)}
                {(e.p.subscription ?? e.p.tier) ? ` · ${e.p.subscription ? planTypeLabel(e.p.subscription) : e.p.tier}` : ""}
              </span>
              {(e.provider === "claude" ? sw.switching === e.p.name : codexSwitch.switching === "codex:" + e.p.name) ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-meta font-medium text-sol-cyan">
                  <span className="h-2 w-2 animate-spin rounded-full border-2 border-sol-cyan/30 border-t-sol-cyan" aria-hidden />
                  switching…
                </span>
              ) : e.isActive ? (
                <span
                  className="shrink-0 text-meta font-medium text-sol-green"
                  title={
                    e.provider === "claude" && device.launch_profile === e.p.name && !device.fleet_store
                      ? "Sessions run on this account's minted token; the machine's own login is another account"
                      : undefined
                  }
                >
                  {e.provider === "claude" && device.launch_profile === e.p.name && !device.fleet_store ? "active · token" : "active"}
                </span>
              ) : e.provider === "claude" ? (
                <ClaudeSwitchControl
                  profile={e.p.name}
                  email={e.p.email}
                  loginExpired={!!e.p.login_expired_at}
                  tokenLive={profileHasSetupToken(e.p, now)}
                  online={device.online}
                  isRemote={device.is_remote}
                  switching={sw.switching !== null}
                  onSwitch={handleSwitch}
                />
              ) : device.codex_switchable !== false && device.online && e.p.email && !e.p.reserved_for && device.codex_accounts?.active_email && e.p.email !== device.codex_accounts.active_email ? (
                <button type="button" disabled={!!codexSwitch.switching}
                  data-codex-switch={e.p.name}
                  className="shrink-0 text-meta font-medium text-sol-cyan hover:underline disabled:opacity-50"
                  onClick={() => {
                    setOpen(false);
                    setReview({ profile: e.p.name, email: e.p.email!, from: device.codex_accounts!.active_email!, device: device.device_id });
                  }}>
                  {proposal?.profile === e.p.name ? t("Review switch") : t("Switch")}
                </button>
              ) : null}
            </div>
            {/* Status chips get their own wrapping line: the panel is too narrow to
                hold them beside the name, and each chip renders null when it has
                nothing to say, so the line collapses when all are absent. */}
            <div className="mb-1 flex flex-wrap items-center gap-1 empty:hidden">
              <LoginExpiredBadge profile={e.p} />
              <ReservedBadge profile={e.p} />
              {e.provider === "claude" && !!device.launch_profile && !e.isActive && profileIsCurrentLogin(e.p, device.active_email) && (
                <span
                  className="rounded bg-sol-bg-alt px-1 py-px text-meta text-sol-text-dim"
                  title="The machine's keychain login: what a `claude` typed in a terminal runs on"
                >
                  machine login
                </span>
              )}
              {e.provider === "claude" && device && (
                <ProfileSignInButton
                  device={device}
                  profile={e.p}
                  force={
                    sw.outcome?.kind === "error" &&
                    sw.outcome.profile === e.p.name &&
                    /sign in again/i.test(sw.outcome.message)
                  }
                />
              )}
              {e.provider === "claude" && <SetupTokenBadge profile={e.p} now={now} />}
              {e.provider === "claude" && device && <MintTokenButton device={device} profile={e.p} />}
            </div>
            <AccountUsageBars usage={e.p.usage} now={now} />
          </div>
        ))}
      </div>
    </div>
  );

  // The wrapper anchors the hover panel; leaving the whole area (chip +
  // panel) closes it. The panel offset is padding, not margin, so the gap
  // between chip and panel stays inside the hover area. data-flyout opts the
  // panel out of the titlebar drag region — without it, Electron eats the
  // pointer on the way in and the panel closes on hover (globals.css).
  return (
    // Focus and a press open it too, so the panel (switch account, recovery)
    // is reachable by keyboard and touch, not only by hovering.
    <div
      className="relative hidden md:block"
      onMouseEnter={openNow}
      onMouseLeave={closeSoon}
      onFocus={openNow}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) closeSoon(); }}
      onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); pointerInside.current = false; setOpen(false); } }}
    >
      <TopbarChip tone={tone} alert={tone !== "var(--sol-green)" && tone !== "var(--sol-text-dim)"} onClick={openNow} aria-haspopup="dialog" aria-expanded={panelOpen}>
        {shown === "claude" ? (
          <ProviderSegment
            icon={<ClaudeIcon className="h-3 w-3 shrink-0 text-sol-orange" />}
            percent={worst}
            tone={claudeTone}
            title={
              sw.switching
                ? machineSwitchPendingCopy(sw.phase, sw.label, device.label)
                : !claudeUsed
                  ? `Claude "${resolved.claudeLabel}" — no usage this week`
                  : `Claude "${resolved.claudeLabel}" — worst limit window at ${worst != null ? Math.round(worst) : "?"}%`
            }
          />
        ) : (
          <ProviderSegment
            icon={<OpenAIIcon className="h-3 w-3 shrink-0 text-emerald-400" />}
            percent={codexWorst}
            tone={codexTone}
            title={
              !codexUsed
                ? `Codex "${codexLabel}" — no usage this week`
                : `Codex "${codexLabel}" — worst limit window at ${codexWorst != null ? Math.round(codexWorst) : "?"}%`
            }
          />
        )}
        {/* An open ask says so in words, wherever the chip is: a coloured bolt
            is a state, and this is a question waiting on the person. */}
        {awaitingApproval && !sw.switching && (
          <span
            className="shrink-0 rounded bg-sol-yellow/15 px-1 text-meta font-semibold text-sol-yellow modern:rounded-control modern:bg-sol-yellow/10 modern:px-1.5 modern:font-medium"
            title={describeDecision(state?.last_decision) ?? "An account switch is waiting for your approval"}
          >
            switch?
          </span>
        )}
        {sw.switching ? (
          <span
            className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-current/30 border-t-current"
            style={{ color: tone }}
            aria-label={machineSwitchPendingCopy(sw.phase, sw.label, device.label)}
          />
        ) : autoOn ? (
          // Auto-switch on is the default and needs no mark at rest; the bolt
          // shows only when it carries news (a limit hit, a switch to approve).
          (exhausted || awaitingApproval) && (
            <Zap
              className="h-3 w-3"
              style={{ color: exhausted ? "var(--sol-red)" : "var(--sol-yellow)" }}
              aria-label={
                awaitingApproval
                  ? "An account switch is waiting for your approval"
                  : mode === "auto"
                    ? "Switches accounts automatically on a usage limit"
                    : "Asks before switching accounts on a usage limit"
              }
            />
          )
        ) : (
          active && (
            <ZapOff
              className="h-3 w-3 opacity-40"
              aria-label="Auto-switch off — open to re-enable"
            />
          )
        )}
      </TopbarChip>
      {review && review.device === device.device_id && review.from === device.codex_accounts?.active_email && (
        <SwitchReview ledger={{
          name: t("Switch Codex account"), subject: review.email, shift: null,
          figures: proposal?.profile === review.profile ? [{ value: String(proposal.count), label: t("Parked sessions") }] : [],
          rows: [
            { k: t("Current login"), v: review.from },
            { k: t("Applies to"), v: t("This machine and managed hosts") },
            { k: t("In progress"), v: t("Current turns finish first") },
            { k: t("Undo"), v: t("Switch back in this menu") },
          ],
          blocked: device.codex_switchable ? undefined : t("Waiting for machine update"),
          confirm: t("Switch Codex account"), keep: t("Cancel"),
        }} onClose={() => setReview(null)} onConfirm={() => {
          setReview(null);
          if (device.codex_switchable) void codexSwitch.switchTo(review.profile, review.email);
        }} />
      )}
      {panelOpen && (
        <div data-flyout className="absolute right-0 top-full z-50 pt-1.5">
          <div className="flex max-h-[calc(100dvh-4rem)] w-[320px] flex-col rounded-md border bg-popover text-popover-foreground shadow-md">
        <div className="shrink-0 border-b border-sol-border/60 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-sol-text">
            <KeyRound className="h-3.5 w-3.5 text-sol-cyan" />
            Model usage
            <span className="ml-auto font-normal text-meta text-sol-text-dim">{device.label}</span>
            <UsageRefreshButton device={device} />
          </div>
        </div>

        {(sw.switching || sw.outcome) && (
          <div
            className={`shrink-0 border-b px-3 py-2 text-meta leading-snug ${
              sw.outcome?.kind === "error"
                ? "border-sol-red/30 bg-sol-red/10 text-sol-red"
                : sw.outcome?.kind === "success"
                  ? "border-sol-green/30 bg-sol-green/10 text-sol-green"
                  : "border-sol-cyan/30 bg-sol-cyan/10 text-sol-cyan"
            }`}
          >
            {sw.switching ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 animate-spin rounded-full border-2 border-current/30 border-t-current" aria-hidden />
                <span className="min-w-0 flex-1">
                  {machineSwitchPendingCopy(sw.phase, sw.label, device.label)}
                </span>
              </span>
            ) : sw.outcome?.kind === "error" ? (
              sw.outcome.message
            ) : (
              <>
                Now using {sw.outcome?.profile}. Running sessions keep the account they started on.
              </>
            )}
          </div>
        )}

        <div className="max-h-[60rem] min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2">
          {activeGroups.length > 0 && (
            <>
              <div className="px-0.5 text-mark font-semibold uppercase tracking-wider text-sol-green">
                Active
              </div>
              {activeGroups.map((g) => renderGroup(g, true))}
            </>
          )}
          {otherGroups.length > 0 && (
            <>
              <div className="px-0.5 pt-1 text-mark font-semibold uppercase tracking-wider text-sol-text-dim">
                Available
              </div>
              <p className="px-0.5 text-meta leading-snug text-sol-text-dim">
                Switch changes the default login on this machine. Sessions already running keep the
                account they started on. An account whose login expired but holds a minted token
                switches on the token: sessions move, the machine's login stays.
              </p>
              {otherGroups.map((g) => renderGroup(g, false))}
            </>
          )}
          {profiles.length === 0 && (
            <div className="rounded-md border border-dashed border-sol-border/60 p-2">
              <div className="flex items-center gap-2 text-xs text-sol-text-dim">
                <KeyRound className="h-3 w-3 opacity-50" />
                No Claude account connected on this machine — run <span className="font-mono">/login</span> in
                Claude Code and it appears here.
              </div>
            </div>
          )}
          {codexProfiles.length === 0 && (
            <div className="rounded-md border border-dashed border-sol-border/60 p-2">
              <div className="flex items-center gap-2 text-xs text-sol-text-dim">
                <KeyRound className="h-3 w-3 opacity-50" />
                Codex not detected on this machine — sign in with the Codex CLI and its usage appears here.
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-sol-border/60 px-3 py-2.5">
          {/* The person's mode, shown even when the current login isn't a
              saved profile, so it is always reachable from here. */}
          <div className="flex items-center gap-2 px-2">
            <Zap className={`h-3.5 w-3.5 ${recovery.recovery.mode === "off" ? "text-sol-text-dim" : "text-sol-cyan"}`} />
            <div className="text-xs font-medium text-sol-text">When a session stops on its own</div>
          </div>
          <div className="mt-1">
            <RecoveryModeSelect control={recovery.recovery} compact />
          </div>
          {recovery.recovery.mode === "auto" && exhausted && (
            <div className="mt-1.5 rounded bg-sol-red/10 px-2 py-1 text-meta text-sol-red">
              {exhaustionBannerCopy([...profiles, ...codexProfiles], now)}
            </div>
          )}
          {!exhausted && state?.last_decision && (
            <RecoveryDecisionNote decision={state.last_decision} now={now} className="mt-1.5 px-2" />
          )}
          {!exhausted && !state?.last_decision && state?.last_action && state.last_action_at && (
            <div className="mt-1.5 px-2 text-meta text-sol-text-dim">
              Last action: {describeLastAction(state.last_action, profiles)}{" "}
              {formatAgo(now - state.last_action_at)}
            </div>
          )}
          <button
            onClick={() => {
              setOpen(false);
              router.push("/settings/claude-accounts");
            }}
            className="mt-2 text-meta text-sol-cyan hover:underline"
          >
            Manage accounts →
          </button>
        </div>
          </div>
        </div>
      )}
    </div>
  );
}
