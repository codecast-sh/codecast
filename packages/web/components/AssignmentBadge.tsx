"use client";

/**
 * The unified assignment control for a session: ONE chip in the conversation
 * header, ONE popover, both movable ownership axes — which machine RUNS it
 * (device) and whose inboxes it lives in (owners). The axes stay independent:
 * moving the device never changes owners and vice versa; they just share a
 * surface instead of being split across two chips and an overflow-menu section.
 *
 * The trigger is a segmented pill — device lobe + owners lobe under one border,
 * each keeping its axis's accent tint. Built on the radix DropdownMenu (like
 * the pieces it unifies) so the panel portals out of the header's
 * overflow-hidden actions row.
 */

import { useWorkspaceFeature } from "../lib/teamFeatures";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { UserCheck, Users } from "lucide-react";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import {
  useDevices,
  useForeignOwnerDevice,
  foreignRunnerNote,
  deviceDisplayName,
  deviceKindLabel,
  deviceWakesOnUse,
  relativeSeen,
  DeviceIcon,
  DeviceDot,
  RunOnDeviceItems,
} from "./DeviceBadge";
import { useOwnersFromStore, OwnerAvatar, OwnerMenuItems } from "./OwnersBadge";
import { OwnersSegment } from "./OwnersMenu";
import { ownersModelOnFor, ownersReadOf } from "../store/sessionOwnersSlice";
import { useSessionRoleFacts } from "../hooks/useOwnersStoreEnv";
import { SessionAccountLine, useSessionAccount } from "./conversation/SessionAccountLabel";
import { RoleFace } from "./org/RoleFace";
import { MakeRoleDialog } from "./org/MakeRoleDialog";
import { MirrorMenuItems } from "./LocalMirror";
import { cloudSeedTitle } from "@codecast/shared/contracts";
import { useNowWhen } from "../hooks/useCoarseNow";

type Runner = { id?: string; name: string; image?: string | null };

function RunnerBadge({ runner, compact, title }: { runner: Runner; compact: boolean; title: string }) {
  return (
    <span data-runner-device className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-meta text-sol-text-dim border border-sol-border/40" title={title}>
      <OwnerAvatar name={runner.name} image={runner.image ?? undefined} />
      {!compact && runner.name}
    </span>
  );
}

export function ConversationAssignmentBadge({ conversation, isOwner, guest, compact }: {
  conversation: { _id: string; user_id?: string; owner_device_id?: string | null; user?: { name?: string | null; email?: string | null; avatar_url?: string | null } | null };
  isOwner: boolean;
  guest: boolean;
  compact: boolean;
}) {
  const runner = conversation.user ? {
    id: conversation.user_id,
    name: conversation.user.name || conversation.user.email?.split("@")[0] || "Teammate",
    image: conversation.user.avatar_url,
  } : undefined;
  if (guest) return runner ? <RunnerBadge runner={runner} compact={compact} title="Shared session · read-only access" /> : null;
  // A session not created on the server yet has no device or owners to move:
  // every action here would be refused. The new-session page picks the machine.
  if (!isConvexId(conversation._id)) return null;
  return <AssignmentBadge key={conversation._id} conversationId={conversation._id} ownerDeviceId={conversation.owner_device_id} runner={runner} isOwner={isOwner} compact={compact} />;
}

/**
 * Where this session runs, beyond the device: the worktree it was given, and
 * whether the cloud host has it yet. Narrow by design — subscribing to the whole
 * row would re-render the header on every liveness heartbeat (see the wake
 * signature rules in CLAUDE.md); these two fields change once each, at placement.
 */
function useRunLocation(conversationId: string) {
  return useInboxStore(
    useShallow((s) => {
      const row = s.sessions[s.resolveLiveSessionId(conversationId)] ?? s.conversations[conversationId];
      return {
        worktree: row?.worktree_name ?? null,
        preparing: row?.cloud_placement === "pending",
        shared: row?.cloud_workspace === "shared",
        seed: row?.cloud_seed ?? null,
      };
    }),
  );
}

/** Per-kind accent tint for the device lobe (text+bg only — the pill owns the border).
 *  A foreign machine (a teammate's or the agent box — not in the viewer's own
 *  device list, so not re-routable from here) renders dim like the unassigned
 *  state rather than borrowing the viewer's own-device accents. */
function deviceTint(
  d: { is_remote: boolean; platform: string } | undefined,
  foreign = false,
): string {
  if (!d || foreign) return "bg-sol-bg-highlight/40 text-sol-text-dim";
  if (d.is_remote) return "bg-sol-violet/10 text-sol-violet";
  if (/linux/i.test(d.platform)) return "bg-sol-orange/10 text-sol-orange";
  return "bg-sol-blue/10 text-sol-blue";
}

export function AssignmentBadge({
  conversationId,
  ownerDeviceId,
  compact = false,
  isOwner = true,
  runner,
}: {
  conversationId: string;
  ownerDeviceId?: string | null;
  /** Icon-only pill (device icon + dot, avatar — no names) for dense headers
   *  like simple view. The popover keeps the full detail. */
  compact?: boolean;
  isOwner?: boolean;
  runner?: Runner;
}) {
  const { byId, loaded } = useDevices();
  const owners = useOwnersFromStore(conversationId);
  // A role's own session under another role has no person owner: it answers to
  // that role (S28), so the chip shows the role rather than whoever runs it.
  const { seatRoleId, currentRole: parentRole } = useSessionRoleFacts(conversationId);
  const seatUnderRole = !!seatRoleId && !!parentRole;
  const [makingRole, setMakingRole] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // The hand-off step replaces the whole menu while it is open.
  const [handingOff, setHandingOff] = useState(false);
  const orgOn = useWorkspaceFeature("org");
  const ownersOn = useInboxStore((s) => ownersModelOnFor(s as never, conversationId));
  const ownersRead = useInboxStore((s) => !!ownersReadOf(s as never, conversationId));
  // A session may run on a machine outside the viewer's own device list (a
  // teammate's, or the shared agent box whose daemon authenticates as the bot
  // account) — resolve it via the conversation so the lobe shows its hostname
  // instead of "Unassigned".
  const own = ownerDeviceId ? byId.get(ownerDeviceId) : undefined;
  const foreign = useForeignOwnerDevice(
    conversationId,
    !!ownerDeviceId && !own,
  );
  const d = own ?? (foreign || undefined);
  const { ownerList, displayFor, currentUser, implicitOwnerId, teamSession } = owners;

  // Default ownership (the person who started it, or you on your own
  // session) stays off the chip: avatar only, named on hover. The name
  // appears in the header only after ownership has moved to someone else
  // or grown past one person.
  const meId = currentUser?._id?.toString?.();
  const isRunner = runner?.id ? runner.id === meId : isOwner;
  const starterId = implicitOwnerId ?? (isRunner ? meId : runner?.id);
  const onlyStarter =
    ownerList.length === 0 ||
    (ownerList.length === 1 && (!starterId || ownerList[0] === starterId));
  const ownershipChanged = teamSession || ownerList.length > 1 || (ownerList.length === 1 && !onlyStarter);
  const selfDisp = currentUser
    ? {
        name: currentUser.name || currentUser.email?.split("@")[0] || "You",
        image: currentUser.image || currentUser.github_avatar_url,
      }
    : null;
  const ownerNames = (ownerList.length ? ownerList : meId && isRunner ? [meId] : starterId ? [starterId] : [])
    .map((id) => (id === meId ? `${selfDisp?.name ?? "You"}${selfDisp?.name ? " (you)" : ""}` : displayFor(id).name));
  const ownerHover = teamSession
    ? "Team session: everyone on the team has it, and anyone answers"
    : seatUnderRole
    ? `Reports to ${parentRole!.name} (@${parentRole!.handle})`
    : ownerNames.length === 0
      ? "No owner — click to take ownership"
      : ownerNames.length === 1
        ? `Owned by ${ownerNames[0]}`
        : `Owned by ${ownerNames.join(", ")}`;
  const ownerLabel = ownershipChanged
    ? ownerList.length === 1
      ? displayFor(ownerList[0]).name
      : `${ownerList.length} owners`
    : null;

  const { worktree, preparing, shared, seed } = useRunLocation(conversationId);
  // "Started from feat/x @ abc1234 + uncommitted changes on <laptop>": the
  // seeding machine's label comes from the roster when it is one of ours.
  const seedDevice = seed?.device_id ? byId.get(seed.device_id) : undefined;
  const seedLine = seed ? cloudSeedTitle(seed, seedDevice ? deviceDisplayName(seedDevice) : null) : "";
  const base7 = seed ? seed.base.slice(0, 7) : "";
  // A machine that boots itself when work arrives reads differently from a
  // laptop: "offline" is its resting state, not a problem, so say so instead of
  // reporting how long ago it was seen.
  const cloudHost = !!d && deviceWakesOnUse(d);
  // "last seen 4m ago" is told against a clock of its own, which wakes the
  // badge only when those words change. A Date.now() read while rendering is
  // one React Compiler keeps: the title would hold its first answer.
  const lastSeen = d && !cloudHost && !d.online ? d.last_seen : null;
  const now = useNowWhen((t) => (lastSeen === null ? "" : relativeSeen(lastSeen, t)), 60_000);
  const deviceTitle = d
    ? `Runs on ${deviceDisplayName(d)} (${cloudHost ? "cloud host, wakes on use" : deviceKindLabel(d)})`
      + `${own || !foreign ? "" : ` — ${foreignRunnerNote(foreign)}`}`
      + `${cloudHost ? "" : ` — ${d.online ? "online" : `last seen ${relativeSeen(d.last_seen, now)}`}`}`
      + `${worktree ? `\nWorktree ${worktree}` : shared ? "\nShared checkout on the host" : ""}`
      + `${seedLine ? `\n${seedLine}` : ""}`
      + `${preparing ? "\nPreparing the host — its checkout is being made now." : ""}`
    : "No machine recorded for this session.";

  const deviceLobe = (

    <span className={`inline-flex items-center gap-1 py-0.5 ${compact ? "pl-1.5 pr-1" : `pl-2 pr-1.5 ${worktree || preparing || shared ? "max-w-[260px]" : "max-w-[150px]"}`} ${deviceTint(d, !own && !!foreign)}`}>
      {d ? (
        <>
          <DeviceIcon d={d} className="w-3.5 h-3.5" />
          {!compact && <span className="truncate cq-sq1">{deviceDisplayName(d)}</span>}
          {/* A worktree has its own pill beside this one (SessionWorktreePills); the main checkout has none, so it is said here. */}
          {!compact && shared && !worktree && (
            <span className="truncate max-w-[70px] font-mono text-meta opacity-70 cq-sq1">shared</span>
          )}
          {!compact && base7 && (
            <span className="font-mono text-meta opacity-70 whitespace-nowrap cq-sq1">@{base7}</span>
          )}
          {/* While the host is being prepared there is nothing to be
              online about yet — the dot would read as "offline", which is
              wrong. Say what is actually happening instead. */}
          {preparing ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap animate-pulse">
              <span className="w-1.5 h-1.5 rounded-full bg-current opacity-60" />
              {!compact && <span className="text-meta cq-sq1">preparing cloud host</span>}
            </span>
          ) : (
            <DeviceDot online={d.online} />
          )}
        </>
      ) : (
        <>
          <DeviceDot online={false} />
          {!compact && <span className="cq-sq1">{ownerDeviceId ? foreign === undefined ? "Loading machine" : "Unknown machine" : "Unassigned"}</span>}
        </>
      )}
    </span>
  );

  // Under the owners model the store's owners read says it: a viewer it was
  // read for may open the owners (to edit, or read-only with Add me).
  const canManage = ownersOn ? (ownersRead ? true : undefined) : owners.canManage;
  if (!(canManage ?? isOwner)) {
    return runner ? <RunnerBadge runner={runner} compact={compact} title={owners.canManage === false ? "Shared session · read-only access" : "Checking assignment permissions"} /> : null;
  }

  // Under the owners model the pill is machine | owners | terminal: the
  // machine opens where it runs, the owners segment opens the owners menu.
  if (ownersOn) {
    return (
      <>
      <DropdownMenu key={conversationId}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-runner-device
            title={deviceTitle}
            className="inline-flex items-stretch rounded-full border border-sol-border/40 overflow-hidden text-meta font-medium outline-none transition-colors hover:border-sol-border/80"
          >
            {deviceLobe}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[16rem] max-w-[24rem]">
          <RunOnDeviceItems conversationId={conversationId} ownerDeviceId={ownerDeviceId} allowRemoteMove={isRunner} movesToViewerAccount={!isRunner} />
          <RunnerAccountFooter conversationId={conversationId} runnerName={runner?.name} />
          {cloudHost && isRunner && !preparing && (
            <>
              <DropdownMenuSeparator />
              <MirrorMenuItems conversationId={conversationId} />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <OwnersSegment conversationId={conversationId} />
      </>
    );
  }

  return (
    <>
    {makingRole && <MakeRoleDialog conversationId={conversationId} onClose={() => setMakingRole(false)} />}
    <DropdownMenu open={menuOpen} onOpenChange={(o) => { setMenuOpen(o); if (!o) setHandingOff(false); }}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-runner-device
          title={`${deviceTitle} · ${ownerHover}`}
          className="inline-flex items-stretch rounded-full border border-sol-border/40 overflow-hidden text-meta font-medium outline-none transition-colors hover:border-sol-border/80"
        >
          {(loaded || d || owners.canManage) && deviceLobe}
          <span
            className={`inline-flex items-center gap-1.5 py-0.5 ${compact ? "pl-1 pr-1.5" : "pl-1.5 pr-2 max-w-[150px]"} ${
              ownershipChanged ? "bg-sol-cyan/10 text-sol-cyan" : "text-sol-text-dim hover:text-sol-text"
            }`}
          >
            {seatUnderRole ? (
              <>
                <RoleFace role={parentRole as any} size={16} />
                {!compact && <span className="truncate cq-sq1">{parentRole!.name}</span>}
              </>
            ) : teamSession ? (
              <>
                <Users className="w-3.5 h-3.5" />
                {!compact && <span className="truncate cq-sq1">Team</span>}
              </>
            ) : ownerList.length === 0 && !isRunner && !starterId ? (
              <>
                <UserCheck className="w-3.5 h-3.5" />
                {!compact && <span className="truncate cq-sq1">Take ownership</span>}
              </>
            ) : (
              <>
                <span className="flex -space-x-1.5">
                  {(ownerList.length ? ownerList.slice(0, 3) : meId ? [meId] : starterId ? [starterId] : []).map((id) => {
                    const disp = id === meId && selfDisp ? selfDisp : displayFor(id);
                    return <OwnerAvatar key={id} name={disp.name} image={disp.image} />;
                  })}
                </span>
                {ownershipChanged && !compact && ownerLabel && (
                  <span className="truncate cq-sq1">{ownerLabel}</span>
                )}
              </>
            )}
          </span>
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="min-w-[16rem] max-w-[24rem]">
        {/* Who it belongs to leads: that is the move people come here for.
            Where it runs follows; the hand-off step takes the whole menu. */}
        <OwnerMenuItems
          owners={owners}
          conversationId={conversationId}
          onMakeRole={orgOn ? () => setMakingRole(true) : undefined}
          handingOff={handingOff}
          onHandingOff={setHandingOff}
          onDone={() => setMenuOpen(false)}
        />
        {!handingOff && (
          <>
            <DropdownMenuSeparator />
            <RunOnDeviceItems conversationId={conversationId} ownerDeviceId={ownerDeviceId} allowRemoteMove={isRunner} movesToViewerAccount={!isRunner} />
            <RunnerAccountFooter conversationId={conversationId} runnerName={runner?.name} />
            {cloudHost && isRunner && !preparing && (
              <>
                <DropdownMenuSeparator />
                <MirrorMenuItems conversationId={conversationId} />
              </>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );
}

/** Whose account the session runs under, as a dim footer below the move
 *  entries. It used to open the menu, where people took it for the control
 *  and clicked it over and over (ct-106893); the move entries lead now and
 *  carry what a move costs themselves. */
function RunnerAccountFooter({ conversationId, runnerName }: { conversationId: string; runnerName?: string }) {
  const account = useSessionAccount(conversationId);
  if (!runnerName && !account) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {runnerName && <div className="px-2 pt-1 text-meta text-sol-text-dim">Runs under {runnerName}’s account</div>}
      <SessionAccountLine conversationId={conversationId} className="px-2 pb-1 pt-0 text-meta text-sol-text-dim" />
    </>
  );
}
