"use client";

import { useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Loader2, Minus, Terminal, X } from "lucide-react";
import { deviceDisplayName, listedDeviceNames, type MachineWait } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore, getProjectName, type InboxSession } from "../store/inboxStore";
import { useBulkMoveSessions, useMoveTargets } from "../hooks/useBulkMoveSessions";
import { useTriggerKillNotice } from "../hooks/useTriggerKillNotice";
import { useKillWithReview } from "../hooks/useKillWithReview";
import { useT } from "../hooks/useI18n";
import { cleanTitle } from "../lib/conversationProcessor";
import { copyToClipboard } from "../lib/utils";
import { compactAge } from "../lib/threadState";
import { machineWaitCause, machineWaitReason, machineWaitStatusLabel, rowBlock, type MachineWaitReason } from "../lib/machineWait";
import { moveRefusal, moveTargetsForWait, type MoveTargetOption } from "../lib/machineWaitMove";
import type { Device } from "../lib/deviceRow";
import { DeviceDot, DeviceIcon, deviceWakesOnUse, useDevices } from "./DeviceBadge";
import { SwitchReview, type SwitchLedger } from "./consequential/ConsequentialSwitch";
import { teamMachineMoveLedger, teamMachineRunner } from "./consequential/teamMachineMoveLedger";
import { HoldFixButton } from "./HoldFixButton";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { modernFocusRing } from "./ui/styles";

const FALLBACK_DEVICE: Pick<Device, "platform" | "is_remote"> = { platform: "darwin", is_remote: false };

const PICKER_TRIGGER = `inline-flex h-7 min-w-0 max-w-full flex-1 items-center gap-1.5 rounded-md border border-sol-border/70 bg-sol-card px-2 text-meta text-sol-text hover:border-sol-border hover:bg-sol-card-hover disabled:opacity-50 transition-colors modern:rounded-control modern:border-sol-border modern:duration-press modern:ease-ui ${modernFocusRing}`;

function reasonTone(reason: MachineWaitReason): string {
  if (reason === "offline" || reason === "unreachable") return "text-sol-orange";
  if (reason === "overloaded") return "text-sol-amber";
  return "text-sol-text-muted";
}

function reasonTooltip(name: string, reason: MachineWaitReason, count: number, age: string): string {
  switch (reason) {
    case "offline":
      return tActive("{machine} is offline ({age}). Move waiting sessions to an online machine, or wait for it to reconnect.", { machine: name, age });
    case "overloaded":
      return tActive("{machine}'s daemon is overloaded and slow to pick up waiting messages ({age}).", { machine: name, age });
    case "stalled":
      return tActive("{machine} is online. {count, plural, one {# session has} other {# sessions have}} a message waiting, the oldest for {age}.", { machine: name, count, age });
    case "unreachable":
      return tActive("{machine} is not in your active machine roster ({age}).", { machine: name, age });
  }
}

/** One actionable lane inside the inbox blocked banner for a machine with
 *  waiting sessions. In multi-lane banners (`collapsible`), renders as a compact
 *  34px summary row that expands into a clean action + checklist drawer. */
export function StuckMachineLaneRow({
  wait,
  device,
  now,
  localDeviceId,
  stuckReasons,
  expanded,
  onToggleExpand,
  collapsible = false,
  hideHeader = false,
  onOpen,
}: {
  wait: MachineWait<InboxSession>;
  device?: Device;
  now: number;
  localDeviceId?: string | null;
  /** Other machines currently waiting/stuck, so the destination picker avoids auto-selecting them. */
  stuckReasons?: ReadonlyMap<string, MachineWaitReason>;
  expanded: boolean;
  onToggleExpand?: () => void;
  /** Multi-lane mode: collapse the action controls inside the expandable drawer so collapsed height stays ~34px. */
  collapsible?: boolean;
  /** Single-machine mode: banner header already shows this machine's identity. */
  hideHeader?: boolean;
  onOpen?: (session: InboxSession) => void;
}) {
  const t = useT();
  const { locals, team, remotes, all: targetDevices } = useMoveTargets();
  const { devices: allDevices } = useDevices();
  const bulkMove = useBulkMoveSessions();
  const { killManyWithNotice } = useTriggerKillNotice({ feed: false });
  const { kill: killWithReview, dialog: killDialog } = useKillWithReview(killManyWithNotice);

  // Track explicitly unticked ids so newly arriving waiting sessions always start selected.
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [chosenTargetId, setChosenTargetId] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [copiedRestart, setCopiedRestart] = useState(false);
  const [teamMoveReview, setTeamMoveReview] = useState<{
    sessions: InboxSession[];
    target: Device;
    ledger: SwitchLedger;
  } | null>(null);

  const isLocal = !!localDeviceId && wait.deviceId === localDeviceId;
  const name = device ? deviceDisplayName(device) : t("Machine");
  const reason = machineWaitReason(device);
  const cause = machineWaitCause(wait.rows, reason);
  const statusLabel = cause.label;
  // What the machine itself is late with. A session held for a cause of its own
  // (its agent isn't installed) is not helped by another machine or a daemon restart.
  const machineLate = reason !== "stalled" || wait.rows.some(({ row }) => row.has_pending && !row.pending_hold_reason);
  const offersMove = machineLate || wait.rows.some(({ row }) => rowBlock(row, reason).fix === "move");
  const age = compactAge(now - wait.since);

  const allIds = wait.rows.map((r) => r.row._id);
  const selectedIds = new Set(allIds.filter((id) => !excluded.has(id)));
  const selectedRows = wait.rows.filter((r) => selectedIds.has(r.row._id));
  const selectedSessions = selectedRows.map((r) => r.row);

  const localSet = new Set(locals.map((d) => d.device_id));
  const teamSet = new Set(team.map((d) => d.device_id));
  const remoteSet = new Set(remotes.map((d) => d.device_id));

  const planSessions = selectedSessions.length > 0 ? selectedSessions : wait.rows.map((r) => r.row);
  const { options, defaultTarget } = moveTargetsForWait(
    wait.deviceId,
    planSessions,
    targetDevices,
    allDevices.length > 0 ? allDevices : targetDevices,
    localDeviceId,
    now,
    stuckReasons,
    teamSet,
  );
  const activeOption =
    (chosenTargetId ? options.find((o) => o.device.device_id === chosenTargetId && o.movableCount > 0) : undefined) ??
    (defaultTarget ? options.find((o) => o.device.device_id === defaultTarget.device_id) : undefined);
  const targetDevice = activeOption?.device ?? null;
  const hasAnyMovableOption = options.some((o) => o.movableCount > 0);
  const refusal = moveRefusal(options);
  const movableCount = selectedSessions.length > 0 ? (activeOption?.movableCount ?? 0) : 0;

  const optionNames = listedDeviceNames(options.map((o) => o.device));
  const labelOf = (d: Device) => {
    const entry = optionNames.get(d.device_id);
    if (!entry) return deviceDisplayName(d);
    return entry.host ? `${entry.name} (${entry.host})` : entry.name;
  };

  const toggleRow = (id: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (selectedIds.size === allIds.length) setExcluded(new Set(allIds));
    else setExcluded(new Set());
  };

  const runMove = async (sessions: InboxSession[], target: Device) => {
    setMoving(true);
    try {
      await bulkMove(sessions, target);
    } finally {
      setMoving(false);
    }
  };

  const handleMove = () => {
    if (!targetDevice || selectedSessions.length === 0 || moving) return;
    // Moving onto a teammate's machine or team agent box hands execution and
    // transcript access to that account: never one bare press.
    if (activeOption?.isTeam) {
      const runner = teamMachineRunner(targetDevice as Device & { bot_name?: string | null; runner_name?: string | null });
      const subject =
        selectedSessions.length === 1
          ? cleanTitle(selectedSessions[0].title || "") || t("Untitled session")
          : t("{count} sessions", { count: selectedSessions.length });
      setTeamMoveReview({
        sessions: selectedSessions,
        target: targetDevice,
        ledger: teamMachineMoveLedger({
          machine: labelOf(targetDevice),
          runner,
          subject,
          from: name,
        }),
      });
      return;
    }
    void runMove(selectedSessions, targetDevice);
  };

  const handleKill = (ids: string[]) => {
    if (ids.length === 0) return;
    killWithReview(ids);
  };

  const handleCopyRestart = async () => {
    await copyToClipboard("cast restart");
    setCopiedRestart(true);
    setTimeout(() => setCopiedRestart(false), 2000);
  };

  const showControls = !collapsible || expanded;
  // Single authoritative placement for Kill N: in the secondary bar whenever
  // that bar is shown or there's only 1 row; otherwise on the select-all row.
  const offersRestart = isLocal && hasAnyMovableOption && machineLate;
  const killInSecondaryBar = offersRestart || !offersMove || collapsible || wait.rows.length === 1;
  const showSecondaryBar = offersRestart || (killInSecondaryBar && selectedIds.size > 0);

  return (
    <div data-stuck-machine-lane={wait.deviceId} data-wait-reason={reason}>
      {!hideHeader && (
        onToggleExpand ? (
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            title={reasonTooltip(name, reason, wait.rows.length, age)}
            className={`flex w-full items-center gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-sol-bg-alt/60 modern:duration-press modern:ease-ui ${modernFocusRing}`}
          >
            <DeviceIcon d={device ?? FALLBACK_DEVICE} className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" />
            <span className="min-w-0 truncate text-meta font-medium text-sol-text">
              {name}
              {isLocal && <span className="ml-1 font-normal text-mark text-sol-text-dim">{t("(here)")}</span>}
            </span>
            <span className="shrink-0 text-mark text-sol-text-dim">·</span>
            <span className={`shrink-0 text-mark font-medium tabular-nums ${reasonTone(reason)}`}>
              {statusLabel} · {age}
            </span>
            <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-meta tabular-nums text-sol-text-dim">
              <span>{wait.rows.length}</span>
              <ChevronRight className={`h-3 w-3 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
            </span>
          </button>
        ) : (
          <div
            title={reasonTooltip(name, reason, wait.rows.length, age)}
            className="flex items-center gap-1.5 px-2.5 pt-2 pb-1 min-w-0"
          >
            <DeviceIcon d={device ?? FALLBACK_DEVICE} className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" />
            <span className="min-w-0 truncate text-meta font-medium text-sol-text">
              {name}
              {isLocal && <span className="ml-1 font-normal text-mark text-sol-text-dim">{t("(here)")}</span>}
            </span>
            <span className="shrink-0 text-mark text-sol-text-dim">·</span>
            <span className={`shrink-0 text-mark font-medium tabular-nums ${reasonTone(reason)}`}>
              {statusLabel} · {age}
            </span>
            <span className="ml-auto shrink-0 text-meta tabular-nums text-sol-text-dim">{wait.rows.length}</span>
          </div>
        )
      )}

      {showControls && (
        <div className={hideHeader ? "px-2.5 py-2" : "px-2.5 pb-2 pt-0.5"}>
          {offersMove && <div className="flex items-center gap-1.5">
            {hasAnyMovableOption ? (
              <>
                <MoveDestinationPicker
                  options={options}
                  names={optionNames}
                  localIds={localSet}
                  teamIds={teamSet}
                  remoteIds={remoteSet}
                  localDeviceId={localDeviceId}
                  selected={targetDevice}
                  onSelect={(id) => setChosenTargetId(id)}
                  disabled={moving}
                />
                <Button
                  variant={collapsible ? "outline" : "amber"}
                  size="xs"
                  className="shrink-0 tabular-nums"
                  disabled={moving || !targetDevice || movableCount === 0}
                  onClick={handleMove}
                  title={
                    !targetDevice
                      ? t("Pick a destination machine first")
                      : movableCount === 0
                        ? t("Select at least one session to move")
                        : activeOption && activeOption.skippedCount > 0
                          ? t("Move {movable} to {machine} ({skipped} can't move from this machine)", {
                              movable: movableCount,
                              machine: labelOf(targetDevice),
                              skipped: activeOption.skippedCount,
                            })
                          : t("Move {count, plural, one {# session} other {# sessions}} to {machine}", {
                              count: movableCount,
                              machine: labelOf(targetDevice),
                            })
                  }
                >
                  {moving ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t("Moving…")}
                    </>
                  ) : targetDevice && movableCount > 0 ? (
                    t("Move {count}", { count: movableCount })
                  ) : (
                    t("Move")
                  )}
                </Button>
              </>
            ) : isLocal ? (
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="text-meta text-sol-text-muted">{t("Restart daemon:")}</span>
                <RestartCommandChip copied={copiedRestart} onCopy={() => void handleCopyRestart()} />
                <button
                  type="button"
                  onClick={() => useInboxStore.getState().openSettingsModal("devices")}
                  className="ml-auto shrink-0 text-meta text-sol-text-dim hover:text-sol-text transition-colors"
                >
                  {t("Machines")}
                </button>
              </div>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="truncate text-meta text-sol-text-muted" title={refusal ?? undefined}>
                  {refusal ?? t("No other machine")}
                </span>
                <button
                  type="button"
                  onClick={() => useInboxStore.getState().openSettingsModal("devices")}
                  className="ml-auto shrink-0 text-meta text-sol-text-dim underline decoration-dotted hover:text-sol-text transition-colors"
                >
                  {t("Machines")}
                </button>
              </div>
            )}
          </div>}

          {showSecondaryBar && (
            <div className="mt-1.5 flex items-center gap-1.5">
              {offersRestart && (
                <>
                  <span className="text-mark text-sol-text-dim">{t("Or restart:")}</span>
                  <RestartCommandChip copied={copiedRestart} onCopy={() => void handleCopyRestart()} />
                </>
              )}
              {killInSecondaryBar && selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => handleKill([...selectedIds])}
                  className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-mark text-sol-text-dim hover:bg-sol-red/10 hover:text-sol-red transition-colors modern:rounded-control"
                  title={t("Stop selected sessions and cancel waiting messages")}
                >
                  {t("Finish {count}", { count: selectedIds.size })}
                </button>
              )}
            </div>
          )}

          {expanded && (
            <div className="mt-2 max-h-[168px] overflow-y-auto scrollbar-auto border-t border-sol-border/30 pt-1 pb-1 divide-y divide-sol-border/20">
              {wait.rows.length >= 2 && (
                <div className="flex items-center gap-2 px-1 py-1 text-mark text-sol-text-dim">
                  <CalmCheckbox
                    checked={selectedIds.size === allIds.length}
                    indeterminate={selectedIds.size > 0 && selectedIds.size < allIds.length}
                    disabled={moving}
                    onChange={toggleAll}
                    ariaLabel={t("Select all waiting sessions")}
                    className="flex-1 hover:text-sol-text"
                  >
                    <span className="tabular-nums">{t("{selected} of {total}", { selected: selectedIds.size, total: allIds.length })}</span>
                  </CalmCheckbox>
                  {!killInSecondaryBar && selectedIds.size > 0 && (
                    <button
                      type="button"
                      onClick={() => handleKill([...selectedIds])}
                      className="shrink-0 rounded px-1.5 py-0.5 text-mark text-sol-text-dim hover:bg-sol-red/10 hover:text-sol-red transition-colors modern:rounded-control"
                      title={t("Stop selected sessions and cancel waiting messages")}
                    >
                      {t("Finish {count}", { count: selectedIds.size })}
                    </button>
                  )}
                </div>
              )}
              {wait.rows.map(({ row, since }) => {
                const title = cleanTitle(row.title || "") || t("Untitled session");
                const project = getProjectName(row.git_root, row.project_path);
                const block = rowBlock(row, reason);
                return (
                  <div
                    key={row._id}
                    className="group flex w-full items-center gap-1.5 rounded-[4px] px-1 py-1 hover:bg-sol-bg-alt/70 transition-colors modern:rounded-control modern:duration-press modern:ease-ui"
                  >
                    <CalmCheckbox
                      checked={selectedIds.has(row._id)}
                      disabled={moving}
                      onChange={() => toggleRow(row._id)}
                      ariaLabel={t("Select {title}", { title })}
                    />
                    <button
                      type="button"
                      onClick={() => onOpen?.(row)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      title={project ? `${title} · ${project}` : title}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-meta text-sol-text">{title}</span>
                        {!cause.shared && <span className="truncate text-mark text-sol-text-dim">{block.label}</span>}
                      </span>
                      <span className="shrink-0 text-mark tabular-nums text-sol-text-dim">{compactAge(now - since)}</span>
                    </button>
                    <HoldFixButton fix={block.fix} session={row} device={device} />
                    <button
                      type="button"
                      onClick={() => handleKill([row._id])}
                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-sol-text-dim opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-sol-red/10 hover:text-sol-red transition-opacity"
                      title={t("Done: stop it and cancel its waiting messages")}
                      aria-label={t("Finish {title}", { title })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {killDialog}
      {teamMoveReview && (
        <SwitchReview
          ledger={teamMoveReview.ledger}
          onClose={() => setTeamMoveReview(null)}
          onConfirm={() => {
            const pending = teamMoveReview;
            setTeamMoveReview(null);
            void runMove(pending.sessions, pending.target);
          }}
        />
      )}
    </div>
  );
}

/** Subtle 14x14 checkbox wrapping a real sr-only input for full keyboard/a11y support.
 *  Pass `children` to include a text label inside the same single `<label>` element. */
export function CalmCheckbox({
  checked,
  indeterminate = false,
  disabled,
  onChange,
  title,
  ariaLabel,
  className = "",
  children,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: () => void;
  title?: string;
  ariaLabel: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <label
      title={title}
      className={`relative inline-flex cursor-pointer items-center gap-2 ${disabled ? "pointer-events-none opacity-50" : ""} ${className}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        ref={(el) => {
          if (el) el.indeterminate = indeterminate;
        }}
        aria-label={ariaLabel}
        className="peer sr-only"
      />
      <span
        className={`relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-[color:var(--focus-ring)] ${
          checked || indeterminate
            ? "border-sol-amber/50 bg-sol-amber/15 text-sol-amber"
            : "border-sol-border bg-sol-card hover:border-sol-text-muted/60"
        }`}
      >
        {indeterminate ? (
          <Minus className="h-2.5 w-2.5 stroke-[2.5]" />
        ) : checked ? (
          <Check className="h-2.5 w-2.5 stroke-[2.5]" />
        ) : null}
      </span>
      {children}
    </label>
  );
}

function RestartCommandChip({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onCopy}
      className={`inline-flex items-center gap-1 rounded border border-sol-border/60 bg-sol-bg-inset px-1.5 py-0.5 font-mono text-mark text-sol-text-muted hover:border-sol-border hover:text-sol-text transition-colors modern:rounded-control modern:bg-sol-bg-alt modern:duration-press modern:ease-ui ${modernFocusRing}`}
      title={t("Copy command")}
    >
      <Terminal className="h-2.5 w-2.5 shrink-0 text-sol-text-dim" />
      <span>{copied ? t("copied") : "cast restart"}</span>
      {copied ? <Check className="h-2.5 w-2.5 text-sol-green" /> : <Copy className="h-2.5 w-2.5 opacity-60" />}
    </button>
  );
}

function MoveDestinationPicker({
  options,
  names,
  localIds,
  teamIds,
  remoteIds,
  localDeviceId,
  selected,
  onSelect,
  disabled,
}: {
  options: MoveTargetOption[];
  names: ReadonlyMap<string, { name: string; host?: string }>;
  localIds: ReadonlySet<string>;
  teamIds: ReadonlySet<string>;
  remoteIds: ReadonlySet<string>;
  localDeviceId?: string | null;
  selected: Device | null;
  onSelect: (deviceId: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  const ownOptions = options.filter((o) => !o.reserved && (localIds.has(o.device.device_id) || remoteIds.has(o.device.device_id)));
  const teamOptions = options.filter((o) => !o.reserved && teamIds.has(o.device.device_id));
  const reservedOptions = options.filter((o) => o.reserved);

  const selectedEntry = selected ? names.get(selected.device_id) : null;
  const selectedLabel = selected
    ? selectedEntry?.host
      ? `${selectedEntry.name} (${selectedEntry.host})`
      : selectedEntry?.name ?? deviceDisplayName(selected)
    : null;

  const renderGroup = (heading: string, list: MoveTargetOption[], quiet = false) => {
    if (list.length === 0) return null;
    return (
      <div className="border-b border-sol-border/50 py-1 last:border-b-0">
        <div className="px-3 pb-0.5 pt-1 text-mark uppercase tracking-wider text-sol-text-dim">{heading}</div>
        {list.map((opt) => {
          const d = opt.device;
          const entry = names.get(d.device_id);
          const display = entry?.name ?? deviceDisplayName(d);
          const isSelected = !!selected && d.device_id === selected.device_id;
          const isDisabled = opt.movableCount === 0;
          const wakes = !d.online && d.is_remote && deviceWakesOnUse(d);
          const isHere = !!localDeviceId && d.device_id === localDeviceId;
          const partial = opt.movableCount > 0 && opt.skippedCount > 0;
          const stuckNote = !isDisabled && opt.stuckReason ? machineWaitStatusLabel(opt.stuckReason).toLowerCase() : null;
          const note = opt.disabledReason
            ? opt.disabledReason
            : stuckNote
              ? stuckNote
              : wakes
                ? t("wakes")
                : d.reserved_for
                  ? d.reserved_for
                  : d.line_host
                    ? t("line host")
                    : null;
          return (
            <button
              key={d.device_id}
              type="button"
              disabled={isDisabled}
              onClick={() => {
                onSelect(d.device_id);
                setOpen(false);
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-meta transition-colors hover:bg-sol-bg-alt disabled:cursor-not-allowed disabled:opacity-45 ${isSelected ? "bg-sol-bg-alt/60" : ""} ${quiet ? "opacity-80 hover:opacity-100" : ""}`}
              title={opt.disabledDetail ?? d.reserved_for ?? undefined}
            >
              <Check className={`h-3 w-3 shrink-0 ${isSelected ? "text-sol-green" : "invisible"}`} />
              <DeviceIcon d={d} className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" />
              <span className="min-w-0 flex-1 truncate font-medium text-sol-text">
                {display}
                {entry?.host && <span className="ml-1 font-normal text-sol-text-dim">{entry.host}</span>}
              </span>
              {isHere && !isDisabled && <span className="shrink-0 text-mark text-sol-text-dim">{t("here")}</span>}
              {partial && (
                <span className="shrink-0 text-mark tabular-nums text-sol-text-dim">
                  {opt.movableCount}/{opt.movableCount + opt.skippedCount}
                </span>
              )}
              {note && (
                <span className={`shrink-0 truncate max-w-[100px] text-mark ${stuckNote ? "text-sol-amber" : "text-sol-text-dim"}`}>
                  {note}
                </span>
              )}
              <DeviceDot online={d.online} quiet />
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        <button type="button" className={PICKER_TRIGGER} aria-label={t("Move sessions to machine")} title={selectedLabel ?? undefined}>
          {selected ? (
            <>
              <span className="shrink-0 text-sol-text-dim">{t("Move to")}</span>
              <DeviceDot online={selected.online} quiet />
              <span className="min-w-0 flex-1 truncate text-left font-medium text-sol-text">{selectedLabel}</span>
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate text-left text-sol-text-muted">{t("Move to…")}</span>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 text-sol-text-dim" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[290px] max-w-[calc(100vw-1rem)] p-0">
        <div className="max-h-[min(360px,calc(100dvh-8rem))] overflow-y-auto">
          {renderGroup(t("Your machines"), ownOptions)}
          {renderGroup(t("Team machines"), teamOptions)}
          {renderGroup(t("Reserved & line hosts"), reservedOptions, true)}
        </div>
      </PopoverContent>
    </Popover>
  );
}
