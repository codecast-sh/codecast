import { useLiveSettings, useSettingsData } from "../../../hooks/useSyncSettings";
"use client";

import { copyToClipboard } from "../../../lib/utils";
// First-class management of Claude Code accounts. Saved logins are
// device-local and execute daemon-side; secrets never leave the machine.
// Enrolling an account needs one /login in a terminal; from then on every
// saved login carries sessions through its own credential store. A browser
// opens again only when a person asks for it here: "sign in again" on a dead
// login, or "mint token" for a fixed one-year token (MintTokenDialog).

import { useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import {
  exhaustionBannerCopy,
  isExhaustionCurrent,
  isValidProfileName,
  profileHasToken,
  profileNeedsSignIn,
  type CcUsage,
} from "@codecast/convex/convex/ccAccountsShared";
import { AppLoader } from "../../../components/AppLoader";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { SettingsBadge, SettingsPanel, SettingsSection, type SettingsBadgeTone } from "../../../components/settings/ui";
import { toast } from "sonner";
import { Check, Copy, KeyRound, Laptop, Pin, Trash2, Zap } from "lucide-react";
import {
  AccountUsageBars,
  LoginExpiredBadge,
  ReservedBadge,
  ProfileSignInButton,
  UsageRefreshButton,
  type ProfileLoginFlow,
} from "../../../components/AccountUsageMeter";
import { MintTokenButton, SetupTokenBadge, type MintFlow } from "../../../components/MintTokenDialog";
import { isFleetProfile, profileHasSetupToken } from "@codecast/convex/convex/ccAccountsShared";
import { describeLastAction, formatAgo, planTypeLabel, profileLabel, rankByHeadroom, type RecoveryDecision } from "@codecast/shared/contracts";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useAccountRecoveryToggles } from "../../../hooks/useAccountRecoveryToggles";
import { RecoveryModeSelect, RecoveryDecisionNote } from "../../../components/RecoveryModeSelect";
import { useMachineAccountSwitch } from "../../../hooks/useMachineAccountSwitch";
import { machineSwitchBlock, profileIsCurrentLogin } from "../../../lib/machineAccountSwitch";
import { AccountPoolPill } from "../../../components/settings/AccountPoolPill";
import { AccountMachineGrid } from "../../../components/settings/AccountMachineGrid";
import { useAccountPool, useSyncAccountPool } from "../../../hooks/useSyncAccountPool";
import { modernButton, modernPill } from "../../../components/ui/modernLook";

type DeviceAccounts = {
  device_id: string;
  // The profile sessions launch on after a token switch (its saved login is
  // dead, its minted token carries the fleet); absent = the keychain login.
  launch_profile?: string;
  // Sessions run on the fleet store, which carries launch_profile.
  fleet_store?: boolean;
  label: string;
  is_remote: boolean;
  /** Absent on servers that predate the field — those only return online devices. */
  online?: boolean;
  active_email?: string;
  profiles: Array<{
    name: string;
    email?: string;
    tier?: string;
    subscription?: string;
    usage?: CcUsage;
    token?: { stored_at: number; expires_at: number };
    setup_token?: { stored_at: number; expires_at: number };
    login_expired_at?: number;
    reserved_for?: string;
    // A teammate's account from the team's pool (accountPool.ts).
    pool_share_id?: string;
  }>;
  auto_switch: boolean;
  /** Absent on servers that predate the field — treated as on. */
  auto_continue?: boolean;
  auto_switch_state?: {
    last_action_at?: number;
    last_action?: string;
    exhausted_at?: number;
    last_decision?: RecoveryDecision;
    codex_decision?: RecoveryDecision;
  };
  login_flow?: ProfileLoginFlow | null;
  mint_flow?: MintFlow | null;
  provider_key_pubkey?: string;
};

function sessionsBadge(
  p: { token?: { expires_at: number }; setup_token?: { expires_at: number }; login_expired_at?: number },
  now: number,
): { label: string; tone: SettingsBadgeTone; title: string } | null {
  // A live minted token outranks the store at launch: its own badge says so.
  if (p.setup_token && p.setup_token.expires_at > now) return null;
  if (!p.token || p.login_expired_at) return null;
  if (p.token.expires_at <= now) {
    return {
      label: "grant lifetime over",
      tone: "red",
      title: "This saved login's refresh lifetime has run out — sign into it again and sessions can use it",
    };
  }
  return {
    label: "sessions",
    tone: "violet",
    title: "This account has its own credential store on the machine; sessions can be pinned to it without changing the current login",
  };
}

function planLabel(p: { tier?: string; subscription?: string }): string | null {
  if (!p.subscription) return null;
  const base = planTypeLabel(p.subscription);
  if (p.tier?.includes("20x")) return `${base} 20x`;
  if (p.tier?.includes("5x")) return `${base} 5x`;
  return base;
}

function CopyableCommand({ cmd }: { cmd: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => {
        copyToClipboard(cmd).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className={`inline-flex items-center gap-1.5 rounded bg-sol-bg-alt px-2 py-1 font-mono text-meta text-sol-text hover:bg-sol-bg-alt/70 transition-colors ${modernButton({ variant: "secondary", size: "sm" }, "modern:font-mono modern:font-normal")}`}
      title="Copy command"
    >
      {cmd}
      {copied ? <Check className="h-3 w-3 text-sol-green" /> : <Copy className="h-3 w-3 text-sol-text-dim" />}
    </button>
  );
}

function SaveCurrentForm({ device, suggestedName }: { device: DeviceAccounts; suggestedName: string }) {
  const saveProfile = useMutation(api.accountSwitch.saveAccountProfile);
  const [name, setName] = useState(suggestedName);
  const [busy, setBusy] = useState(false);

  const handleSave = async () => {
    if (!isValidProfileName(name)) {
      toast.error("Profile names: letters/digits/dot/dash/underscore");
      return;
    }
    setBusy(true);
    try {
      await saveProfile({ name, device_id: device.device_id });
      toast.success(`Saving "${name}" — it appears below in a few seconds`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  // Prominent: an unsaved login is the one state that needs the user's
  // attention here. Normally transient — the daemon auto-saves new logins on
  // its next heartbeat — so when this persists, the manual save IS the path.
  return (
    <div className="bg-sol-yellow/[0.06] px-4 py-3 sm:px-5">
      <div className="text-xs font-medium text-sol-text">
        New login: <span className="text-sol-yellow">{device.active_email}</span> isn't saved as a profile yet
      </div>
      <p className="mt-1 text-meta leading-relaxed text-sol-text-dim">
        The daemon saves new logins automatically within ~30 seconds. Save it now to pick the
        name yourself — either way you'll be able to switch back to it later.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleSave(); }}
          placeholder="profile name"
          className="h-7 w-36 text-xs bg-sol-bg border-sol-border text-sol-text placeholder:text-sol-text-dim"
        />
        <Button size="sm" variant="outline" disabled={busy || !name} onClick={handleSave} className="h-7 text-xs">
          {busy ? "Saving…" : "Save as profile"}
        </Button>
      </div>
    </div>
  );
}

function SessionAccountsStatus({ device }: { device: DeviceAccounts }) {
  const now = useCoarseNow(30_000);
  const needSignIn = device.profiles.filter((p) => profileNeedsSignIn(p, now));
  const ready = device.profiles.filter((p) => profileHasToken(p, now) && !profileNeedsSignIn(p, now));
  const total = device.profiles.length;

  return (
    <>
      <div className="flex items-center gap-2.5 px-4 py-3 sm:px-5">
        <Pin className="h-4 w-4 shrink-0 text-sol-violet" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-sol-text">Sessions on saved accounts</div>
          <p className="mt-0.5 text-meta leading-relaxed text-sol-text-dim">
            Every saved login gets its own credential store on this machine, so a session can run on
            any saved account while the current login stays put. When a blocked session switches
            accounts, codecast restarts only its Claude Code process on the new account; the
            conversation stays intact and other sessions keep running. Stores are filled and renewed
            automatically; nothing here opens a browser on its own. Prefer a fixed one-year token for
            an account? &quot;mint token&quot; on its row walks you through the browser sign-in and
            explains the trade.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-3 pl-[42px] text-meta text-sol-text-dim sm:px-5 sm:pl-[46px]">
        <span>
          {ready.length} of {total} saved account{total === 1 ? "" : "s"} can carry sessions.
        </span>
        {needSignIn.length > 0 && (
          <span className="text-amber-500 modern:text-sol-amber">
            {needSignIn.length === 1
              ? `${needSignIn[0].email ?? needSignIn[0].name} needs you to sign in again.`
              : `${needSignIn.length} accounts need you to sign in again.`}
          </span>
        )}
      </div>
    </>
  );
}

// The person's one recovery mode, above the machines it applies to. Before
// they pick one, each machine row still carries its own legacy flags; the
// freshest local machine's stand in for the choice.
function RecoverySection({ devices }: { devices: DeviceAccounts[] }) {
  const local = devices.filter((d) => !d.is_remote);
  const device = local.find((d) => d.online !== false) ?? local[0];
  const { recovery } = useAccountRecoveryToggles(device ?? { auto_switch: false });
  if (!device) return null;
  return (
    <SettingsSection title="When a session stops on its own" icon={Zap} padded>
      <p className="text-meta leading-relaxed text-sol-text-dim">
        A usage limit, an API error or a crash can stop a session mid-turn. This applies to every
        machine you run. Changing accounts moves every session on that machine; subagent workers
        are never continued.
      </p>
      <div className="mt-2">
        <RecoveryModeSelect control={recovery} />
      </div>
    </SettingsSection>
  );
}

// What recovery last did on one machine: its accounts ran out, or the last
// switch it made and why.
function RecoveryStatus({ device }: { device: DeviceAccounts }) {
  const now = useCoarseNow(30_000);
  const state = device.auto_switch_state;
  // Time-aware: the stamp is only cleared by a re-check that may never run, so
  // past the session window it needs a still-pegged account to stand on.
  const exhausted = isExhaustionCurrent(state?.exhausted_at, device.profiles, now);

  return (
    <>
      {device.auto_switch && exhausted && (
        <div className="bg-sol-red/10 px-4 py-2 text-meta text-sol-red sm:px-5">
          {exhaustionBannerCopy(device.profiles, now)}
        </div>
      )}
      {!exhausted && state?.last_decision && (
        <div className="px-4 py-2 sm:px-5">
          <RecoveryDecisionNote decision={state.last_decision} now={now} />
        </div>
      )}
      {state?.codex_decision && (
        <div className="px-4 py-2 sm:px-5">
          <RecoveryDecisionNote decision={state.codex_decision} provider="codex" now={now} />
        </div>
      )}
      {!exhausted && !state?.last_decision && !state?.codex_decision && state?.last_action && state.last_action_at && (
        <div className="px-4 py-2 text-meta text-sol-text-dim sm:px-5">
          Last action: {describeLastAction(state.last_action, device.profiles)}{" "}
          {formatAgo(now - state.last_action_at)}.
        </div>
      )}
    </>
  );
}

function DeviceAccountsSection({ device }: { device: DeviceAccounts }) {
  const removeProfile = useMutation(api.accountSwitch.removeAccountProfile);
  const pool = useAccountPool();
  const now = useCoarseNow(30_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const fleet = { activeEmail: device.active_email, launchProfile: device.launch_profile };
  const sw = useMachineAccountSwitch({ deviceId: device.device_id, ...fleet });

  const online = device.online !== false;
  const activeProfile = device.profiles.find((p) => profileIsCurrentLogin(p, device.active_email));
  // Most room left first, so the top of the list is what a switch would pick —
  // except the current login, which stays pinned above it: the reader needs to
  // see what is on now beside what comes next.
  const ranked = rankByHeadroom(device.profiles, now);
  const orderedProfiles = [
    ...ranked.filter((p) => isFleetProfile(p, device, now)),
    ...ranked.filter((p) => !isFleetProfile(p, device, now)),
  ];
  // Suggest the email's local part as the profile name (claude2@almostcandid.com -> claude2).
  const suggested = (device.active_email?.split("@")[0] ?? "work").toLowerCase();
  const rowBusy = busy ?? sw.switching;

  const handleRemove = async (profile: string) => {
    setBusy(profile);
    try {
      // The mutation eagerly drops the row from the device's reported
      // inventory (instant here); the daemon deletes the keychain snapshot
      // behind it, and its next heartbeat confirms — or resurrects the row
      // if the deletion failed.
      await removeProfile({ name: profile, device_id: device.device_id });
      toast.success(`Removed "${profile}"`, { description: "Log into that account again anytime to re-add it." });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Remove failed");
    } finally {
      setBusy(null);
      setConfirmRemove(null);
    }
  };

  return (
    <SettingsSection
      title={device.label}
      icon={Laptop}
      actions={
        <>
          {device.is_remote && (
            <span className={`px-1.5 py-0.5 rounded text-meta bg-sol-violet/10 text-sol-violet ${modernPill({ tone: "violet" })}`}>
              remote — mirrors the primary's account
            </span>
          )}
          <span className="inline-flex items-center gap-1.5 text-meta text-sol-text-dim">
            <span className={`h-1.5 w-1.5 rounded-full ${online ? "bg-sol-green" : "bg-sol-border"}`} />
            {online ? "online" : "offline"}
          </span>
          {!device.is_remote && <UsageRefreshButton device={device} />}
        </>
      }
    >
      {!online && (
        <p className="px-4 py-2.5 text-meta leading-relaxed text-sol-text-dim sm:px-5">
          The daemon on this machine isn't reporting right now (<CopyableCommand cmd="cast restart" /> brings
          it back). Account switching needs it.
        </p>
      )}

      {!device.is_remote && <RecoveryStatus device={device} />}

      {orderedProfiles.map((p) => {
          // The lit row is the account sessions run on: the launch profile
          // after a token switch, else the keychain login.
          const isActive = isFleetProfile(p, device, now);
          const viaToken = isActive && !!device.launch_profile && !device.fleet_store;
          const keychainLoginAside = !!device.launch_profile && !isActive && profileIsCurrentLogin(p, device.active_email);
          const onFleetStore = isActive && !!device.fleet_store;
          const plan = planLabel(p);
          // A pool copy is a teammate's: no sign-in, token or remove of its own.
          const pooledFrom = p.pool_share_id ? pool.find((r) => r._id === p.pool_share_id)?.contributor_name ?? "a teammate" : null;
          return (
            <div
              key={p.name}
              className={`px-4 py-2.5 sm:px-5 ${isActive ? "bg-sol-green/[0.05]" : ""}`}
            >
              {/* Two lines: who the account is and the one thing to do with
                  it (it is active, switch to it, remove it), then its
                  states and the secondary actions, wrapping under the name.
                  On one line they ran past the card, which clips. */}
              <div className="flex items-center gap-2.5">
                <span className={`h-2 w-2 shrink-0 rounded-full ${isActive ? "bg-sol-green" : "bg-sol-border"}`} />
                <span className="min-w-0 truncate text-sm font-medium text-sol-text" title={profileLabel(p.name)}>{profileLabel(p.name)}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-sol-text-muted" title={p.email}>{p.email}</span>
                {sw.switching === p.name ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-meta font-medium text-sol-cyan">
                    <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-sol-cyan/30 border-t-sol-cyan" aria-hidden />
                    Switching…
                  </span>
                ) : isActive ? (
                  <span className="shrink-0 text-meta font-medium text-sol-green">active</span>
                ) : confirmRemove === p.name ? (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    <span className="text-meta text-sol-text-dim">Forget this saved login?</span>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={rowBusy !== null}
                      onClick={() => handleRemove(p.name)}
                      className="h-6 px-2 text-meta"
                    >
                      {busy === p.name ? "Removing…" : "Remove"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={rowBusy !== null}
                      onClick={() => setConfirmRemove(null)}
                      className="h-6 px-2 text-meta"
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <>
                    {(() => {
                      const tokenSwitch = !!p.login_expired_at && profileHasSetupToken(p, now);
                      const blocked = machineSwitchBlock({
                        isActive: false,
                        online,
                        isRemote: device.is_remote,
                        loginExpired: !!p.login_expired_at,
                        tokenLive: profileHasSetupToken(p, now),
                        thisProfile: p.name,
                      });
                      if (blocked?.block === "login_expired") return null;
                      return (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!!blocked || sw.switching !== null}
                          onClick={() => void sw.switchTo(p.name, p.email)}
                          title={
                            blocked?.label ??
                            (tokenSwitch
                              ? `Move this machine's sessions to "${profileLabel(p.name)}" on its minted token. The saved login stays expired and the machine's own login stays put; running sessions keep the account they started on.`
                              : `Switch this machine to "${profileLabel(p.name)}". Running sessions keep the account they started on.`)
                          }
                          className="h-6 shrink-0 px-2 text-meta"
                        >
                          Switch
                        </Button>
                      );
                    })()}
                    {!pooledFrom && <button
                      onClick={() => setConfirmRemove(p.name)}
                      disabled={rowBusy !== null || !online}
                      aria-label="Remove this profile from the machine"
                      title="Remove this profile from the machine"
                      className="shrink-0 rounded p-1 text-sol-text-dim transition-colors hover:bg-sol-red/10 hover:text-sol-red"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>}
                  </>
                )}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-[18px] empty:hidden">
                {pooledFrom && (
                  <SettingsBadge tone="cyan" data-pool-from>
                    from {pooledFrom}
                  </SettingsBadge>
                )}
                {plan && <SettingsBadge tone="cyan">{plan}</SettingsBadge>}
                {viaToken && (
                  <SettingsBadge
                    tone="green"
                    title="Sessions codecast starts or resumes run on this account's minted token. The machine's own login is another account until you sign in again here."
                  >
                    sessions run here · token
                  </SettingsBadge>
                )}
                {onFleetStore && (
                  <SettingsBadge
                    tone="green"
                    title="Every session codecast runs reads this account from one shared store. A switch moves running sessions within about 30 seconds, without restarting them."
                  >
                    sessions run here
                  </SettingsBadge>
                )}
                {keychainLoginAside && (
                  <SettingsBadge
                    tone="neutral"
                    title="This is the machine's keychain login: what a `claude` typed in a terminal runs on. Codecast sessions run on the account marked above."
                  >
                    machine login
                  </SettingsBadge>
                )}
                <LoginExpiredBadge profile={p} />
                <ReservedBadge profile={p} />
                {!pooledFrom && (
                  <>
                    <ProfileSignInButton
                      device={device}
                      profile={p}
                      force={
                        sw.outcome?.kind === "error" &&
                        sw.outcome.profile === p.name &&
                        /sign in again/i.test(sw.outcome.message)
                      }
                    />
                    <SetupTokenBadge profile={p} now={now} />
                    <MintTokenButton device={device} profile={p} />
                    {!device.is_remote && p.email && profileHasSetupToken(p, now) && (
                      <AccountPoolPill deviceId={device.device_id} email={p.email} />
                    )}
                  </>
                )}
                {(() => {
                  const badge = sessionsBadge(p, now);
                  return badge ? (
                    <SettingsBadge tone={badge.tone} title={badge.title}>
                      {badge.label}
                    </SettingsBadge>
                  ) : null;
                })()}
              </div>
              {sw.outcome?.kind === "error" && sw.outcome.profile === p.name && (
                <div className="mt-1.5 pl-[18px] text-meta text-sol-red">{sw.outcome.message}</div>
              )}
              {sw.outcome?.kind === "success" && sw.outcome.profile === p.name && (
                <div className="mt-1.5 pl-[18px] text-meta text-sol-green">
                  Now using {profileLabel(p.name)}. Running sessions keep the account they started on.
                </div>
              )}
              <div className="mt-2 pl-[18px]">
                <AccountUsageBars usage={p.usage} now={now} />
              </div>
            </div>
          );
        })}
      {device.profiles.length === 0 && (
        <div className="px-4 py-3 text-xs text-sol-text-dim sm:px-5">
          No saved profiles on this machine yet.
        </div>
      )}

      {!device.is_remote && <SessionAccountsStatus device={device} />}

      {!device.is_remote && online && device.active_email && !activeProfile && (
        <SaveCurrentForm device={device} suggestedName={suggested} />
      )}
      {!device.is_remote && activeProfile && (
        <div className="px-4 py-2 text-meta text-sol-text-dim sm:px-5">
          Currently logged in as <span className="text-sol-text">{device.active_email}</span> (saved as "{profileLabel(activeProfile.name)}").
        </div>
      )}
    </SettingsSection>
  );
}

export default function ClaudeAccountsSettings() {
  useLiveSettings("accountProfiles");
  const { data } = useSettingsData("accountProfiles");
  useSyncAccountPool();

  return (
    <SettingsPanel>
      <p className="px-1 text-sm text-sol-text-muted leading-relaxed">
        Each Claude account you log into is saved as a profile automatically. New sessions run on the
        current account, while running sessions keep the account they started with. Switching
        changes the default without interrupting them. When sessions are parked on a usage limit,
        "switch &amp; continue" restarts only those Claude Code processes on the selected account
        and resumes the same conversations.
      </p>

      {data === undefined && (
        <AppLoader className="min-h-0 bg-transparent py-12" size={28} />
      )}

      {data && data.devices.length === 0 && (
        <SettingsSection title="Devices" icon={Laptop} padded>
          <div className="text-sm font-medium text-sol-text">No daemon is reporting accounts yet</div>
          <p className="mt-1 text-xs text-sol-text-muted leading-relaxed">
            Account profiles are reported by the codecast daemon on each machine. Make sure the daemon is
            running (<CopyableCommand cmd="cast restart" />) and up to date (<CopyableCommand cmd="cast update" />), then save your current login:
          </p>
          <div className="mt-2"><CopyableCommand cmd="cast accounts save <name>" /></div>
        </SettingsSection>
      )}

      {data && data.devices.length > 0 && <AccountMachineGrid accounts={data.devices} />}
      {data && <RecoverySection devices={data.devices} />}

      {data?.devices.map((d) => (
        <DeviceAccountsSection key={d.device_id} device={d} />
      ))}

      <SettingsSection title="Add another account" icon={KeyRound} padded>
        <ol className="space-y-2 text-xs text-sol-text-muted leading-relaxed list-decimal list-inside">
          <li>
            In any terminal on that machine, run <CopyableCommand cmd="claude /login" /> and pick the other
            account — this is the only time the browser is involved, ever.
          </li>
          <li>
            That's it — the daemon saves the new login as a profile automatically and it appears here
            within ~30 seconds. To pick the profile name yourself, run{" "}
            <CopyableCommand cmd="cast accounts save <name>" /> instead.
          </li>
          <li>
            Switch between saved accounts from here, the inbox banner, or{" "}
            <CopyableCommand cmd="cast accounts use <name>" /> any time.
          </li>
        </ol>
        <p className="mt-2 text-meta text-sol-text-dim">
          Profiles are stored in the machine's keychain; tokens never leave it. Saved logins are renewed
          automatically. If one stops working, its row shows &quot;sign in again&quot;: that opens the
          browser once, for that account only, and the current login stays as it is. A minted token
          (&quot;mint token&quot; on the row) is the fixed alternative: it needs no renewal and works even
          when the saved login has expired, at the cost of a yearly re-mint in the browser.
        </p>
      </SettingsSection>
    </SettingsPanel>
  );
}
