"use client";

/**
 * The composer's machine row: a single pill naming where the session will
 * run, unfolding into one chip per machine on click. Presentational —
 * selection lives in ProjectSwitcher (ConversationView), which portals this
 * into NewSessionView's Context line. No store access, so it tests with a
 * plain render.
 */

import { useT } from "../hooks/useI18n";
import { ChevronDown, Layers, Users } from "lucide-react";
import { deviceDisplayName, isRemoteHost, poolChoices } from "@codecast/shared/contracts";
import { DeviceDot, DeviceIcon, deviceAccentClasses } from "./DeviceBadge";
import { machineChipNote, machineChipTitle, type SessionMachine } from "../lib/sessionMachines";
import { everydayMachines } from "../lib/machinePicker";
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "./ui/dropdown-menu";
import { formatHostLoad, type HostLoad } from "../lib/hostLoad";

export type MachineChipsProps = {
  machines: SessionMachine[];
  selectedDeviceId: string | null;
  selectedPool?: string;
  open: boolean;
  onOpen: () => void;
  onPick: (d: SessionMachine, pool?: boolean) => void;
  /** Opens the place where your own machines are shared (Settings → Devices). */
  onShare?: () => void;
  /** Each cloud host's current load, by device id: free memory beside its name, yellow when tight. */
  loads?: ReadonlyMap<string, HostLoad>;
  /** Team machines you are not on yet, by name; a chip opens where you join one. */
  joinable?: ReadonlyArray<{ id: string; name: string }>;
  onJoin?: (id: string) => void;
  /** Why the session's team turns cloud hosting off: cloud host chips are locked. */
  cloudRefusal?: string | null;
  /** True for a machine holding no checkout of the current project (machineLacksProject); its chip says so. */
  lacksProject?: (d: SessionMachine) => boolean;
  /** The current project's folder name, for that mark. */
  projectName?: string;
};

/** A machine someone on your team opened to you, or an agent box. */
const isTeamMachine = (d: SessionMachine) => d.bot_name !== undefined;

function chipLabel(d: SessionMachine, roster: SessionMachine[], load?: HostLoad, missing?: string) {
  const note = machineChipNote(d, roster);
  return (
    <>
      {deviceDisplayName(d)}
      {missing && <span className="text-sol-orange" data-machine-lacks={missing}>{` · no ${missing} folder`}</span>}
      {d.bot_name !== undefined && ` · ${d.runner_name || d.bot_name || "agent box"}`}
      {note && <span className={note === "gone" ? "text-sol-red/80" : "opacity-70"}>{` · ${note}`}</span>}
      {load && <span className={load.tight || load.busy ? "text-sol-yellow" : "opacity-70"} title={formatHostLoad(load)}>{load.busy ? ` · CPU ${load.cpuPct}%` : ` · ${load.freeGb < 10 ? load.freeGb.toFixed(1) : Math.round(load.freeGb)} GB free`}</span>}
    </>
  );
}

export function MachineChips({ machines: roster, selectedPool, selectedDeviceId, open, onOpen, onPick, onShare, loads, joinable = [], onJoin, cloudRefusal, lacksProject, projectName }: MachineChipsProps) {
  // Notes and titles judge each chip against the whole roster (a host is
  // "gone" relative to its siblings); only the row leaves dead machines out.
  const t = useT();
  const machines = everydayMachines(roster, selectedDeviceId);
  const routedMachine = machines.find((d) => d.device_id === selectedDeviceId) ?? machines[0];
  const joins = onJoin ? joinable : [];
  if ((machines.length <= 1 && !machines[0]?.routing_pool && joins.length === 0) || !routedMachine) return null;
  const missing = (d: SessionMachine) => (projectName && lacksProject?.(d) ? projectName : undefined);
  if (open) {
    const chip = (d: SessionMachine) => {
      const selected = !selectedPool && d.device_id === selectedDeviceId;
      const locked = !selected && d.is_remote && !!cloudRefusal;
      return (
        <button
          key={d.device_id}
          onClick={() => onPick(d)}
          disabled={locked}
          title={locked ? cloudRefusal! : missing(d) ? `${deviceDisplayName(d)} has no checkout of ${missing(d)}` : machineChipTitle(d, roster)}
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-meta rounded-md border transition-all ${
            selected
              ? `${deviceAccentClasses(d)} font-medium !border-current`
              : `border-sol-border/40 text-sol-text-dim hover:text-sol-text hover:border-sol-border/70 disabled:cursor-not-allowed disabled:line-through disabled:hover:text-sol-text-dim ${d.online && !locked ? "" : "opacity-50"}`
          }`}
        >
          <DeviceIcon d={d} className="w-3 h-3 shrink-0" />
          <span className="truncate max-w-[16rem]">{chipLabel(d, roster, d.is_remote ? loads?.get(d.device_id) : undefined, missing(d))}</span>
          <DeviceDot online={d.online} />
        </button>
      );
    };
    const own = machines.filter((d) => !isTeamMachine(d));
    const local = own.filter((d) => !isRemoteHost(d));
    const cloud = own.filter(isRemoteHost);
    const pools = poolChoices(own.filter((d) => !cloudRefusal || !d.is_remote), loads);
    const team = machines.filter(isTeamMachine);
    const joinChips = joins.map((j) => (
      <button
        key={`join:${j.id}`}
        type="button"
        onClick={() => onJoin?.(j.id)}
        title={`Join ${j.name}: a user of your own on your team's machine`}
        className="inline-flex items-center gap-1 rounded-md border border-dashed border-sol-cyan/50 px-2 py-0.5 text-meta text-sol-cyan/90 hover:border-sol-cyan hover:text-sol-cyan"
        data-machine-join={j.name}
      >
        + {j.name}
      </button>
    ));
    const shareLink = onShare && (
      <button
        type="button"
        onClick={onShare}
        className="px-1 text-meta text-sol-text-dim underline decoration-dotted underline-offset-2 hover:text-sol-cyan"
      >
        share yours
      </button>
    );
    return (
      <div className="flex flex-wrap items-center justify-end gap-1.5 max-w-[26rem]">
        {pools.map((pool) => (
          <button type="button" key={pool.key} aria-pressed={selectedPool === pool.name} onClick={() => onPick(pool.pick(), true)} data-pool-chip={pool.name}
            title={pool.members.map(deviceDisplayName).join(", ")}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-meta transition-all ${selectedPool === pool.name ? "border-current font-medium text-sol-cyan" : "border-sol-border/40 text-sol-text-dim hover:border-sol-border/70 hover:text-sol-text"}`}>
            <Layers className="h-3 w-3 shrink-0" />
            {pool.name} <span className="tabular-nums opacity-70">{pool.members.length}</span>
          </button>
        ))}
        {local.map(chip)}
        {cloud.length > 0 && (
          <details className="basis-full text-right" open={!selectedPool && cloud.some((d) => d.device_id === selectedDeviceId)}>
            <summary className="cursor-pointer text-meta text-sol-text-muted">
              {t("Cloud machines")} <span className="text-sol-text-dim">{cloud.length}</span>
            </summary>
            <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">{cloud.map(chip)}</div>
          </details>
        )}
        {(team.length > 0 || joinChips.length > 0) && (
          <div className="flex basis-full flex-wrap items-center justify-end gap-1.5">
            <span className="inline-flex items-center gap-1 text-meta text-sol-cyan/80" title="Machines your team runs sessions on">
              <Users className="w-3 h-3" />
              team
            </span>
            {team.map(chip)}
            {joinChips}
            {shareLink}
          </div>
        )}
        {team.length === 0 && joinChips.length === 0 && shareLink}
      </div>
    );
  }
  const teamCount = machines.filter(isTeamMachine).length;
  return (
    <button
      onClick={onOpen}
      title={`Runs on ${selectedPool ?? deviceDisplayName(routedMachine)}. Click to choose a machine${teamCount ? ` (your team shared ${teamCount} more)` : ""}`}
      className="group/machine inline-flex items-center gap-1.5 px-2 py-0.5 text-meta rounded-md border border-sol-border/40 text-sol-text-dim hover:text-sol-text hover:border-sol-border/70 hover:bg-sol-bg-alt/50 transition-all"
    >
      <DeviceIcon d={routedMachine} className="w-3 h-3 shrink-0" />
      <span className="truncate max-w-[14rem]">{selectedPool ?? chipLabel(routedMachine, roster, undefined, missing(routedMachine))}</span>
      <DeviceDot online={routedMachine.online} />
      {teamCount > 0 && !isTeamMachine(routedMachine) && (
        <span className="inline-flex items-center gap-0.5 text-sol-cyan/80" title={`${teamCount} team machine${teamCount === 1 ? "" : "s"} you can run on`}>
          <Users className="w-3 h-3" />
          {teamCount}
        </span>
      )}
      <ChevronDown className="w-3 h-3 shrink-0 opacity-50 group-hover/machine:opacity-100 transition-opacity" />
    </button>
  );
}

/** The machines as rows of the composer's "where it runs" menu: pools, your own, cloud hosts, then your team's. */
export function MachineMenuItems({ machines: roster, selectedPool, selectedDeviceId, onPick, onShare, loads, joinable = [], onJoin, cloudRefusal, lacksProject, projectName }: Omit<MachineChipsProps, "open" | "onOpen">) {
  const t = useT();
  const machines = everydayMachines(roster, selectedDeviceId);
  const mark = (on: boolean) => <span className={`w-3 shrink-0 text-center ${on ? "text-sol-cyan" : "text-transparent"}`}>●</span>;
  const label = (text: string) => <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">{text}</DropdownMenuLabel>;
  const row = (d: SessionMachine) => {
    const selected = !selectedPool && d.device_id === selectedDeviceId;
    const locked = !selected && d.is_remote && !!cloudRefusal;
    const missing = projectName && lacksProject?.(d) ? projectName : undefined;
    return (
      <DropdownMenuItem key={d.device_id} role="menuitemradio" aria-checked={selected} disabled={locked} onSelect={() => onPick(d)} data-machine-option={d.device_id}
        title={locked ? cloudRefusal! : missing ? `${deviceDisplayName(d)} has no checkout of ${missing}` : machineChipTitle(d, roster)} className="flex items-center gap-2 text-xs">
        {mark(selected)}
        <DeviceIcon d={d} className="h-3.5 w-3.5 shrink-0 text-sol-text-dim" />
        <span className={`min-w-0 flex-1 truncate ${selected ? "font-medium text-sol-text" : d.online ? "" : "opacity-60"}`}>{chipLabel(d, roster, d.is_remote ? loads?.get(d.device_id) : undefined, missing)}</span>
        <DeviceDot online={d.online} />
      </DropdownMenuItem>
    );
  };
  const own = machines.filter((d) => !isTeamMachine(d));
  const local = own.filter((d) => !isRemoteHost(d));
  const cloud = own.filter(isRemoteHost);
  const pools = poolChoices(own.filter((d) => !cloudRefusal || !d.is_remote), loads);
  const team = machines.filter(isTeamMachine);
  const joins = onJoin ? joinable : [];
  return (
    <>
      <DropdownMenuSeparator />
      {label(t("Machine, kept for next time"))}
      {pools.map((pool) => (
        <DropdownMenuItem key={pool.key} role="menuitemradio" aria-checked={selectedPool === pool.name} onSelect={() => onPick(pool.pick(), true)} data-pool-option={pool.name} title={pool.members.map(deviceDisplayName).join(", ")} className="flex items-center gap-2 text-xs">
          {mark(selectedPool === pool.name)}
          <Layers className="h-3.5 w-3.5 shrink-0 text-sol-text-dim" />
          <span className={selectedPool === pool.name ? "font-medium text-sol-text" : ""}>{pool.name}</span>
          <span className="ml-auto pl-3 text-meta tabular-nums text-sol-text-dim">{pool.members.length}</span>
        </DropdownMenuItem>
      ))}
      {local.map(row)}
      {cloud.length > 0 && <>{label(t("Cloud machines"))}{cloud.map(row)}</>}
      {(team.length > 0 || joins.length > 0) && label(t("Team"))}
      {team.map(row)}
      {joins.map((j) => (
        <DropdownMenuItem key={`join:${j.id}`} onSelect={() => onJoin?.(j.id)} data-machine-join={j.name} title={`Join ${j.name}: a user of your own on your team's machine`} className="flex items-center gap-2 text-xs text-sol-cyan">
          {mark(false)}<Users className="h-3.5 w-3.5 shrink-0" />{j.name}<span className="ml-auto pl-3 text-meta">{t("join")}</span>
        </DropdownMenuItem>
      ))}
      {onShare && <DropdownMenuItem onSelect={onShare} className="flex items-center gap-2 text-xs text-sol-text-dim">{mark(false)}<Users className="h-3.5 w-3.5 shrink-0" />{t("Share yours")}</DropdownMenuItem>}
    </>
  );
}

/** The machine named on the menu's trigger, when where it runs is not plain from the rest: a machine that is not this one, or
 *  one with no checkout of the project. */
export function MachineTriggerWords({ machine, pool, missing }: { machine: SessionMachine; pool?: string; missing?: string }) {
  return (
    <>
      <span className="max-w-[10rem] truncate">{pool ?? deviceDisplayName(machine)}</span>
      {missing && <span className="text-sol-orange" data-machine-lacks={missing}>{`no ${missing} folder`}</span>}
      <DeviceDot online={machine.online} />
    </>
  );
}
