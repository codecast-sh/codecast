"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import { AuthGuard } from "../../components/AuthGuard";
import { PaneLoader } from "../../components/PaneLoader";
import { DashboardLayout } from "../../components/DashboardLayout";
import { fmtDuration, fmtClock } from "../../components/triggerCadence";
// The `--on <event>` vocabulary is shared with the CLI so the two cannot drift.
import {
  TRIGGER_EVENT_SHORTHANDS,
  TRIGGER_EVENT_NAMES,
  TRIGGER_EVENT_LABELS,
  eventFilterForSave,
  isChatTriggerEvent,
  isPageTriggerEvent,
  triggerStoppedByClose,
} from "@codecast/shared/contracts";
import { useLaneMailAbilities } from "../../components/simple/useLaneMail";
import { serverErrorText } from "../../lib/errorCause";
import { copyToClipboard } from "../../lib/utils";
import { ShortcutTooltip } from "../../components/KeyboardShortcutsHelp";
import { isTriggerFailing, isTriggerTerminal, taskDisplayTitle, groupTriggerRowsByHome, type TaskRow, type TriggerRow, type TriggerHomeGroup } from "../../components/triggerTasks";
import { TriggerRowItem, TriggerHomeHeader } from "../../components/TriggerRow";
import { HorizonRail } from "../../components/triggers/HorizonRail";
import { EMPTY_FILTERS, filtersActive, matchesFilters, type Filters } from "./triggerFilters";
import { useAgentDefinitions } from "../../hooks/useSyncAgentDefinitions";
import { usePausedRunsGoing } from "../../hooks/usePausedRunGoing";
import { useTriggers, fetchTriggerRuns, isHistoryCut, useSyncTriggerHistory } from "../../hooks/useSyncTriggers";
import { openRunInStore } from "../../components/TriggerRunHistory";
import { SelectBox } from "../../components/ui/select-box";
import { SegmentedToggle } from "../../components/SegmentedToggle";
import { useInboxStore, useTrackedStore, filterInboxScopeFromState, type TriggerEdit } from "../../store/inboxStore";
import { runValuesOf, triggerFormFields } from "./triggerFormFields";
import { definitionLimits, formRefusal, pinEdit, pinForAgent, pinOf, readOnlyOffered, samePin, type TriggerPin } from "./triggerFormCheck";
import { deriveInitial, parseDuration, type SchedKind } from "./triggerSchedule";
import { AgentRow, FormRow, RunsAsRow, RunsOnRow } from "./TriggerFormRows";
import { agentTakesPin } from "../../lib/triggerPicks";
import { gestureToast, gestureToastOnceSaved } from "../../store/undoStack";
import { isRefusedDispatchError } from "../../store/mutativeMiddleware";
import { isTriggerEditable } from "../../lib/triggerEditable";
import {
  Clock,
  Plus,
  Zap,
  Repeat,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  CheckCircle2,
  Search,
  ListFilter,
  Pencil,
  Terminal,
  X,
} from "lucide-react";
import { PageFrame, PageHeader } from "../../components/ui/page-header";
import { TriggersLegacyHeader } from "./TriggersLegacyHeader";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { triggerClientOf, triggerPinLabel, triggerRunsInSession } from "@codecast/shared/contracts/triggerAgent";
import { useT } from "../../hooks/useI18n";
import { FeatureUpsell } from "../../components/agentFeatures/FeatureUpsell";
import { Button } from "../../components/ui/button";
import { SwitchReview } from "../../components/consequential/ConsequentialSwitch";
import { useRunCost } from "../../components/consequential/useRunCost";
import { newTriggerLedger } from "../../components/work/startLedgers";
import { modernButton, modernChip, modernField, modernLook, modernToneOf } from "../../components/ui/modernLook";
const api = _api as any;

function projectName(path?: string): string {
  if (!path) return "";
  return path.split("/").filter(Boolean).pop() || path;
}

// Open a task's latest run at the message that triggered it. The precise target
// comes from a one-shot webListRuns fetch on click (an always-visible surface
// can't afford a standing subscription per task), then it rides the same store
// deep-link channel as the run-history list. Falls back to just opening the
// run's conversation when the history can't be enumerated.
//
// Shared by every surface that points at a run — the rail's dots and the failure
// banner — so "show me what happened" behaves the same wherever it's offered.
function useOpenLatestRun() {
  const router = useRouter();
  const convex = useConvex();
  return useCallback(async (task: any) => {
    try {
      const runs = await fetchTriggerRuns(convex, task._id);
      const run = runs?.[0]; // newest first — the dot is the latest run
      if (run) {
        openRunInStore(run);
        router.push(`/inbox?s=${run._id}`);
        return;
      }
    } catch {
      // fall through to the coarse target
    }
    if (task.last_run_conversation_id) {
      useInboxStore.getState().requestNavigate(task.last_run_conversation_id);
      router.push(`/inbox?s=${task.last_run_conversation_id}`);
    }
  }, [convex, router]);
}

// The rail's past dots open the latest run through the page's navigation.
function PageHorizonRail({ tasks, now }: { tasks: any[]; now: number }) {
  const openPastRun = useOpenLatestRun();
  return <HorizonRail tasks={tasks} now={now} onOpenPastRun={openPastRun} />;
}

// ── Schedule composer (create / edit / duplicate) ──

/** Why a run field is locked for a viewer who does not own the trigger. */
const LOCKED_TITLE = "Only its owner can change this";

/** The form's example once the person's mail is connected. */
const MAIL_ROUTINE_PLACEHOLDER = 'What should the assistant do? e.g. "Summarize my unread mail and flag anything urgent"';

export function TriggerForm({ onClose, editTask, seedTask, embedded }: {
  onClose: () => void;
  editTask?: any;
  seedTask?: any;
  embedded?: boolean;
}) {
  const t = useT();
  const isEdit = !!editTask;
  const source = editTask ?? seedTask;
  const definition = useAgentDefinitions().find((d) => d.name === source?.agent_definition);
  // A trigger that names no agent of its own runs the one its definition picks.
  const definedAgent = source && !source.agent_type ? definition?.agent : undefined;
  const init = useMemo(() => { const i = deriveInitial(source); return definedAgent ? { ...i, agent: definedAgent as string } : i; }, [source, definedAgent]);
  // What a trigger runs (prompt, agent, read-only, checkout) is its owner's to
  // change; a teammate may still retitle and reschedule it.
  const viewerId = useTrackedStore([(s) => s.currentUser?._id]).currentUser?._id;
  const runLocked = isEdit && !!viewerId && String(editTask.user_id) !== String(viewerId);
  const create = useMutation(api.agentTasks.webCreate);
  const [prompt, setPrompt] = useState(init.prompt);
  const [title, setTitle] = useState(init.title);
  const [kind, setKind] = useState<SchedKind>(init.kind);
  const [duration, setDuration] = useState(init.duration);
  const [eventKey, setEventKey] = useState(init.eventKey);
  const [mode, setMode] = useState<"propose" | "apply">(init.mode);
  const [pickedAgent, setAgent] = useState<string>();
  const agent = pickedAgent ?? init.agent;
  const [project, setProject] = useState(init.project);
  const [submitting, setSubmitting] = useState(false);
  // The pin the person picked and the agent it was picked for: it counts for that agent alone, and the trigger's own stands
  // everywhere else. The server's refusal (a limit only it holds) stays in the form.
  const [pick, setPick] = useState<{ agent: string; pin: TriggerPin }>();
  const pickedPin = pick?.agent === agent ? pick.pin : undefined;
  const [refusedBy, setRefusedBy] = useState<{ reason: string; choice: string } | null>(null);
  // A new trigger spends agent runs: Set trigger opens the shared review and
  // only its confirm creates. Saving an edit stays one press.
  // It holds the pin that review shows. One the copy keeps from its original (`copied`) is made only while the original still has it.
  const [reviewing, setReviewing] = useState<{ pin: TriggerPin; copied: boolean } | null>(null);
  const runCost = useRunCost(null);
  // A routine for the hosted assistant, being edited or copied: its home is a
  // hosted conversation. It takes no agent or project and runs on a schedule
  // only (webCreate starts its home conversation).
  const hostedRoutine = (editTask ?? seedTask)?.hosted_home === true;
  const liveSource = useTrackedStore([(s) => (source?._id ? s.agentTasks[source._id] : undefined)]).agentTasks[source?._id];
  const pinBefore = pinOf(isEdit ? source : liveSource ?? source); // names reach only the trigger's owner: a teammate's row says "pinned" and no more
  const inSession = isEdit && triggerRunsInSession(editTask); // a copy runs in sessions of its own
  // A pin is for the agent it was made for: a change of agent takes off what the new one cannot hold (the server refuses it),
  // and an agent the form can pick no pin for sends none. A row stored with both keeps them until its agent or pin is touched,
  // and a pin the form cannot draw (one of another agent, or one whose profile is gone) stays, shown, until the person picks another choice.
  const agentMoved = agent !== init.agent;
  const heldPin = agentMoved ? pinForAgent(agent, pinBefore) : pinBefore;
  const takesPin = !hostedRoutine && (agentTakesPin(agent) || !!triggerPinLabel(heldPin));
  const pin = takesPin ? pickedPin ?? heldPin : {};
  const droppedPin = agentMoved ? pinOf(Object.fromEntries(Object.entries(pinBefore).filter(([k, v]) => pin[k as keyof TriggerPin] !== v))) : {}; // what the change of agent takes off
  // Where the run may start: the machine an edited trigger is bound to, else the folder typed, else (a project's own folder) unknown. A copy is bound to no machine and is not the project's.
  const where = { bound: isEdit ? editTask?.created_device_id : undefined, path: project, project: isEdit && !!editTask?.project_id };
  const refusal = hostedRoutine ? null : formRefusal(init, { agent, mode }, { before: pinBefore, after: pin }, { isEdit, storedAgent: editTask?.agent_type, definition });
  // What the server refused is that agent, mode and pin together: a change to any of them takes its sentence away.
  const choice = JSON.stringify([agent, mode, pin.cc_account, pin.claude_profile, pin.codex_profile, pin.opencode_profile]);
  const serverReason = refusedBy?.choice === choice ? refusedBy.reason : "";
  // A mail example only once mail is connected (lane.ts firstAsks' rule).
  const mailAbilities = useLaneMailAbilities();

  // Suggest project paths from sessions already in the store — same data the
  // sidebar's workspace list derives from, without re-running its grouping.
  // Read once when the form opens: a subscription to `s.sessions` re-rendered
  // the form on every session heartbeat.
  const [projectOptions] = useState(() => {
    const seen = new Map<string, number>();
    // Scoped enumeration: cached sessions from other scopes/teams must not
    // leak their project paths into this workspace's suggestions.
    for (const s of Object.values(filterInboxScopeFromState(useInboxStore.getState()))) {
      const p = (s as any)?.project_path;
      if (!p) continue;
      const u = (s as any)?.updated_at ?? 0;
      if ((seen.get(p) ?? 0) < u) seen.set(p, u);
    }
    return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p).slice(0, 12);
  });

  const parsed = parseDuration(duration);
  const needsDuration = kind === "in" || kind === "every";
  const valid = prompt.trim().length > 0 && (!needsDuration || parsed !== undefined) && !refusal;

  const preview = !needsDuration
    ? null
    : parsed === undefined
      ? "format: 30m, 2h, 1d"
      : kind === "in"
        ? `runs at ${fmtClock(Date.now() + parsed)}`
        : `every ${fmtDuration(parsed)}, first run ${fmtClock(Date.now() + parsed)}`;

  const press = () => {
    if (!valid || submitting) return;
    if (isEdit) void submit();
    else setReviewing({ pin, copied: !pickedPin });
  };

  const submit = async (reviewed?: { pin: TriggerPin; copied: boolean }) => {
    if (!valid || submitting) return;
    setSubmitting(true);
    setRefusedBy(null);
    try {
      const args: TriggerEdit & Record<string, any> = triggerFormFields(init, { prompt, title, mode, agent, project }, { isEdit, hosted: hostedRoutine, copied: seedTask });
      if (kind === "on") {
        args.schedule_type = "event";
        // Keeps a --source or --repo the trigger was armed with; the form
        // offers only the event, and saving must not widen it.
        args.event_filter = eventFilterForSave(eventKey, (editTask ?? seedTask)?.event_filter);
      } else if (kind === "every") {
        args.schedule_type = "recurring";
        args.interval_ms = parsed;
        args.run_at = Date.now() + parsed!;
      } else {
        args.schedule_type = "once";
        args.run_at = kind === "in" ? Date.now() + parsed! : Date.now();
      }
      if (isEdit) Object.assign(args, pinEdit(pinBefore, pin));
      if (isEdit) {
        // Through the store: the edit paints at once and is one undo.
        const state = useInboxStore.getState();
        const row = state.agentTasks[editTask._id] ?? state.foreignTriggers[editTask._id];
        if (!isTriggerEditable((row ?? editTask).status)) { toast.error("Can't edit — it may be running or finished"); return; }
        // A definition's limits on the client are the server's to judge: what they refuse is awaited, so the form stays open with its text.
        if (editTask.agent_definition && ["agent_type", "mode", "cc_account", "claude_profile", "codex_profile", "opencode_profile"].some((k) => k in args)) {
          // A write parked while offline is still on its way, so only a refusal keeps the form open.
          await gestureToastOnceSaved(t("Saved"), () => state.editTriggerChecked(editTask._id, args).catch((e: unknown) => { if (isRefusedDispatchError(e)) throw e; }));
        } else gestureToast("Saved", () => state.editTrigger(editTask._id, args));
      } else {
        if (!reviewed?.copied) Object.assign(args, reviewed?.pin);
        await create(seedTask?._id && !hostedRoutine ? { ...args, copy_of: { task_id: seedTask._id, ...(reviewed?.copied ? reviewed.pin : {}) } } : args);
        toast.success(kind === "now" ? "Runs within a minute" : "Trigger set");
      }
      onClose();
    } catch (e) {
      // The server's refusal is the sentence to show, whoever the trigger is for, and the form keeps what was typed.
      const reason = serverErrorText(e);
      setRefusedBy({ reason, choice });
      toast.error(isEdit ? "Failed to save" : "Failed to set trigger", reason ? { description: reason } : undefined);
    } finally {
      setSubmitting(false);
    }
  };

  const bareInput =
    "bg-transparent py-2 text-xs text-sol-text placeholder:text-sol-text-dim focus:outline-none";
  // A hosted routine asks what to do with what it finds as a positive choice:
  // report back, or act (approvals still guard every send and change).
  const hostedModeChoice = (
    <div role="radiogroup" aria-label="What to do" className="flex flex-col gap-1.5 py-2">
      {([["propose", "Just tell me what you find"], ["apply", "Go ahead and do it (I'll still ask before sending or changing anything)"]] as const).map(([value, label]) => (
        <label key={value} className="inline-flex items-start gap-2 text-[13px] text-sol-text cursor-pointer select-none">
          <input type="radio" name="routine-mode" checked={mode === value} onChange={() => setMode(value)} className="mt-[3px] accent-sol-orange" />
          {label}
        </label>
      ))}
    </div>
  );
  // Beside the agent, for a client that can hold it (or a run that already is read-only, to turn off).
  const readOnlyBox = !readOnlyOffered(agent, mode) ? <span className="text-meta text-sol-text-dim">{t("read-only: claude only")}</span> : (
    <label className={`inline-flex items-center gap-1.5 py-1 text-xs text-sol-text-muted select-none ${runLocked ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`} title={runLocked ? LOCKED_TITLE : undefined}>
      <input
        type="checkbox"
        disabled={runLocked}
        checked={mode === "propose"}
        onChange={(e) => setMode(e.target.checked ? "propose" : "apply")}
        className="accent-sol-cyan"
      />
      {t("read-only: report, don't change anything")}
    </label>
  );

  return (
    // Standalone: a band between hairlines on the page. Embedded: sits under
    // the row's own divider. Either way, nothing inside draws a box; the
    // primary button is the page's one fill.
    <div className={embedded ? "pt-1" : "border-t border-sol-border/40 pt-1 mb-6"}>
      {isEdit && (
        <div className="flex items-center gap-1.5 text-mark uppercase tracking-widest text-sol-cyan pt-2 pb-1">
          <Pencil className="w-3 h-3" /> {t("Editing trigger")}
          {runLocked && <span className="normal-case tracking-normal text-sol-text-dim">{t("Only its owner can change what it runs")}</span>}
        </div>
      )}
      <FormRow label="Prompt">
        <textarea
          autoFocus={!runLocked}
          disabled={runLocked}
          title={runLocked ? LOCKED_TITLE : undefined}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); press(); }
            if (e.key === "Escape") onClose();
          }}
          placeholder={hostedRoutine && mailAbilities.connected ? MAIL_ROUTINE_PLACEHOLDER : 'What should the agent do? e.g. "Check if CI is green on main and report"'}
          rows={3}
          className={`w-full ${bareInput} text-sm leading-relaxed resize-none disabled:text-sol-text-muted disabled:cursor-not-allowed`}
        />
      </FormRow>
      <FormRow label="Title">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Optional: named from the prompt"
          className={`w-full ${bareInput}`}
        />
      </FormRow>
      <FormRow label="When">
        <SegmentedToggle
          variant="bare"
          value={kind}
          onChange={(k) => setKind(k as SchedKind)}
          items={[
            { key: "now", label: "now" },
            { key: "in", label: "in…" },
            { key: "every", label: "every…" },
            ...(hostedRoutine ? [] : [{ key: "on", label: "on event" }]),
          ]}
        />
        {needsDuration && (
          <span className="inline-flex items-center gap-2">
            <input
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
              aria-invalid={parsed === undefined}
              className={`w-14 ${bareInput} font-mono border-b ${
                parsed === undefined ? "border-sol-red text-sol-red" : "border-sol-border/60 focus:border-sol-cyan"
              }`}
            />
            <span className={`text-meta ${parsed === undefined ? "text-sol-red" : "text-sol-text-dim"}`}>{preview}</span>
          </span>
        )}
        {kind === "on" && (
          <SelectBox variant="bare" value={eventKey} onChange={(e) => setEventKey(e.target.value)}>
            {TRIGGER_EVENT_NAMES.filter((k) => !(isChatTriggerEvent(k) || isPageTriggerEvent(k)) || k === eventKey).map((k) => (
              <option key={k} value={k}>{TRIGGER_EVENT_LABELS[k] ?? k}</option>
            ))}
          </SelectBox>
        )}
      </FormRow>
      {hostedRoutine && <FormRow label="Then">{hostedModeChoice}</FormRow>}
      {!hostedRoutine && (
        <AgentRow agent={agent} locked={runLocked} lockedTitle={LOCKED_TITLE} onChange={setAgent}>{readOnlyBox}</AgentRow>
      )}
      {!hostedRoutine && source?.agent_definition && <RunsAsRow name={source.agent_definition} limits={definitionLimits(definition)} />}
      {!hostedRoutine && (
        <RunsOnRow
          agent={agent}
          where={where}
          session={inSession}
          takesPin={takesPin}
          pin={pin}
          held={heldPin}
          hidden={isEdit && source?.pinned === true}
          dropped={triggerPinLabel(droppedPin) && t("{pin} comes off", { pin: triggerPinLabel(droppedPin)! })}
          locked={runLocked}
          onPick={(next) => setPick(samePin(next, heldPin) ? undefined : { agent, pin: next })}
        />
      )}
      {(refusal || serverReason) && <p role="alert" className="py-2 pl-[5.75rem] text-meta text-sol-red">{refusal ?? serverReason}</p>}
      {!hostedRoutine && (
        <FormRow label="Project">
          <input
            value={project}
            disabled={runLocked}
            title={runLocked ? LOCKED_TITLE : undefined}
            onChange={(e) => setProject(e.target.value)}
            list="trigger-project-roots"
            placeholder="Optional path"
            className={`w-full ${bareInput} font-mono disabled:text-sol-text-muted disabled:cursor-not-allowed`}
          />
          <datalist id="trigger-project-roots">
            {projectOptions.map((p) => <option key={p} value={p} />)}
          </datalist>
        </FormRow>
      )}

      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 pt-3 pb-1">
        <div className="ml-auto flex items-center gap-3 whitespace-nowrap">
          <button onClick={onClose} className={`text-xs text-sol-text-dim hover:text-sol-text transition-colors ${modernButton({ variant: "ghost", size: "sm" })}`}>
            Cancel
          </button>
          <Button
            variant="cyan"
            size="sm"
            onClick={press}
            disabled={!valid || submitting}
            aria-haspopup={isEdit ? undefined : "dialog"}
          >
            {isEdit
              ? submitting ? "Saving…" : "Save changes"
              : submitting ? "Setting…" : "Set trigger"}
          </Button>
        </div>
      </div>
      {reviewing && (
        <SwitchReview
          ledger={newTriggerLedger({
            title: title.trim() || prompt.trim().split("\n")[0].slice(0, 80),
            cadence: kind === "every" && parsed ? `Every ${fmtDuration(parsed)}`
              : kind === "in" && parsed ? `Once, in ${fmtDuration(parsed)}`
              : kind === "on" ? `On ${TRIGGER_EVENT_LABELS[eventKey] ?? eventKey}`
              : "Now",
            schedule: kind === "every" ? "recurring" : kind === "on" ? "event" : "once",
            intervalMs: kind === "every" ? parsed ?? null : null,
            agent: hostedRoutine ? null : agent,
            definition: !hostedRoutine && source?.agent_definition ? [source.agent_definition, ...definitionLimits(definition)].join(", ") : null,
            pin: triggerPinLabel(reviewing.pin) ?? t("The machine's login"),
            project: hostedRoutine ? null : project.trim() || null,
            applies: mode === "apply" && definition?.mode !== "propose",
            hosted: hostedRoutine,
            firstAt: needsDuration && parsed !== undefined ? Date.now() + parsed : null,
            now: kind === "now",
          }, runCost)}
          onClose={() => setReviewing(null)}
          onConfirm={() => { setReviewing(null); void submit(reviewing); }}
        />
      )}
    </div>
  );
}

// ── Page ──

function Section({ title, count, subtitle, children, defaultOpen = true, more = "" }: {
  title: string;
  count: number;
  more?: string;
  subtitle?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;
  return (
    <div className="mb-6">
      <button
        data-cc-list-section
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-mark font-medium uppercase tracking-widest text-sol-text-dim hover:text-sol-text-muted transition-colors mb-2 select-none w-full modern:text-meta modern:font-semibold modern:normal-case modern:tracking-normal"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        {title}
        <span className="text-sol-text-dim/70 normal-case tracking-normal font-mono">{count}{more}</span>
        {subtitle && (
          <span className="text-sol-text-dim/60 normal-case tracking-normal font-normal ml-1">· {subtitle}</span>
        )}
      </button>
      {open && <div className="flex flex-col border-t border-sol-border/40">{children}</div>}
    </div>
  );
}

// ── Aggregate health stats across all tasks ──

interface SchedStats {
  active: number;
  // The primary split: standing loops vs one-shot runs. Event schedules join
  // neither count (they have their own filter) but are part of `active`.
  recurring: number;
  oneTime: number;
  totalRuns: number;
  // Active triggers whose LAST run failed — i.e. actually in trouble right now.
  // Keyed on last_run_failed, never on retry_count: that counter is the current
  // streak and a recovered trigger keeps its history, so counting it here made
  // one old blip read as "retrying" forever (the rail, which already keys on
  // last_run_failed, disagreed with the banner and the rail was right).
  failing: number;
  nextRunAt: number | null; // soonest upcoming scheduled run
  running: number;
}

function computeStats(all: any[], now: number): SchedStats {
  let active = 0, recurring = 0, oneTime = 0, totalRuns = 0, failing = 0, running = 0;
  let nextRunAt: number | null = null;
  for (const t of all) {
    totalRuns += t.run_count ?? 0;
    const isActive = t.status === "scheduled" || t.status === "running";
    if (isActive) {
      active++;
      if (t.schedule_type === "once") oneTime++;
      else if (t.schedule_type === "recurring") recurring++;
      if (t.status === "running") running++;
      if (isTriggerFailing(t)) failing++;
      if (t.status === "scheduled" && t.run_at && t.run_at > now) {
        if (nextRunAt === null || t.run_at < nextRunAt) nextRunAt = t.run_at;
      }
    }
  }
  return { active, recurring, oneTime, totalRuns, failing, nextRunAt, running };
}

// The overview is one sentence under the title, not a strip of tiles: every
// number here is also said by a section header, a filter pill or a row label,
// so it earns only a line. The clickable parts are the same toggles the filter
// pills drive (type, failing); the rest is plain text.
function OverviewLine({ stats, now, filters, update }: {
  stats: SchedStats;
  now: number;
  filters: Filters;
  update: (patch: Partial<Filters>) => void;
}) {
  const sep = <span className="text-sol-text-dim/60">·</span>;
  const num = "tabular-nums font-medium text-sol-text";
  const toggle = (on: boolean, accent: string) =>
    `inline-flex items-center gap-1 rounded px-1 -mx-1 transition-colors ${
      on ? `${accent} bg-sol-bg-highlight` : "hover:text-sol-text"
    } ${modernButton({ variant: on ? "soft" : "ghost", tone: modernToneOf(accent), size: "xs" }, "modern:mx-0 modern:px-1.5 modern:font-normal")}`;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-sol-text-muted">
      <span><span className={num}>{stats.active}</span> active</span>
      {sep}
      <ShortcutTooltip label="Standing triggers that fire on an interval: click to filter">
        <button
          onClick={() => update({ type: filters.type === "recurring" ? "all" : "recurring" })}
          className={toggle(filters.type === "recurring", "text-sol-violet")}
        >
          <span className={num}>{stats.recurring}</span> recurring
        </button>
      </ShortcutTooltip>
      {sep}
      <ShortcutTooltip label="Triggers that fire once and finish: click to filter">
        <button
          onClick={() => update({ type: filters.type === "once" ? "all" : "once" })}
          className={toggle(filters.type === "once", "text-sol-cyan")}
        >
          <span className={num}>{stats.oneTime}</span> one-time
        </button>
      </ShortcutTooltip>
      {stats.running > 0 ? (
        <>
          {sep}
          <span className="text-sol-green">
            <span className="tabular-nums font-medium">{stats.running}</span> running now
          </span>
        </>
      ) : stats.nextRunAt ? (
        <>
          {sep}
          <span className="text-sol-cyan">next in <span className="tabular-nums font-medium">{fmtDuration(Math.max(stats.nextRunAt - now, 0))}</span></span>
        </>
      ) : null}
      {sep}
      {stats.failing > 0 ? (
        <ShortcutTooltip label="Triggers whose last run failed: click to filter">
          <button
            onClick={() => update({ failing: !filters.failing })}
            className={toggle(filters.failing, "text-sol-red")}
          >
            <AlertTriangle className="w-3 h-3 text-sol-red" />
            <span className={`${num} text-sol-red`}>{stats.failing}</span>
            <span className="text-sol-red">failed last run</span>
          </button>
        </ShortcutTooltip>
      ) : (
        <span className="inline-flex items-center gap-1 text-sol-green">
          <CheckCircle2 className="w-3 h-3" /> healthy
        </span>
      )}
    </div>
  );
}

// Every trigger listed here is a button: the point of telling someone a run
// failed is to hand them the run. Each row opens the failed run itself — the
// same target the rail's red dot uses — so the error is one click from what
// went wrong, not a dead-end notice.
function AttentionBanner({ tasks }: { tasks: any[] }) {
  const openRun = useOpenLatestRun();
  if (tasks.length === 0) return null;
  const plural = tasks.length === 1;
  // The count already sits in the overview line; this band carries the names.
  // Grounded: a left bar on the column edge and a tint, no rounded island.
  return (
    <div className="flex items-start gap-2.5 border-l-2 border-sol-red bg-sol-red/[0.06] pl-3 pr-3 py-2 mt-3">
      <div className="min-w-0 text-xs flex-1">
        <span className="text-sol-red font-medium">
          Failed on {plural ? "its" : "their"} last run
        </span>
        <div className="mt-0.5 flex flex-col items-start gap-0.5">
          {tasks.slice(0, 3).map((t) => (
            <button
              key={t._id}
              onClick={() => openRun(t)}
              aria-label={`Open failed run: ${taskDisplayTitle(t)}`}
              className="group max-w-full truncate text-left rounded -mx-1 px-1 py-0.5 text-sol-text-dim hover:bg-sol-red/10 hover:text-sol-text transition-colors cursor-pointer modern:min-h-6 modern:rounded-control modern:px-1.5"
            >
              <span className="text-sol-text-muted group-hover:text-sol-text underline decoration-dotted decoration-sol-text-dim/50 underline-offset-2">
                {taskDisplayTitle(t)}
              </span>
              {t.retry_count > 0 && ` — retry ${t.retry_count}`}
              {t.last_run_summary ? ` · ${t.last_run_summary.replace(/^Failed:?\s*/, "")}` : ""}
            </button>
          ))}
          {tasks.length > 3 && (
            <span className="text-sol-text-dim px-1">+{tasks.length - 3} more</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Filtering ──

// The type filter is text that takes its cadence color when on (violet loops,
// cyan one-shots, yellow event hooks) — click filters, click again clears.
// Same toggle the overview line's recurring/one-time words drive.
const TYPE_TOGGLES: { key: string; label: string; Icon: any; on: string }[] = [
  { key: "recurring", label: "recurring", Icon: Repeat, on: "text-sol-violet" },
  { key: "once", label: "one-time", Icon: Clock, on: "text-sol-cyan" },
  { key: "event", label: "event", Icon: Zap, on: "text-sol-yellow" },
];

// Palette grammar: the search is bare text on a hairline that turns cyan on
// focus, and every filter beneath it is text — toggles that take color when
// on, selects as value plus chevron, a ghost icon for grouping. No control
// draws its own box; the bar's rules are the only lines.
type Grouping = "session" | "project" | "none";

function FilterBar({ filters, update, projects, agents, hasEvent, shown, total, grouping, setGrouping }: {
  filters: Filters;
  update: (patch: Partial<Filters>) => void;
  projects: string[];
  agents: string[];
  hasEvent: boolean;
  shown: number;
  total: string;
  grouping: Grouping;
  setGrouping: (v: Grouping) => void;
}) {
  const active = filtersActive(filters);
  return (
    <div className="sticky top-0 z-20 mb-2 bg-sol-bg/85 backdrop-blur border-b border-sol-border/40">
      <div className="relative border-b border-sol-border/40 focus-within:border-sol-cyan/70 transition-colors modern:my-2 modern:border-b-0">
        <Search className="absolute left-0 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-sol-text-dim pointer-events-none modern:left-2.5" />
        <input
          id="trigger-search"
          value={filters.search}
          onChange={(e) => update({ search: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              update({ search: "" });
              e.currentTarget.blur();
            }
          }}
          placeholder="Search title, prompt, last result…"
          className={`w-full bg-transparent pl-6 pr-6 py-2.5 text-xs text-sol-text placeholder:text-sol-text-dim focus:outline-none ${modernLook(modernField, "modern:h-control-md modern:border modern:pl-8 modern:pr-8 modern:py-0 modern:text-ui")}`}
        />
        {filters.search && (
          <ShortcutTooltip label="Clear search">
            <button
              onClick={() => update({ search: "" })}
              aria-label="Clear search"
              className={`absolute right-0 top-1/2 -translate-y-1/2 text-sol-text-dim hover:text-sol-text ${modernButton({ variant: "ghost", size: "icon-xs" }, "modern:right-1")}`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </ShortcutTooltip>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-meta">
        <div className="flex items-center gap-3">
          {TYPE_TOGGLES.filter((p) => p.key !== "event" || hasEvent).map(({ key, label, Icon, on }) => (
            <button
              key={key}
              onClick={() => update({ type: filters.type === key ? "all" : key })}
              aria-pressed={filters.type === key}
              className={`inline-flex items-center gap-1 py-1 font-medium transition-colors ${
                filters.type === key ? on : "text-sol-text-dim hover:text-sol-text"
              } ${modernChip({ active: filters.type === key })}`}
            >
              <Icon className="w-3 h-3" />
              {label}
            </button>
          ))}
        </div>
        <SelectBox variant="bare" className="text-meta" value={filters.mode} onChange={(e) => update({ mode: e.target.value })}>
          <option value="all">all modes</option>
          <option value="apply">makes changes</option>
          <option value="propose">read-only</option>
        </SelectBox>
        {projects.length > 1 && (
          <SelectBox variant="bare" className="text-meta" value={filters.project} onChange={(e) => update({ project: e.target.value })}>
            <option value="all">all projects</option>
            {projects.map((p) => <option key={p} value={p}>{projectName(p)}</option>)}
          </SelectBox>
        )}
        {agents.length > 0 && (
          <SelectBox variant="bare" className="text-meta" value={filters.agent} onChange={(e) => update({ agent: e.target.value })}>
            <option value="all">all agents</option>
            <option value="claude">claude</option>
            {agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </SelectBox>
        )}
        {/* The same grouping the inbox roster uses — by the session each
            trigger fires into — is the default; project and flat are a
            click away. */}
        <span className="inline-flex items-center gap-1.5 text-sol-text-dim">
          <span>by</span>
          <SegmentedToggle
            variant="bare"
            value={grouping}
            onChange={(g) => setGrouping(g as Grouping)}
            items={[
              { key: "session", label: "session" },
              { key: "project", label: "project" },
              { key: "none", label: "none" },
            ]}
          />
        </span>
        {active && (
          <span className="ml-auto inline-flex items-center gap-2 text-sol-text-dim">
            <span className="tabular-nums">{shown} of {total}</span>
            <button onClick={() => update(EMPTY_FILTERS)} className="hover:text-sol-text underline underline-offset-2">
              clear
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

// ── Rows ──

// The inline editor (edit / duplicate) is the ONE thing a row unfolds on this
// page; reading — last result, run history, prompt — is the trigger page's
// job, one click on the row away. Row-local form state lives here, keyed by
// task id, so a deep link (?task=X&edit=1 from the trigger page's Edit verb,
// or &duplicate=1 from the palette) can open it from above.
type RowForm = { id: string; mode: "edit" | "duplicate" } | null;

function PageRow({ task, isNext, form, setForm, deepLinked }: {
  task: TaskRow;
  isNext?: boolean;
  form: RowForm;
  setForm: (f: RowForm) => void;
  deepLinked: boolean;
}) {
  const router = useRouter();
  const deleteTrigger = useInboxStore((st) => st.deleteTrigger);
  const rowRef = useRef<HTMLDivElement>(null);
  // Scroll the deep-linked row into view when it BECOMES the target — a later
  // click on another trigger changes only the query on this mounted page.
  useWatchEffect(() => {
    if (deepLinked) rowRef.current?.scrollIntoView({ block: "center" });
  }, [deepLinked]);
  // openId only feeds the row's "active session" tint, which this page never
  // shows (no activeSessionId here): the row's click opens the trigger page.
  const row = useMemo<TriggerRow>(
    () => ({ task, openId: task.originating_conversation_id ?? task.last_run_conversation_id, unread: false }),
    [task],
  );
  const terminal = isTriggerTerminal(task.status);
  const mode = form?.id === task._id ? form.mode : null;
  return (
    <div ref={rowRef}>
      <TriggerRowItem
        row={row}
        variant="page"
        isNext={isNext}
        highlighted={deepLinked && !mode}
        onOpen={() => router.push(`/triggers/${task.short_id ?? task._id}`)}
        onEdit={() => setForm({ id: task._id, mode: "edit" })}
        onDuplicate={() => setForm({ id: task._id, mode: "duplicate" })}
        onDelete={terminal ? () => { deleteTrigger(task._id); toast.success("Deleted"); } : undefined}
      />
      {mode && (
        <div className="px-4 pb-3 border-b border-sol-border/40 bg-sol-bg-alt/25 animate-fadeSlideIn">
          <TriggerForm
            embedded
            editTask={mode === "edit" ? task : undefined}
            seedTask={mode === "duplicate" ? task : undefined}
            onClose={() => setForm(null)}
          />
        </div>
      )}
    </div>
  );
}

// The band above a group of rows — a project, a day, a home session.
const bandCls = "flex items-center gap-1.5 text-meta text-sol-text-dim py-1.5 px-4 bg-sol-bg-alt/30 border-b border-sol-border/40";

function groupByProjectPath(tasks: TaskRow[]): [string, TaskRow[]][] {
  const groups = new Map<string, TaskRow[]>();
  for (const t of tasks) {
    const key = t.project_path || "— no project";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
}

// A home-session header for the page: the roster's header, fed from the
// store's session row so the state word and dot are live.
function PageHomeHeader({ group, now, showProject }: { group: TriggerHomeGroup; now: number; showProject: boolean }) {
  const router = useRouter();
  const home = useInboxStore((st) => (group.homeId ? st.sessions[group.homeId] : undefined));
  const first = group.rows[0].task;
  const open = () => {
    const id = group.homeId ?? first.last_run_conversation_id ?? first.created_by_conversation_id;
    if (id) router.push(`/conversation/${id}`);
  };
  return <TriggerHomeHeader group={group} home={home} now={now} isActive={false} showProject={showProject} onOpen={open} size="md" />;
}

type RowListProps = {
  tasks: TaskRow[];
  now: number;
  grouping: Grouping;
  nextId?: string;
  form: RowForm;
  setForm: (f: RowForm) => void;
  deepLinkId?: string;
  showProject: boolean;
};

function RowList({ tasks, now, grouping, nextId, form, setForm, deepLinkId, showProject }: RowListProps) {
  const isTarget = (t: TaskRow) => !!deepLinkId && (deepLinkId === t._id || deepLinkId.toLowerCase() === t.short_id);
  const rowOf = (t: TaskRow) => (
    <PageRow key={t._id} task={t} isNext={t._id === nextId} form={form} setForm={setForm} deepLinked={isTarget(t)} />
  );
  if (grouping === "none") return <>{tasks.map(rowOf)}</>;
  if (grouping === "project") {
    return (
      <>
        {groupByProjectPath(tasks).map(([proj, rows]) => (
          <div key={proj} className="flex flex-col">
            <div className={bandCls}>
              {proj.startsWith("—") ? proj : projectName(proj)}
              <span className="font-mono text-sol-text-dim/60">{rows.length}</span>
            </div>
            {rows.map(rowOf)}
          </div>
        ))}
      </>
    );
  }
  const groups = groupTriggerRowsByHome(tasks.map((task) => ({ task, unread: false })));
  return (
    <>
      {groups.map((g) => (
        <div key={g.key} className="flex flex-col">
          <PageHomeHeader group={g} now={now} showProject={showProject} />
          {g.rows.map((r) => rowOf(r.task))}
        </div>
      ))}
    </>
  );
}

// ── History: analytics + day-grouped, paginated finished runs ──

function dayBucket(ts: number, now: number): string {
  const startOfDay = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Earlier this week";
  if (days < 30) return "Earlier this month";
  return "Older";
}

const DAY_ORDER = ["Today", "Yesterday", "Earlier this week", "Earlier this month", "Older"];

function groupByDay(tasks: TaskRow[], now: number): [string, TaskRow[]][] {
  const groups = new Map<string, TaskRow[]>();
  for (const t of tasks) {
    const key = dayBucket(t.last_run_at ?? t.created_at, now);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  return DAY_ORDER.filter((k) => groups.has(k)).map((k) => [k, groups.get(k)!]);
}

const HISTORY_PAGE = 25;

function HistoryBody({ tasks, more, now, grouping, form, setForm, deepLinkId }: {
  tasks: TaskRow[];
  // "+" when the server cut the history, so these counts are a floor.
  more: string;
  now: number;
  grouping: Grouping;
  form: RowForm;
  setForm: (f: RowForm) => void;
  deepLinkId?: string;
}) {
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [limit, setLimit] = useState(HISTORY_PAGE);

  // One its session's close stopped is neither: it never got to finish.
  const stopped = useMemo(() => tasks.filter((t) => triggerStoppedByClose(t) !== null).length, [tasks]);
  const succeeded = useMemo(() => tasks.filter((t) => t.status === "completed").length, [tasks]) - stopped;
  const finished = tasks.length - stopped;
  const failed = finished - succeeded;
  const rate = finished ? Math.round((succeeded / finished) * 100) : 0;

  const shown = failuresOnly ? tasks.filter((t) => t.status === "failed") : tasks;
  const visible = shown.slice(0, limit);
  const rowOf = (t: TaskRow) => (
    <PageRow
      key={t._id}
      task={t}
      form={form}
      setForm={setForm}
      deepLinked={!!deepLinkId && (deepLinkId === t._id || deepLinkId.toLowerCase() === t.short_id)}
    />
  );

  return (
    <div className="flex flex-col">
      {/* success / failure proportion — a text line and a thin bar, no box */}
      <div className="px-4 py-2.5 border-b border-sol-border/40">
        <div className="flex items-center justify-between text-meta mb-1.5">
          <span className="text-sol-text-dim">
            <span className="text-sol-green">{succeeded}{more} succeeded</span>
            {failed > 0 && <> · <span className="text-sol-red">{failed}{more} failed</span></>}
            {stopped > 0 && <> · {stopped}{more} stopped by a close</>}
          </span>
          <span className="text-sol-text-muted tabular-nums">{rate}% success{more && ` in the newest ${tasks.length}`}</span>
        </div>
        <div className="h-1.5 rounded-full bg-sol-bg-alt overflow-hidden flex">
          <div className="bg-sol-green/70 h-full transition-all" style={{ width: `${(succeeded / Math.max(finished, 1)) * 100}%` }} />
          <div className="bg-sol-red/70 h-full transition-all" style={{ width: `${(failed / Math.max(finished, 1)) * 100}%` }} />
        </div>
      </div>

      {failed > 0 && (
        <div className="flex items-center gap-2 px-4 py-2 border-b border-sol-border/40">
          <button
            onClick={() => setFailuresOnly((v) => !v)}
            className={`inline-flex items-center gap-1 text-meta rounded-md px-2 py-1 transition-colors ${
              failuresOnly
                ? "text-sol-red bg-sol-red/15"
                : "bg-sol-bg-alt text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight"
            } ${modernButton({ variant: failuresOnly ? "soft" : "secondary", tone: "red", size: "xs" })}`}
          >
            <AlertTriangle className="w-3 h-3" /> failures only
          </button>
        </div>
      )}

      {shown.length === 0 ? (
        <p className="text-meta text-sol-text-dim py-3 px-4">No failures — every finished run succeeded.</p>
      ) : grouping === "project" ? (
        groupByProjectPath(visible).map(([proj, rows]) => (
          <div key={proj} className="flex flex-col">
            <div className={bandCls}>
              {proj.startsWith("—") ? proj : projectName(proj)}
              <span className="font-mono text-sol-text-dim/60">{rows.length}</span>
            </div>
            {rows.map(rowOf)}
          </div>
        ))
      ) : (
        // Finished runs read by day, whichever grouping the live list uses —
        // a finished one-time's home session is history too.
        groupByDay(visible, now).map(([label, rows]) => (
          <div key={label} className="flex flex-col">
            <div className={bandCls}>{label}<span className="font-mono text-sol-text-dim/60">{rows.length}</span></div>
            {rows.map(rowOf)}
          </div>
        ))
      )}

      {shown.length > limit && (
        <button
          onClick={() => setLimit((l) => l + HISTORY_PAGE)}
          className="self-start text-meta text-sol-cyan hover:underline underline-offset-2 mt-2 px-4"
        >
          show {Math.min(HISTORY_PAGE, shown.length - limit)} more · {shown.length - limit}{more} hidden
        </button>
      )}
    </div>
  );
}

function FilteredEmpty({ onClear }: { onClear: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      <ListFilter className="w-7 h-7 text-sol-text-dim" />
      <p className="text-sm text-sol-text-muted">No triggers match these filters</p>
      <button
        onClick={onClear}
        className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-sol-bg-alt text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight transition-colors ${modernButton({ variant: "outline", size: "sm" })}`}
      >
        Clear filters
      </button>
    </div>
  );
}

function TriggersContent() {
  // Store-fed (hooks/useSyncTriggers): the list paints from the cached roster
  // synchronously; the feeder keeps it fresh. `undefined` only while the cache
  // is empty AND the first answer is in flight.
  const { tasks: taskRows, ready: tasksReady } = useTriggers();
  // The app-wide feed carries armed triggers and a recent tail; this page shows finished history too.
  useSyncTriggerHistory();
  const tasks: TaskRow[] | undefined = tasksReady || taskRows.length > 0 ? taskRows : undefined;
  // Deep links, read REACTIVELY (tab-context searchParams): the tab shell
  // keeps this page mounted, so a later click on another trigger changes only
  // the query. ?new=1 (the dock's "+ New") lands with the create form open;
  // ?task=<id|tr-N> scrolls to that row; &edit=1 / &duplicate=1 open its form.
  const searchParams = useSearchParams();
  const deepLinkId = searchParams.get("task") ?? undefined;
  const deepLinkMode = searchParams.get("edit") === "1" ? "edit" : searchParams.get("duplicate") === "1" ? "duplicate" : null;
  const [showForm, setShowForm] = useState(() => searchParams.get("new") === "1");
  // The event a link names (?new=1&on=error_new, an issue's "Add trigger").
  const eventSeed = (on: string | null) => (on && TRIGGER_EVENT_SHORTHANDS[on] ? ({ schedule_type: "event", event_filter: TRIGGER_EVENT_SHORTHANDS[on], prompt: "", title: "" } as const) : null);
  const [formSeed, setFormSeed] = useState<ReturnType<typeof eventSeed>>(() => (searchParams.get("new") === "1" ? eventSeed(searchParams.get("on")) : null));
  const closeForm = () => { setShowForm(false); setFormSeed(null); };
  const [form, setForm] = useState<RowForm>(null);
  useWatchEffect(() => {
    if (searchParams.get("new") !== "1") return;
    setShowForm(true);
    const seed = eventSeed(searchParams.get("on"));
    if (seed) setFormSeed(seed);
  }, [searchParams]);
  // The deep-linked row's form opens once its row can be found — by Convex id
  // or by short id (the palette links by whichever it has).
  useWatchEffect(() => {
    if (!deepLinkId || !deepLinkMode || !tasks) return;
    const target = tasks.find((t) => t._id === deepLinkId || t.short_id === deepLinkId.toLowerCase());
    if (target) setForm({ id: target._id, mode: deepLinkMode });
  }, [deepLinkId, deepLinkMode, tasks === undefined]);
  const [now, setNow] = useState(() => Date.now());

  // Tick so countdowns ("in 23m", "due now") stay live without resubscribing.
  useMountEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  });

  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const update = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const [grouping, setGrouping] = useState<Grouping>("session");

  // Filters drive the list AND the rail so what's shown stays consistent. Stats
  // and the failure banner stay global — they're a health overview of everything.
  const filtered = useMemo(
    () => (tasks ?? []).filter((t) => matchesFilters(t, filters)),
    [tasks, filters]
  );

  const { active, paused, history } = useMemo(() => {
    return {
      // Live runs first, then soonest fire — the roster's order.
      active: filtered
        .filter((t) => t.status === "scheduled" || t.status === "running")
        .sort((a, b) => {
          const ra = a.status === "running" ? 0 : 1, rb = b.status === "running" ? 0 : 1;
          return ra !== rb ? ra - rb : (a.run_at ?? Infinity) - (b.run_at ?? Infinity);
        }),
      paused: filtered.filter((t) => t.status === "paused"),
      history: filtered
        .filter((t) => isTriggerTerminal(t.status))
        .sort((a, b) => (b.last_run_at ?? b.created_at) - (a.last_run_at ?? a.created_at)),
    };
  }, [filtered]);

  const more = useMemo(() => (isHistoryCut(tasks ?? []) ? "+" : ""), [tasks]);
  // "Running now" also counts a paused trigger whose run is still going: its row wears the running dot beside the paused look.
  const pausedRunning = usePausedRunsGoing(tasks ?? []);
  const stats = useMemo(() => { const s = computeStats(tasks ?? [], now); return { ...s, running: s.running + pausedRunning }; }, [tasks, now, pausedRunning]);
  const failingActive = useMemo(
    () => (tasks ?? []).filter((t) => (t.status === "scheduled" || t.status === "running") && isTriggerFailing(t)),
    [tasks]
  );
  const projects = useMemo(
    () => ([...new Set((tasks ?? []).map((t) => t.project_path).filter(Boolean))] as string[]).sort(),
    [tasks]
  );
  const agents = useMemo(() => [...new Set((tasks ?? []).map((t) => triggerClientOf(t.agent_type)).filter((a): a is NonNullable<typeof a> => !!a && a !== "claude"))].sort(), [tasks]);
  const hasEvent = useMemo(() => (tasks ?? []).some((t) => t.schedule_type === "event"), [tasks]);

  const activeSubtitle = useMemo(() => {
    const recurring = active.filter((t) => t.schedule_type === "recurring").length;
    const oneTime = active.filter((t) => t.schedule_type === "once").length;
    const events = active.filter((t) => t.schedule_type === "event").length;
    const parts: string[] = [];
    if (recurring > 0) parts.push(`${recurring} recurring`);
    if (oneTime > 0) parts.push(`${oneTime} one-time`);
    if (events > 0) parts.push(`${events} on event`);
    return parts.join(" · ") || undefined;
  }, [active]);
  const historyFailed = useMemo(() => history.filter((t) => t.status === "failed").length, [history]);

  // The soonest upcoming run gets an "up next" accent. active is sorted by run_at
  // ascending, so the first scheduled row with a future run_at is the winner.
  const nextId = useMemo(() => {
    const next = active.find((t) => t.status === "scheduled" && t.run_at && t.run_at > now);
    return next?._id as string | undefined;
  }, [active, now]);

  const hasTasks = tasks !== undefined && tasks.length > 0;
  const anyShown = active.length + paused.length + history.length > 0;
  const listProps = { now, grouping, form, setForm, deepLinkId, showProject: projects.length > 1 };

  // One way to start a trigger at a time: the empty state offers its own, and
  // an open form is already the new trigger.
  const newTrigger = !showForm && hasTasks ? (
    <Button data-tour="triggers-new" onClick={() => setShowForm(true)} variant="amber" size="sm" className="ml-auto shrink-0">
      <Plus /> New trigger
    </Button>
  ) : null;
  return (
    <PageFrame
      header={<PageHeader legacy={<TriggersLegacyHeader action={newTrigger} />} title="Triggers" icon={Zap} actions={newTrigger} />}
      legacyScroll="h-full overflow-y-auto bg-sol-bg"
      legacyScrollProps={{ "data-main-scroll": true }}
      legacyColumn="mx-auto w-full max-w-3xl px-5 sm:px-6 py-8"
      column="mx-auto w-full max-w-3xl px-5 sm:px-6 py-6"
    >
        <FeatureUpsell
          slug="triggers"
          className="mb-5"
          reason="Agents can set their own follow-ups here, like checking CI half an hour after a push, so work continues after the session goes quiet."
        />

        {showForm && <TriggerForm key={formSeed?.prompt ?? "new"} seedTask={formSeed ?? undefined} onClose={closeForm} />}

        {tasks === undefined ? (
          <PaneLoader />
        ) : tasks.length === 0 ? (
          // Nothing to filter or search yet: no bar, no filtered-empty line.
          showForm ? null : (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-center">
            <Zap className="w-8 h-8 text-sol-text-dim" />
            <p className="text-sm text-sol-text-muted">No triggers yet</p>
            <div className="mt-2 flex items-center gap-2">
              <Button variant="amber" size="sm" onClick={() => setShowForm(true)}>
                <Plus /> New trigger
              </Button>
              {/* The CLI form is data for whoever wants it, behind a copy. */}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => { void copyToClipboard('cast trigger add "Check CI on main" --in 30m').then(() => toast.success("CLI command copied")); }}
              >
                <Terminal /> Copy CLI command
              </Button>
            </div>
          </div>
          )
        ) : (
          <>
            {/* The overview sits on the page, not in a box: one line of
                numbers under the title, the ±24h rail beneath it, the failed
                names if any — everything on the title's left edge. The sticky
                filter bar's hairline closes it. The rail plots all filtered
                tasks, not just active: finished one-times and paused loops
                still own dots on the past half. */}
            {hasTasks && (
              <div className="reveal mb-4">
                <OverviewLine stats={stats} now={now} filters={filters} update={update} />
                <PageHorizonRail tasks={filtered} now={now} />
                <AttentionBanner tasks={failingActive} />
              </div>
            )}
            <FilterBar
              filters={filters}
              update={update}
              projects={projects}
              agents={agents}
              hasEvent={hasEvent}
              shown={filtered.length}
              total={`${tasks.length}${more}`}
              grouping={grouping}
              setGrouping={setGrouping}
            />
            {!anyShown ? (
              <FilteredEmpty onClear={() => update(EMPTY_FILTERS)} />
            ) : (
              <div className="reveal reveal-2">
                {/* The overview line already says the split; repeat it here
                    only when a filter makes the section's split differ. */}
                <Section title="Active" count={active.length} subtitle={filtersActive(filters) ? activeSubtitle : undefined}>
                  <RowList tasks={active} nextId={nextId} {...listProps} />
                </Section>
                <Section title="Paused" count={paused.length}>
                  <RowList tasks={paused} {...listProps} />
                </Section>
                <Section
                  title="History"
                  count={history.length}
                  more={more}
                  subtitle={historyFailed > 0 ? `${historyFailed}${more} failed` : more ? undefined : "all succeeded"}
                  defaultOpen={active.length === 0}
                >
                  <HistoryBody tasks={history} more={more} now={now} grouping={grouping} form={form} setForm={setForm} deepLinkId={deepLinkId} />
                </Section>
              </div>
            )}
          </>
        )}
    </PageFrame>
  );
}

export default function TriggersPage() {
  return (
    <AuthGuard>
      <DashboardLayout>
        <TriggersContent />
      </DashboardLayout>
    </AuthGuard>
  );
}
