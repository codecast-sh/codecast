"use client";

/**
 * First-class "device" UI primitives. A session always runs on exactly one device
 * (its owner); these surface which one, whether it's online, and let the user move
 * it. The remote Mac is only ever an owner via an explicit move — auto-routing
 * lands on the most-recently-active local laptop/desktop (see convex/deviceRouting).
 */

import { poolChoices, teamMachines } from "@codecast/shared/contracts";
import { useHostLoads } from "../hooks/useHostLoads";
import { useMemo, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { useStoredQuery } from "../hooks/useStoredQuery";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { deviceDisplayName, deviceKindLabel, distinctDeviceNames } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { Mark } from "./Mark";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { everydayMachines, wakesOnUse } from "../lib/machinePicker";
import { useSyncDevices } from "../hooks/useSyncDevices";
import { useMoveInFlight } from "../hooks/useDeviceMoveStatus";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { requestSessionMove } from "../lib/sessionCommands";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu";
import { TEAM_ICONS, TeamIcon } from "./TeamIcon";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { teamMachineMoveLedger, teamMachineRunner } from "./consequential/teamMachineMoveLedger";
import { teamRowNames, useTeamMachines, type TeamMachine } from "../hooks/useTeamMachines";

export type { Device } from "../lib/deviceRow";
import type { Device } from "../lib/deviceRow";

/**
 * One device off the persisted roster, WITHOUT mounting the feeder. For dense
 * lists (a session card per row) where useDevices() would mount the roster
 * query once per row; the shared feeder elsewhere keeps the roster live. The
 * selector returns the roster's own object, so it is Object.is-stable between
 * roster pushes.
 */
export function useRosterDevice(deviceId: string | null | undefined): Device | undefined {
  return useInboxStore((s) => rosterDeviceOf(s.machineRoster as Device[], deviceId));
}

/** The projection behind useRosterDevice, callable as one dep of a caller's own
 *  useTrackedStore — a dense list folds every row's store reads into a single
 *  subscription instead of one per hook (ct-49746). */
export function rosterDeviceOf(roster: Device[] | null | undefined, deviceId: string | null | undefined): Device | undefined {
  return deviceId ? roster?.find((d) => d.device_id === deviceId) : undefined;
}

/**
 * Can this device be woken by a move? True for the cloud Linux class: an EC2
 * box whose idle state is "stopped" — the source daemon's move command boots
 * it before transferring. A remote Mac cannot stop (so "offline" means gone),
 * and a laptop can only be opened by a human.
 */
export function deviceWakesOnUse(d: Device): boolean {
  return wakesOnUse(d);
}

/** Naming lives in the shared contract so web and mobile agree; re-exported so
 * every existing import site keeps working. */
export { deviceDisplayName, deviceKindLabel };

/** Per-kind accent classes. Literal strings so Tailwind's JIT keeps them. */
export function deviceAccentClasses(d: Device): string {
  if (d.is_remote) return "bg-sol-violet/10 text-sol-violet border-sol-violet/30";
  if (/linux/i.test(d.platform)) return "bg-sol-orange/10 text-sol-orange border-sol-orange/30";
  return "bg-sol-blue/10 text-sol-blue border-sol-blue/30";
}

export function relativeSeen(lastSeen: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - lastSeen) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** The machine's glyph, named on hover. `labeled` when its name sits beside
 *  it. The caller's className sizes and places the mark's box; the glyph fills it. */
export function DeviceIcon({ d, className = "w-3 h-3", labeled }: { d: Pick<Device, "platform"> & { is_remote?: boolean; icon?: string | null; icon_color?: string | null }; className?: string; labeled?: boolean }) {
  if (d.icon && (TEAM_ICONS as readonly string[]).includes(d.icon)) {
    return <Mark id="device.custom" labeled={labeled} tinted className={className}><TeamIcon icon={d.icon} color={d.icon_color} className="size-full" /></Mark>;
  }
  if (d.is_remote) {
    // cloud / remote box
    return (
      <Mark id="device.cloud" labeled={labeled} className={className}>
        <svg className="size-full" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 15a4 4 0 004 4h11a3 3 0 000-6 5 5 0 00-9.584-1.5A3.5 3.5 0 003 15z" />
        </svg>
      </Mark>
    );
  }
  if (/linux/i.test(d.platform)) {
    return (
      <Mark id="device.linux" labeled={labeled} className={className}>
        <svg className="size-full" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      </Mark>
    );
  }
  // laptop / desktop
  return (
    <Mark id="device.computer" labeled={labeled} className={className}>
      <svg className="size-full" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
      </svg>
    </Mark>
  );
}

/** Live online/offline dot. `marks` names it as something other than a
 *  machine's connection (the tmux pill's pane); `quiet` inside a control that
 *  already says what it is on hover. */
export function DeviceDot({ online, className = "", labeled, quiet, marks }: { online: boolean; className?: string; labeled?: boolean; quiet?: boolean; marks?: { online: string; offline: string } }) {
  return (
    // Still, never a ping: the dot is drawn once per machine row.
    <Mark id={marks ? (online ? marks.online : marks.offline) : online ? "device.online" : "device.offline"} labeled={labeled} quiet={quiet} className={className}>
      <span className="relative inline-flex h-1.5 w-1.5 flex-shrink-0">
        <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${online ? "bg-sol-green ring-2 ring-sol-green/30" : "bg-sol-text-dim"}`} />
      </span>
    </Mark>
  );
}

// Stable identity for the pre-query render, so useMemo deps don't churn.
const NO_DEVICES: Device[] = [];

/** Load the user's devices, with helpers for routing-aware decisions. */
export function useDevices() {
  // Store-fed (hooks/useSyncDevices): the roster is persisted, so a chip
  // resolves its machine on the first frame after boot; the feeder keeps it
  // live and flips machineRosterLive for the path-seeding gate.
  useSyncDevices();
  const mirrored = useInboxStore((s) => s.machineRoster) as Device[];
  const devices = mirrored.length > 0 ? mirrored : NO_DEVICES;
  return useMemo(() => {
    const byId = new Map(devices.map((d) => [d.device_id, d]));
    const locals = devices.filter((d) => !d.is_remote);
    const remotes = devices.filter((d) => d.is_remote);
    const onlineLocals = locals.filter((d) => d.online).sort((a, b) => b.last_seen - a.last_seen);
    return {
      devices,
      byId,
      locals,
      remotes,
      onlineLocals,
      onlineRemotes: remotes.filter((d) => d.online),
      mostRecentOnlineLocal: onlineLocals[0] ?? null,
      loaded: devices.length > 0,
    };
  }, [devices]);
}

/** The roster fields a machine's name and icon read, as one string. */
function rosterNamesSig(roster: Device[]): string {
  return roster.map((d) => `${d.device_id}:${deviceDisplayName(d)}:${d.platform}:${d.is_remote ? 1 : 0}:${d.icon ?? ""}:${d.icon_color ?? ""}`).join("|");
}

/**
 * The viewer's machines by id, for naming and drawing them. Wakes only when a
 * name or icon changes: the roster's ref also moves on every last_seen bump,
 * which an always-mounted list must not re-render on.
 */
export function useRosterMachines(): ReadonlyMap<string, Device> {
  const sig = useInboxStore((s) => rosterNamesSig(s.machineRoster as Device[]));
  return useMemo(
    () => new Map((useInboxStore.getState().machineRoster as Device[]).map((d) => [d.device_id, d])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig is the wake; the body reads the roster it digests
    [sig],
  );
}

/**
 * Resolve a session's owner device when it isn't one of the viewer's own — a
 * session can run on a teammate's or a shared bot machine (its daemon
 * authenticates as another account) while being assigned to the viewer, and
 * `listDevices` is strictly per-user. Server-side access is checked on the
 * conversation, so this only fires when the viewer's own list missed and a
 * conversation id is available. Returns undefined while loading, null when
 * there is nothing to resolve.
 */
export type ForeignOwnerDevice = Device & {
  is_mine?: boolean;
  /** Whose account the session's daemon runs as — null for share-token viewers. */
  runner?: { name: string | null; is_bot: boolean } | null;
};

export function useForeignOwnerDevice(
  conversationId: string | null | undefined,
  needed: boolean,
): ForeignOwnerDevice | null | undefined {
  // No-throw: this is a fallback lookup for a name we may simply not get, so a
  // backend failure resolves to "nothing to resolve" — never a throw into the
  // caller's ErrorBoundary. Errors return null rather than undefined so callers
  // stop waiting on a lookup that will not arrive.
  const { data: res, error } = useStoredQuery(
    api.devices.ownerDeviceDisplay,
    needed && conversationId
      ? { conversation_id: conversationId as Id<"conversations"> }
      : "skip",
  );
  if (!needed || !conversationId) return null;
  if (error) return null;
  if (res === undefined) return undefined; // loading
  if (!res) return null;
  return { ...res, local_project_roots: [] };
}

/**
 * One vocabulary for "whose machine is this?" across the pill tooltip and the
 * device menu: the agent box when the runner account is a bot, the runner's
 * first name for a teammate's machine, a generic fallback when the viewer
 * isn't allowed the name (share-token) or the runner row is gone.
 */
export function foreignRunnerNote(f: ForeignOwnerDevice): string {
  if (f.runner?.is_bot) return "the team's agent box";
  const first = f.runner?.name?.split(" ")[0];
  return first ? `${first}'s machine` : "a teammate's machine";
}

/**
 * Compact chip showing which device a session runs on + its online state. Clicking
 * is handled by the parent (usually opens the actions menu). Renders nothing until
 * devices load or when there's no owner (auto-routing will pick one on next send).
 */
export function DeviceBadge({
  ownerDeviceId,
  className = "",
  showWhenUnassigned = false,
}: {
  ownerDeviceId?: string | null;
  className?: string;
  showWhenUnassigned?: boolean;
}) {
  const { byId, loaded } = useDevices();
  if (!loaded) return null;
  const d = ownerDeviceId ? byId.get(ownerDeviceId) : undefined;

  if (!d) {
    if (!showWhenUnassigned) return null;
    return (
      <span
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-meta bg-sol-text-dim/10 text-sol-text-muted border border-sol-text-dim/25 ${className}`}
        title="No device assigned yet — the next message routes to your most-recently-active machine."
      >
        <DeviceDot online={false} labeled quiet />
        Unassigned
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-meta border ${deviceAccentClasses(d)} max-w-[160px] ${className}`}
    >
      <DeviceIcon d={d} />
      <span className="truncate" title={`Runs on ${deviceDisplayName(d)} (${deviceKindLabel(d)}) — ${d.online ? "online" : `last seen ${relativeSeen(d.last_seen)}`}`}>{deviceDisplayName(d)}</span>
      <DeviceDot online={d.online} />
    </span>
  );
}

// The machine a session runs on is disabled as a target, but it is the one
// row the reader looks for: undo the disabled dimming and mark it in blue.
export const RUNNING_HERE_ROW = "data-[disabled]:opacity-100 bg-sol-blue/10 ring-1 ring-inset ring-sol-blue/40";
const MOVING_HERE_ROW = "data-[disabled]:opacity-100 bg-sol-orange/10 ring-1 ring-inset ring-sol-orange/40";

export function RunningHereTag({ online, suffix }: { online: boolean; suffix?: string }) {
  return (
    <span className="ml-2 flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-sol-blue/20 px-2 py-0.5 text-meta font-medium text-sol-blue">
      running{suffix ? ` · ${suffix}` : ""}
      <DeviceDot online={online} />
    </span>
  );
}

// The review a "Continue on <team machine>" press opens. The menu that owns the
// row closes on the press, so the review lives outside it: the row writes this,
// and TeamMachineMoveReview, mounted beside the menu, draws it.
type TeamMove = { conversationId: string; machine: TeamMachine; from: string | null };
let teamMove: TeamMove | null = null;
const teamMoveListeners = new Set<() => void>();
function setTeamMove(next: TeamMove | null) {
  teamMove = next;
  for (const l of teamMoveListeners) l();
}
const openTeamMove = (m: TeamMove) => setTeamMove(m);
const subscribeTeamMove = (l: () => void) => { teamMoveListeners.add(l); return () => { teamMoveListeners.delete(l); }; };

/** Mount beside a menu holding RunOnDeviceItems: the review before a session continues on a team machine. */
export function TeamMachineMoveReview({ conversationId }: { conversationId: string }) {
  const m = useSyncExternalStore(subscribeTeamMove, () => teamMove, () => null);
  if (!m || m.conversationId !== conversationId) return null;
  return (
    <SwitchReview
      ledger={teamMachineMoveLedger({
        machine: deviceDisplayName(m.machine),
        runner: teamMachineRunner(m.machine),
        subject: "This session",
        from: m.from,
      })}
      onClose={() => setTeamMove(null)}
      onConfirm={() => {
        setTeamMove(null);
        // Always the "run here" rail: the server routes a machine that is not
        // the viewer's through the cross-account handoff (performReassignToDevice),
        // which the SSH move to one of their own hosts cannot reach.
        void requestSessionMove(m.conversationId, { device_id: m.machine.device_id, is_remote: false, label: deviceDisplayName(m.machine) }).catch(() => {});
      }}
    />
  );
}

/**
 * Dropdown-menu items to move a conversation between devices. Drop inside an open
 * DropdownMenuContent. Shows the everyday machines still in service, dedicated
 * workers left out unless the session is on one or moving to one (everydayMachines),
 * the machine this window runs on first and tagged "this device"; the
 * session's current machine is marked running, every other usable machine
 * offers "Move to". A machine merely offline is shown disabled. Below them,
 * the team machines the new-session composer lists (useTeamMachines) offer
 * "Continue on": the cross-account handoff, after a review of whose account
 * it runs under (teamMachineMoveLedger).
 */
export function RunOnDeviceItems({
  conversationId,
  ownerDeviceId,
  allowRemoteMove = true,
}: {
  conversationId: string;
  ownerDeviceId?: string | null;
  allowRemoteMove?: boolean;
}) {
  const { devices, byId } = useDevices();
  const moving = useMoveInFlight(conversationId);
  const sessionTeam = useInboxStore(s => s.sessions[conversationId]?.team_id ?? s.conversations[conversationId]?.team_id);
  const loads = useHostLoads();
  // Only machines still in service, plus the ones this session is tied to. A
  // laptop's old install that stopped reporting reads exactly like the laptop
  // (same hostname), so offering it here is a second copy of the machine that
  // can never run anything; Settings → Devices lists it as inactive.
  const now = useCoarseNow(60_000);
  const { locals, remotes } = useMemo(() => {
    const keep = [ownerDeviceId, moving?.to_device_id];
    const listed = teamMachines(everydayMachines(devices, keep, now), sessionTeam, keep);
    return { locals: listed.filter((d) => !d.is_remote), remotes: listed.filter((d) => d.is_remote) };
  }, [devices, ownerDeviceId, moving?.to_device_id, now, sessionTeam]);
  const foreignOwner = useForeignOwnerDevice(
    conversationId,
    !!ownerDeviceId && !byId.get(ownerDeviceId),
  );
  // A refusal ends the row failed and raises the dispatch-failure toast.
  const move = (d: Device, isRemote: boolean) =>
    void requestSessionMove(conversationId, { device_id: d.device_id, is_remote: isRemote, label: deviceDisplayName(d) }).catch(() => {});
  const localDeviceId = useInboxStore(localDeviceIdOf);
  const names = useMemo(() => distinctDeviceNames([...locals, ...remotes]), [locals, remotes]);
  // Every device of the viewer's, retired ones included, so an old install
  // never comes back as a "team machine".
  // Team machines out of service stay out too, as they do in the composer.
  const teamRoster = useTeamMachines(devices);
  const team = useMemo(() => {
    const keep = [ownerDeviceId, moving?.to_device_id];
    return everydayMachines(teamMachines(teamRoster, sessionTeam, keep), keep, now);
  }, [teamRoster, sessionTeam, ownerDeviceId, moving?.to_device_id, now]);
  const fromName = ownerDeviceId && byId.get(ownerDeviceId) ? deviceDisplayName(byId.get(ownerDeviceId)!) : null;
  const teamNames = useMemo(() => teamRowNames([...locals, ...remotes], team), [locals, remotes, team]);

  const row = (d: Device, isRemote: boolean) => {
    const isOwner = d.device_id === ownerDeviceId;
    const isDest = moving?.to_device_id === d.device_id;
    // An asleep cloud box is still a valid destination: the move wakes it.
    // Only a machine that CANNOT wake (a laptop or remote Mac gone dark) is dead.
    const usable = d.online || (isRemote && deviceWakesOnUse(d));
    // One move at a time: while one runs, its destination shows how far it
    // got and no other move is offered.
    const offered = !isOwner && usable && !moving;
    const { name, host } = names.get(d.device_id) ?? { name: deviceDisplayName(d) };
    return (
      <DropdownMenuItem
        key={d.device_id}
        disabled={!offered}
        onSelect={() => offered && move(d, isRemote)}
        className={isOwner ? RUNNING_HERE_ROW : isDest ? MOVING_HERE_ROW : undefined}
      >
        <DeviceIcon d={d} className="size-4 modern:size-3.5 mr-1.5" />
        <span className="flex-1 truncate">
          {offered ? `Move to ${name}` : name}
          {host && <span className="ml-1.5 text-sol-text-dim">{host}</span>}
        </span>
        {d.device_id === localDeviceId && (
          <span className="ml-2 shrink-0 whitespace-nowrap rounded-full border border-sol-border px-2 py-0.5 text-meta text-sol-text-muted">this device</span>
        )}
        {isDest ? (
          <span className="ml-2 flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-sol-orange/15 px-2 py-0.5 text-meta font-medium text-sol-orange">
            <Loader2 className="h-2.5 w-2.5 animate-spin" />
            moving · {moving!.label}
          </span>
        ) : isOwner ? <RunningHereTag online={d.online} /> : (
          <span className="ml-2 flex shrink-0 items-center gap-1 whitespace-nowrap text-meta text-sol-text-muted">
            {d.online ? "" : usable ? "asleep, wakes on move" : "offline"}
            <DeviceDot online={d.online} />
          </span>
        )}
      </DropdownMenuItem>
    );
  };

  return (
    <>
      <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Run on device · which machine</DropdownMenuLabel>
      {foreignOwner && (
        <DropdownMenuItem disabled className={RUNNING_HERE_ROW}>
          <DeviceIcon d={foreignOwner} className="size-4 modern:size-3.5 mr-1.5" />
          <span className="flex-1 truncate">{deviceDisplayName(foreignOwner)}</span>
          <RunningHereTag
            online={foreignOwner.online}
            suffix={foreignOwner.runner?.is_bot
              ? "agent box"
              : foreignOwner.runner?.name
                ? `${foreignOwner.runner.name.split(" ")[0]}'s`
                : "teammate's"}
          />
        </DropdownMenuItem>
      )}
      {!moving && poolChoices(teamMachines(allowRemoteMove ? [...locals, ...remotes] : locals, sessionTeam), loads, ownerDeviceId).map(pool => (
        <DropdownMenuItem key={pool.key} onSelect={() => {
          const member = pool.pick();
          move(member, member.is_remote);
        }}>
          <span className="flex-1 truncate text-sol-cyan">{pool.name}</span>
          <span className="ml-2 text-meta text-sol-text-muted">{pool.members.length} available</span>
        </DropdownMenuItem>
      ))}
      {[...locals].sort((a, b) => Number(b.device_id === localDeviceId) - Number(a.device_id === localDeviceId)).map((d) => row(d, false))}
      {allowRemoteMove && remotes.length > 0 && <DropdownMenuSeparator />}
      {allowRemoteMove && remotes.map((d) => row(d, true))}
      {allowRemoteMove && team.some((d) => d.device_id !== foreignOwner?.device_id) && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Team machines</DropdownMenuLabel>
          {/* The machine it runs on now is the row above (foreignOwner) when it is a team machine. */}
          {team.filter((d) => d.device_id !== foreignOwner?.device_id).map((d) => {
            const isOwner = d.device_id === ownerDeviceId;
            const isDest = moving?.to_device_id === d.device_id;
            const offered = !isOwner && d.online && !moving;
            const whose = d.bot_name ? "agent box" : d.runner_name ? `${d.runner_name.split(" ")[0]}'s` : null;
            const { name, host } = teamNames.get(d.device_id) ?? { name: deviceDisplayName(d) };
            return (
              <DropdownMenuItem
                key={`team:${d.device_id}`}
                disabled={!offered}
                // The menu closes; the review opens beside it (TeamMachineMoveReview).
                onSelect={() => { if (offered) openTeamMove({ conversationId, machine: d, from: fromName }); }}
                className={isOwner ? RUNNING_HERE_ROW : isDest ? MOVING_HERE_ROW : undefined}
                data-run-on-team-machine={d.device_id}
              >
                <DeviceIcon d={d} className="size-4 modern:size-3.5 mr-1.5" />
                <span className="flex-1 truncate">
                  {offered ? `Continue on ${name}` : name}
                  {host && <span className="ml-1.5 text-sol-text-dim">{host}</span>}
                  {whose && <span className="ml-1.5 text-sol-text-dim">{whose}</span>}
                </span>
                {isDest ? (
                  <span className="ml-2 flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-sol-orange/15 px-2 py-0.5 text-meta font-medium text-sol-orange">
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    moving · {moving!.label}
                  </span>
                ) : isOwner ? <RunningHereTag online={d.online} /> : (
                  <span className="ml-2 flex shrink-0 items-center gap-1 whitespace-nowrap text-meta text-sol-text-muted">
                    {d.online ? "" : "offline"}
                    <DeviceDot online={d.online} />
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
        </>
      )}
    </>
  );
}
