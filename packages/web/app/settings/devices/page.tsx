"use client";

import { compareMachineChips, listedDeviceNames, machinePools, routableMember, type MachinePool } from "@codecast/shared/contracts";
import { useT } from "../../../hooks/useI18n";
import { copyToClipboard } from "../../../lib/utils";
import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import { Archive, ArrowRightLeft, ChevronRight, Cloud, Hourglass, MonitorSmartphone, Terminal, TriangleAlert } from "lucide-react";
import { RemoteMachineSetup } from "../../../components/settings/RemoteMachineSetup";
import { useInboxStore } from "../../../store/inboxStore";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { SettingsLinkRow, SettingsPanel, SettingsSection } from "../../../components/settings/ui";
import { useDevices, deviceDisplayName, deviceKindLabel, deviceWakesOnUse, relativeSeen, DeviceDot, DeviceIcon, type Device } from "../../../components/DeviceBadge";
import { TEAM_COLORS, TEAM_ICONS, TeamIcon, colorBgClassMap, iconLabelMap } from "../../../components/TeamIcon";
import { cn } from "../../../lib/utils";
import { ConfirmButton } from "../../../components/integrations/parts";
import { canRemoveMachine, splitStaleMachines } from "../../../lib/staleMachines";
import { describeDeviceFreeze } from "../../../lib/daemonHealthCopy";
import { machineAttention, repoBase } from "../../../lib/machineAttention";
import { DeviceOpencodeLine } from "../../../components/settings/DeviceOpencodeLine";
import { GhWatchCard } from "../../../components/settings/GhWatchCard";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useSettingsData } from "../../../hooks/useSyncSettings";
import { Bot, Users } from "lucide-react";
import { DeviceShareControl } from "../../../components/settings/DeviceShareControl";
import { DeviceReservationControl } from "../../../components/settings/DeviceReservationControl";
import { LeavingLogins } from "../../../components/settings/LeavingLogins";
import { DevicePoolControl, PoolTeamControl } from "../../../components/settings/MachinePoolControls";
import { ManagedDevicePill } from "../../../components/settings/ManagedDevicePill";
import { useSharedWithLabel } from "../../../hooks/useDeviceSharing";
import { AgentProfileLooks, ClaudeProfileLooks } from "../../../components/settings/ClaudeProfileLooks";
import { CloudHostPanel } from "../../../components/settings/CloudHostPanel";
import { CloudAutoscale } from "../../../components/settings/CloudAutoscale";
import { TeamMachineCard } from "../../../components/settings/TeamMachineCard";
import { MachineTailnet } from "../../../components/settings/MachineTailnet";
import { MachineWaitingSessions } from "../../../components/settings/MachineWaitingSessions";
import { useMachineWaits } from "../../../hooks/useMachineWaits";
import { waitingFirst } from "../../../lib/machineWait";
import { useSyncTeamMachines } from "../../../hooks/useSyncTeamMachines";
import { checkoutMeasured, syncHoldOf } from "@codecast/shared/contracts";

type RepoPlane = NonNullable<Device["git_plane"]>[number];

// Every state carries a text label so health is never conveyed by the dot's
// color alone.
function repoTone(r: RepoPlane): { dot: string; label: string; labelClass: string } {
  if (r.needs_access) return { dot: "bg-sol-yellow", label: "needs access", labelClass: "text-sol-yellow" };
  if (!r.origin_ok) return { dot: "bg-sol-red", label: "no usable origin", labelClass: "text-sol-red" };
  if (r.fetch_ok === false) return { dot: "bg-sol-red", label: "fetch failing", labelClass: "text-sol-red" };
  return { dot: "bg-sol-green", label: "ok", labelClass: "text-sol-text-dim" };
}

/** One repo's git health on a device: dot, name, branch, drift, identity. */
function RepoPlaneRow({ r }: { r: RepoPlane }) {
  const tone = repoTone(r);
  return (
    <li className="flex items-center gap-2 text-meta min-w-0">
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone.dot}`} />
      <span className="font-mono text-sol-text-secondary truncate">{repoBase(r.root)}</span>
      {r.branch && <span className="modern:font-mono text-sol-text-dim truncate">{r.branch}</span>}
      {(r.ahead ?? 0) > 0 && <span className="text-sol-cyan shrink-0">↑{r.ahead}</span>}
      {(r.behind ?? 0) > 0 && <span className="text-sol-orange shrink-0">↓{r.behind}</span>}
      {r.identity === "device" && (
        <span className="px-1 py-px rounded bg-sol-violet/10 text-sol-violet shrink-0">
          device key
        </span>
      )}
      <span className={`${tone.labelClass} shrink-0`}>{tone.label}</span>
      {r.repaired_from && <span className="text-sol-text-dim shrink-0" title={`origin was ${r.repaired_from}`}>origin repaired</span>}
    </li>
  );
}

/**
 * The grant-access flow, productized: when a device cannot fetch a repo for
 * lack of credentials, its daemon mints a keypair and heartbeats the PUBLIC
 * half; this card shows it with copy-paste guidance. Recovery needs no further
 * action — the daemon retries on its cadence and the rows above turn green.
 */
function GrantAccessCard({ d, blocked }: { d: Device; blocked: RepoPlane[] }) {
  const [copied, setCopied] = useState(false);
  if (!blocked.length) return null;
  const repoNames = blocked.map((r) => repoBase(r.root)).join(", ");
  return (
    <div className="mt-2 rounded-md bg-sol-yellow/[0.07] p-3 space-y-2">
      <div className="text-meta text-sol-yellow font-medium">
        This machine needs access to {repoNames}
      </div>
      {d.git_pubkey ? (
        <>
          <p className="text-meta text-sol-text-muted">
            Recommended: add its key as the repo&apos;s <strong>deploy key with write access</strong>{" "}
            (GitHub&apos;s default is read-only, which fetches but cannot push) — that grants just
            that repo. The alternative is your account&apos;s{" "}
            <a href="https://github.com/settings/ssh/new" target="_blank" rel="noreferrer" className="text-sol-blue hover:underline">
              SSH keys
            </a>{" "}
            (broad access — every repo you can reach). A key already registered elsewhere on GitHub
            must be removed there first: one key, one place. It starts working within minutes;
            nothing else to run.
          </p>
          <div className="flex items-start gap-2">
            <code className="flex-1 text-meta font-mono text-sol-text-secondary bg-sol-bg-alt rounded px-2 py-1.5 break-all select-all">
              {d.git_pubkey}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 h-7 px-2 text-meta"
              onClick={() => {
                void copyToClipboard(d.git_pubkey!);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </>
      ) : (
        <p className="text-meta text-sol-text-muted">
          Its remotes need credentials this machine doesn&apos;t have (an https remote wants a
          token, or the machine can&apos;t mint an SSH key). Sign in to git on that machine, or
          switch the repo&apos;s origin to an SSH URL so a device key can be granted here.
        </p>
      )}
    </div>
  );
}

type AppearanceDevice = Pick<Device, "device_id" | "label" | "platform"> & {
  is_remote?: boolean;
  display_name?: string | null;
  icon?: string | null;
  icon_color?: string | null;
  hostname?: string | null;
  cloud_host?: Device["cloud_host"];
};

/** Name and icon for a machine. Saved on blur, like the SSH host. An empty
 *  name returns to the automatic one; no icon keeps the platform glyph. */
function DeviceAppearance({
  d,
  ownerUserId,
  readOnly,
}: {
  d: AppearanceDevice;
  ownerUserId?: string;
  readOnly?: boolean;
}) {
  const setDeviceAppearance = useInboxStore((s) => s.setDeviceAppearance);
  const storedName = d.display_name ?? "";
  // The row is the store's (the roster, or the agent box list): a pick paints
  // it at once and the server's echo lands on the same row.
  const chosenIcon = d.icon ?? "";
  const chosenColor = d.icon_color ?? "";
  const [value, setValue] = useState(storedName);
  const [committed, setCommitted] = useState(storedName);
  if (storedName !== committed && value === committed) {
    setCommitted(storedName);
    setValue(storedName);
  }
  const automatic = deviceDisplayName({ ...d, display_name: null });
  const dirty = value.trim() !== committed;

  const saveName = () => {
    if (!dirty || readOnly) return;
    const next = value.replace(/\s+/g, " ").trim();
    setCommitted(next);
    setValue(next);
    setDeviceAppearance(d.device_id, { display_name: next }, ownerUserId);
  };

  const saveIcon = (nextIcon: string, color?: string) => {
    if (readOnly) return;
    setDeviceAppearance(d.device_id, { icon: nextIcon, ...(color !== undefined ? { icon_color: color } : {}) }, ownerUserId);
  };

  return (
    <div className="mt-3">
      <label className="block text-meta text-sol-text-muted" htmlFor={`name-${d.device_id}`}>
        Name
      </label>
      <div className="mt-1 flex items-center gap-2">
        <Input
          id={`name-${d.device_id}`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveName();
            if (e.key === "Escape") setValue(committed);
          }}
          placeholder={automatic}
          disabled={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-7 flex-1 min-w-0 px-2 text-meta bg-transparent border-sol-border"
        />
        {dirty && (
          <Button size="sm" onClick={saveName} variant="cyan" className="h-7">
            Save
          </Button>
        )}
      </div>
      <div role="radiogroup" aria-label="Icon" className="mt-2 flex flex-wrap gap-1">
        <button
          type="button"
          role="radio"
          aria-checked={!chosenIcon}
          aria-label="Platform icon"
          disabled={readOnly}
          onClick={() => saveIcon("")}
          className={cn("rounded-md p-1.5", !chosenIcon ? "bg-sol-bg-alt ring-1 ring-sol-border" : "hover:bg-sol-bg-alt", readOnly && "opacity-50")}
        >
          <DeviceIcon d={{ ...d, icon: null }} className="h-4 w-4 text-sol-text-muted" />
        </button>
        {TEAM_ICONS.map((icon) => {
          const selected = chosenIcon === icon;
          return (
            <button
              key={icon}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={iconLabelMap[icon]}
              disabled={readOnly}
              onClick={() => saveIcon(icon)}
              className={cn("rounded-md p-1.5", selected ? "bg-sol-bg-alt ring-1 ring-sol-border" : "hover:bg-sol-bg-alt", readOnly && "opacity-50")}
            >
              <TeamIcon icon={icon} color={selected ? chosenColor : undefined} className={cn("h-4 w-4", !selected && "text-sol-text-muted")} />
            </button>
          );
        })}
      </div>
      {chosenIcon && (
        <div role="radiogroup" aria-label="Color" className="mt-2 flex gap-1">
          {TEAM_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              role="radio"
              aria-checked={chosenColor === color}
              aria-label={color}
              disabled={readOnly}
              onClick={() => saveIcon(chosenIcon, color)}
              className={cn("rounded-full p-1", readOnly && "opacity-50")}
            >
              <span
                className={cn(
                  "block h-3.5 w-3.5 rounded-full",
                  colorBgClassMap[color],
                  chosenColor === color && "ring-2 ring-sol-text ring-offset-1 ring-offset-sol-card",
                )}
              />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The SSH target for reaching this machine's tmux panes from elsewhere.
 *
 * Kept user-set rather than derived: an alias like "nose" only means anything
 * against the ~/.ssh/config of the machine you're sitting at, which no daemon
 * on the TARGET can see. The reported hostname is offered as a placeholder
 * because it's usually right, never as a silent default.
 */
function SshHostField({
  d,
  ownerUserId,
  readOnly,
}: {
  d: Pick<Device, "device_id" | "ssh_host" | "hostname">;
  /** An agent box: the device belongs to a bot account, so the mutation names
   *  the owner and authorizes the caller as an admin of the bot's team. */
  ownerUserId?: string;
  readOnly?: boolean;
}) {
  const setSshHost = useMutation(api.devices.setDeviceSshHost);
  const [value, setValue] = useState(d.ssh_host ?? "");
  const [saving, setSaving] = useState(false);
  // Server value wins whenever it changes under us (another tab, another
  // device), but never while the field is dirty — that would eat keystrokes.
  const [committed, setCommitted] = useState(d.ssh_host ?? "");
  if ((d.ssh_host ?? "") !== committed && value === committed) {
    setCommitted(d.ssh_host ?? "");
    setValue(d.ssh_host ?? "");
  }

  const dirty = value.trim() !== committed;
  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const res = await setSshHost({
        device_id: d.device_id,
        ssh_host: value.trim(),
        ...(ownerUserId ? { owner_user_id: ownerUserId as any } : {}),
      });
      const next = res?.ssh_host ?? "";
      setCommitted(next);
      setValue(next);
      toast.success(next ? `SSH host set to ${next}` : "SSH host cleared");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't save SSH host");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3">
      <label className="block text-meta text-sol-text-muted" htmlFor={`ssh-${d.device_id}`}>
        SSH host
      </label>
      <div className="mt-1 flex items-center gap-2">
        <Input
          id={`ssh-${d.device_id}`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
            if (e.key === "Escape") setValue(committed);
          }}
          placeholder={d.hostname || "e.g. nose"}
          disabled={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-7 flex-1 min-w-0 px-2 font-mono text-meta bg-transparent border-sol-border"
        />
        {dirty && (
          <Button
            size="sm"
            onClick={save}
            disabled={saving}
            variant="cyan" className="h-7"
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        )}
      </div>
      <p className="mt-1 text-meta text-sol-text-dim">
        {committed ? (
          <>
            A session on this machine copies{" "}
            <code className="font-mono text-sol-text-muted">ssh {committed} -t &quot;tmux attach …&quot;</code>
          </>
        ) : (
          <>Set this to get a ready-to-paste attach command for sessions running here. Leave blank if you only ever attach while sitting at this machine.</>
        )}
      </p>
    </div>
  );
}

// The loop freeze budget for one machine. The wording and the rule for when to
// show anything at all come from daemonHealthCopy, so this and the header chip
// never drift.
function DeviceFreezeLine({ d }: { d: Device }) {
  const freeze = describeDeviceFreeze(d);
  const hold = d.online ? syncHoldOf(d) : undefined;
  if (hold) return <div className="mt-1 text-meta text-sol-yellow">{hold}</div>;
  if (!freeze) return null;
  return (
    <div className="mt-1 text-meta font-mono truncate" style={{ color: `var(${freeze.colorVar})` }}>
      {freeze.text}
    </div>
  );
}

/** One removal path for a row and for the whole cleanup group: the store drops
 *  the machines at once, and the named dispatch effect deletes them. */
function removeMachines(gone: Device[]) {
  useInboxStore.getState().removeMachines(gone.map((d) => d.device_id));
  toast.success(gone.length === 1 ? `Removed ${deviceDisplayName(gone[0])}` : `Removed ${gone.length} machines`);
}

/**
 * Offered only once a machine is offline and not reserved. The question says what removal costs:
 * nothing for a machine that is gone, and a cloud box keeps its instance, which
 * codecast never created and so never deletes.
 */
function RemoveMachineButton({ d }: { d: Device }) {
  if (!canRemoveMachine(d)) return null;
  return (
    <ConfirmButton
      label="Remove"
      // Quiet until reached for: a column of these in red reads as an alarm.
      className="text-sol-text-dim hover:text-sol-red hover:no-underline"
      question={
        deviceWakesOnUse(d)
          ? "Leaves your list. Its cloud instance stays in your AWS account."
          : "Leaves your list. It returns if its daemon runs again."
      }
      onConfirm={() => removeMachines([d])}
    />
  );
}

/** The job a machine is kept for, without the note in brackets that follows it; the full text is in its reservation. */
const reservedJob = (d: Device) => d.reserved_for?.split(/\s*[(;]/)[0].trim();

/**
 * One expandable row per machine. Configuration stays behind its name so
 * the roster remains scannable as hosts are added; what needs the person is
 * said on the closed row, and what to do about it comes first once it is open.
 * An inactive machine says nothing: nobody can act on it.
 */
function MachineSummaryRow({ d, distinction, waiting, inactive }: { d: Device; distinction?: string; waiting?: boolean; inactive?: boolean }) {
  const t = useT();
  // A link with ?machine=<id> (the mark on a pull request's chip, when gh cannot read it) lands on this row, open.
  const focused = useSearchParams().get("machine") === d.device_id;
  const [open, setOpen] = useState(focused);
  const rowRef = useRef<HTMLDivElement>(null);
  // On mount, and when the link changes under a row already there (another machine's mark pressed on this page).
  useWatchEffect(() => {
    if (!focused) return;
    setOpen(true);
    rowRef.current?.scrollIntoView?.({ block: "center" });
  }, [focused]);
  const now = useCoarseNow(60_000);
  const sharedWith = useSharedWithLabel(d);
  return (
    <div ref={rowRef} data-machine-row={d.device_id} className="px-4 py-2.5 sm:px-5">
      <div className="flex items-center gap-4">
        <div className="text-sol-text-dim">
          <DeviceIcon d={d} className="h-5 w-5" />
        </div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="group min-w-0 flex-1 text-left"
        >
          <div className="flex items-center gap-1.5 text-sm text-sol-text-muted group-hover:text-sol-text">
            <span className="truncate">{deviceDisplayName(d)}{distinction ? ` · ${distinction}` : ""}</span>
            <DeviceDot online={d.online} />
            <ChevronRight className={`h-3 w-3 shrink-0 text-sol-text-dim transition-transform ${open ? "rotate-90" : ""}`} />
            <ManagedDevicePill d={d} />
          </div>
          <div className="truncate text-meta text-sol-text-dim">
            {[reservedJob(d) || (d.is_remote ? t("Any work") : deviceKindLabel(d)), d.online ? null : `last seen ${relativeSeen(d.last_seen)}`, sharedWith].filter(Boolean).join(" · ")}
          </div>
          {!open && !inactive && machineAttention(d).map((a) => (
            <div key={a.text} data-machine-attention className="mt-0.5 flex items-center gap-1 text-meta" style={{ color: `var(${a.colorVar})` }}>
              <TriangleAlert className="h-3 w-3 shrink-0" />
              <span className="truncate">{a.text}</span>
            </div>
          ))}
        </button>
        <RemoveMachineButton d={d} />
      </div>
      {!inactive && <LeavingLogins d={d} />}
      {waiting && <MachineWaitingSessions deviceId={d.device_id} />}
      {open && (
        <div className="pb-1.5 pl-9">
          <DeviceFreezeLine d={d} />
          <DeviceOpencodeLine d={d} />
          <GhWatchCard d={d} now={now} />
          <GrantAccessCard d={d} blocked={(d.git_plane ?? []).filter((r) => r.needs_access)} />
          <DeviceShareControl d={d} />
          <DeviceReservationControl d={d} />
          <DevicePoolControl d={d} />
          <MachineTailnet device={d} />
          <DeviceDetails d={d} />
        </div>
      )}
    </div>
  );
}

type RowNames = ReturnType<typeof listedDeviceNames>;

/** One pool of numbered machines ("Codecast Worker"): how many are up, how many
 *  need the person, and its machines behind it. The pool autoscale copies carries that control. */
export function MachinePoolRow({ pool, names }: { pool: MachinePool<Device>; names: RowNames }) {
  const t = useT();
  const focus = useSearchParams().get("machine");
  const holdsFocus = !!focus && pool.machines.some((d) => d.device_id === focus);
  const [open, setOpen] = useState(holdsFocus);
  // The linked machine may arrive after the pool (the roster fills in), or the link may change under it.
  useWatchEffect(() => { if (holdsFocus) setOpen(true); }, [holdsFocus]);
  const online = pool.machines.filter((d) => d.online).length;
  // The machine autoscale copies: the one it is on for, else, in a team's pool, one it could copy.
  const scaling = pool.machines.find((d) => d.cloud_autoscale?.enabled);
  const template = scaling ?? (pool.team ? pool.machines.find((d) => d.is_remote && d.cloud_host && /linux/i.test(d.platform) && routableMember(d)) : undefined);
  const teamName = useInboxStore((s) => (pool.team ? s.teams.find((x) => x._id === pool.team)?.name : undefined));
  const attention = pool.machines.filter((d) => machineAttention(d).length > 0).length;
  const attentionLabel = attention === 1 ? t("1 needs attention") : t("{count} need attention", { count: attention });
  return (
    <div data-machine-pool={pool.name}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="group flex w-full items-center gap-3 px-4 py-3 text-left sm:px-5">
        <span className="min-w-0 truncate text-sm text-sol-text">{pool.name}</span>
        {teamName && <span className="shrink-0 text-meta text-sol-cyan">{teamName}</span>}
        <ChevronRight className={`h-3 w-3 shrink-0 text-sol-text-dim transition-transform ${open ? "rotate-90" : ""}`} />
        {scaling && !open && <span className="shrink-0 text-meta text-sol-green">{t("Autoscale")}</span>}
        {attention > 0 && !open && (
          <span data-pool-attention role="img" aria-label={attentionLabel} title={attentionLabel} className="flex shrink-0 items-center gap-1 text-meta tabular-nums text-sol-yellow">
            <TriangleAlert className="h-3 w-3" />
            {/* A narrow screen keeps the pool's name whole: the count alone. */}
            <span className="sm:hidden">{attention}</span>
            <span className="hidden sm:inline">{attentionLabel}</span>
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-meta tabular-nums text-sol-text-muted">
          <DeviceDot online={online > 0} />
          {t("{online} of {total} online", { online, total: pool.machines.length })}
        </span>
      </button>
      {open && (
        <div className="divide-y divide-sol-border/40 border-t border-sol-border/40 bg-sol-bg-alt/30">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-5">
            <PoolTeamControl pool={pool} />
            {template && <CloudAutoscale d={template} />}
          </div>
          {pool.machines.map((d) => <MachineSummaryRow key={d.device_id} d={d} distinction={names.get(d.device_id)?.host} />)}
        </div>
      )}
    </div>
  );
}

const CHECKOUTS_SHOWN = 30;

/** Everything a machine reports plus what a person set on it, shown once its row is opened. */
function DeviceDetails({ d }: { d: Device }) {
  const measured = (d.git_plane ?? []).filter(checkoutMeasured);
  return (
    <>
      <div className="mt-1 text-meta text-sol-text-dim font-mono truncate">{d.label}</div>
      <DeviceAppearance d={d} />
      <ClaudeProfileLooks d={d} />
      <AgentProfileLooks d={d} agent="codex" />
      <AgentProfileLooks d={d} agent="opencode" />
      <div className="mt-2 flex items-center gap-4 text-meta text-sol-text-dim">
        <span>{d.platform}</span>
        <span>
          {d.local_project_roots.length} project root{d.local_project_roots.length === 1 ? "" : "s"}
        </span>
        <span className="font-mono opacity-60">{d.device_id.slice(0, 12)}</span>
      </div>
      {d.is_remote && <CloudHostPanel d={d} />}
      {measured.length > 0 && (
        <ul className="mt-2 space-y-1">
          {measured.map((r) => (
            <RepoPlaneRow key={r.root} r={r} />
          ))}
        </ul>
      )}
      {d.local_project_roots.length > 0 && (
        <details className="mt-2 group">
          <summary className="cursor-pointer text-meta text-sol-text-muted hover:text-sol-text select-none">
            Show checkouts
          </summary>
          <ul className="mt-1 space-y-0.5">
            {/* A checkout's path drops its beginning, not its end: the repo's
                folder is what tells two apart. */}
            {d.local_project_roots.slice(0, CHECKOUTS_SHOWN).map((r) => (
              <li key={r} className="truncate text-left font-mono text-meta text-sol-text-muted [direction:rtl]" title={r}>
                <bdi dir="ltr">{r}</bdi>
              </li>
            ))}
            {d.local_project_roots.length > CHECKOUTS_SHOWN && (
              <li className="text-meta text-sol-text-dim">+{d.local_project_roots.length - CHECKOUTS_SHOWN} more</li>
            )}
          </ul>
        </details>
      )}
      <SshHostField d={d} />
    </>
  );
}

/**
 * A team machine you can start sessions on: an agent box, whose daemon signs
 * in as a bot on one of your teams, or a teammate's machine they shared with
 * you (devices.listAgentBoxes). An agent box has no settings page of its own,
 * so its SSH host is set here by a team admin; a teammate's machine is theirs
 * to configure.
 */
type TeamMachine = {
  device_id: string;
  owner_user_id: string;
  bot_name: string | null;
  runner_name?: string | null;
  is_bot?: boolean;
  team_id: string;
  can_edit: boolean;
  label: string;
  display_name?: string | null;
  icon?: string | null;
  icon_color?: string | null;
  hostname?: string;
  platform: string;
  is_remote: boolean;
  ssh_host?: string;
  online: boolean;
};

function TeamMachineRow({ box }: { box: TeamMachine }) {
  const person = box.is_bot === false;
  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="flex items-start gap-4">
        <div className={`mt-0.5 ${person ? "text-sol-cyan" : "text-sol-magenta"}`}>
          {person || box.icon ? <DeviceIcon d={box} className="h-4 w-4" /> : <Bot className="w-4 h-4" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm text-sol-text">
            <span className="truncate">{deviceDisplayName(box as any)}</span>
            <DeviceDot online={box.online} />
          </div>
          <div className="mt-1 text-meta text-sol-text-dim font-mono truncate">
            {person
              ? `${box.runner_name ?? "A teammate"}'s machine · sessions you start here run as them`
              : `${box.label} · runs as ${box.bot_name ?? "a bot"}`}
          </div>
          {person ? (
            <p className="mt-2 text-meta text-sol-text-dim">
              Pick it in the composer&apos;s machine row, or{" "}
              <code className="font-mono text-sol-text-muted">cast spawn --device &quot;{box.label}&quot;</code>.
            </p>
          ) : (
            <>
              {box.can_edit && <DeviceAppearance d={box} ownerUserId={box.owner_user_id} />}
              <SshHostField d={box} ownerUserId={box.owner_user_id} readOnly={!box.can_edit} />
              {!box.can_edit && (
                <p className="mt-1 text-meta text-sol-text-dim">Only an admin of the bot's team can change this.</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function TeamMachinesSection() {
  const t = useT();
  const boxes = (useSettingsData("agentBoxes").data ?? []) as TeamMachine[];
  useSyncTeamMachines();
  const machines = useInboxStore((s) => s.teamMachines);
  if (boxes.length === 0 && machines.length === 0) return null;
  return (
    <details className="rounded-lg border border-sol-border">
      <summary className="cursor-pointer px-4 py-3 text-sm text-sol-text-muted">
        <Users className="mr-1.5 inline h-4 w-4" />{t("Team machines")} <span className="text-sol-text-dim">{machines.length + boxes.length}</span>
      </summary>
      <div className="divide-y divide-sol-border/40 border-t border-sol-border/40">
        {machines.map((m) => <TeamMachineCard key={m._id} m={m} showTeam />)}
        {boxes.map((b) => (
          <TeamMachineRow key={`${b.owner_user_id}:${b.device_id}`} box={b} />
        ))}
      </div>
    </details>
  );
}

const openCliSection = () => useInboxStore.getState().openSettingsModal("cli");

export default function DevicesSettingsPage() {
  const t = useT();
  const { devices } = useDevices();
  const [remoteSetupOpen, setRemoteSetupOpen] = useState(false);
  const sorted = useMemo(
    () =>
      [...devices].sort(
        (a, b) => compareMachineChips(a, b),
      ),
    [devices],
  );
  const { waits } = useMachineWaits();
  const { computers, pools, stale, waiting } = useMemo(() => {
    const waited = new Set(waits.map((w) => w.deviceId));
    const split = splitStaleMachines(sorted, Date.now(), waited);
    return {
      ...machinePools(split.current),
      stale: split.stale,
      waiting: waitingFirst(sorted.filter((d) => waited.has(d.device_id)), waits),
    };
  }, [sorted, waits]);
  const names = listedDeviceNames(sorted);
  const pooled = pools.flatMap((p) => p.machines);

  return (
    <SettingsPanel>
      {waiting.length > 0 && (
        <SettingsSection title={t("Sessions waiting")} icon={Hourglass}>
          {waiting.map((d) => <MachineSummaryRow key={d.device_id} waiting d={d} distinction={names.get(d.device_id)?.host} />)}
        </SettingsSection>
      )}
      <SettingsSection
        title={t("Your computers")}
        icon={MonitorSmartphone}
      >
        {sorted.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-sol-text-muted sm:px-5">
            No devices yet. Install the CLI on a machine to see it here —{" "}
            <button type="button" onClick={openCliSection} className="text-sol-yellow hover:text-sol-yellow/80">
              get the install command
            </button>
            . Already installed? Start it with <code className="font-mono text-sol-text">cast start</code>.
          </div>
        ) : (
          computers.map((d) => <MachineSummaryRow key={d.device_id} d={d} distinction={names.get(d.device_id)?.host} />)
        )}
        <SettingsLinkRow
          icon={Terminal}
          label="Connect a machine"
          description="Install the cast CLI and sign a machine in"
          onClick={openCliSection}
        />
        <SettingsLinkRow
          icon={ArrowRightLeft}
          label="Migrate sessions between machines"
          description="Move many sessions to a cloud host, or bring them back, in one batch"
          onClick={() => useInboxStore.getState().openSettingsModal("migrate")}
        />
      </SettingsSection>
      <SettingsSection
        title={t("Cloud")}
        icon={Cloud}
        actions={pooled.length > 0 && (
          <span className="text-meta tabular-nums text-sol-text-muted">
            {t("{online} of {total} online", { online: pooled.filter((d) => d.online).length, total: pooled.length })}
          </span>
        )}
      >
        {pools.map((pool) => <MachinePoolRow key={pool.key} pool={pool} names={names} />)}
        <SettingsLinkRow
          icon={Cloud}
          label={t("Add a cloud machine")}
          description={t("Set up Linux or Mac in your AWS account")}
          onClick={() => setRemoteSetupOpen(true)}
        />
      </SettingsSection>
      {stale.length > 0 && (
        <SettingsSection
          title={t("Inactive")}
          icon={Archive}
          actions={
            stale.length > 1 ? (
              <ConfirmButton
                label={`Remove all ${stale.length}`}
                question={`Remove ${stale.length} machines?`}
                confirmLabel="Remove all"
                onConfirm={() => removeMachines(stale)}
              />
            ) : undefined
          }
        >
          {stale.map((d) => <MachineSummaryRow key={d.device_id} inactive d={d} distinction={names.get(d.device_id)?.host} />)}
        </SettingsSection>
      )}
      <TeamMachinesSection />
      <RemoteMachineSetup open={remoteSetupOpen} onOpenChange={setRemoteSetupOpen} />
    </SettingsPanel>
  );
}
