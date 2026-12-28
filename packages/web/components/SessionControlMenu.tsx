import { useState, type ReactNode } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight, ArrowRightLeft, ChevronRight, ChevronUp, MoveRight, Send, Split } from "lucide-react";
import { AGENT_MODEL_CONFIG, cloudAgentLaunch, cloudAgentLaunchWords, findModelOption, formatCatalogModelLabel, isCloudAgentBranch, modelAgentKey, splitJoinedModelEffort, type ConvexAgentType } from "@codecast/shared/contracts";
import { useShortcuts } from "../shortcuts";
import { MenuKeyCaps } from "./KeyboardShortcutsHelp";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useLiveSessionMeta } from "../hooks/useLiveSessionMeta";
import { usePinnedAgentIds } from "../hooks/usePinnedAgents";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { formatModel } from "../lib/conversationProcessor";
import { modelOptionKey, modelFitsAgent, effortGlyph, canControlModel } from "../lib/modelSwitch";
import { commitModelChange } from "../lib/modelSwitchWeb";
import { switchSessionAgent, forkSessionAsAgent, sessionRowFor } from "../lib/sessionAgentActions";
import { startHandoff, HANDOFF_EXPLAINER } from "../lib/handoffWeb";
import { agentAccent } from "../lib/agentColors";
import { AgentTypeIcon, formatAgentType } from "./AgentTypeIcon";
import { SessionAgentIcon } from "./SessionAgentIcon";
import { useRosterDevice } from "./DeviceBadge";
import { profileModelTitle, profileRowOfLive, useSessionProfile } from "../hooks/useSessionProfile";
import { EffortMeter, ModelEffortRows, useDefaultModelPin } from "./ModelEffortPicker";
import { effortLevelsFor, stepEffort } from "../lib/effortStep";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import type { AgentOption, MoveVerb } from "../lib/sessionControl";
import { MOVE_VERBS, moveAgentOptions, sessionMoveVerbs } from "../lib/sessionControl";
import { useCloudAgentOfConversation } from "./cloudAgents/sessionAgent";
import { BackendRunsInRows } from "./ClaudeBackendControl";
import { useClaudeBackend } from "../hooks/useSessionCommands";
import { canSwitchClaudeBackend } from "../lib/claudeBackendControl";
import { useT } from "../hooks/useI18n";

// The unified session control: one panel behind the conversation-header badge
// holding everything that moves a session between rails — model and effort
// (in place), switch agent (in place), fork as another agent (a copy), and
// hand off (a fresh session on any agent/model, seeded with a Haiku brief).
// The overflow menu and the Cmd+K palette point at the same actions; this is
// the surface designed as one piece.

const SECTION_LABEL = "px-3 pt-2 pb-1 text-mark uppercase tracking-wider text-sol-text-dim";

const MOVE_VERB_ICON: Record<MoveVerb, typeof Split> = { switch: ArrowRightLeft, fork: Split, handoff: Send };

function modelStampForPick(agentType: string | undefined, key: string): string | undefined {
  if (key === "default") return undefined;
  return modelAgentKey(agentType) === "claude" ? `claude-${key}` : key;
}

/** A framed agent icon; the accent ring marks the session's current agent. */
function AgentMark({ type, current, size = "md" }: { type: string; current?: boolean; size?: "sm" | "md" }) {
  const box = size === "sm" ? "h-[18px] w-[18px] rounded" : "h-6 w-6 rounded-md";
  const icon = size === "sm" ? "h-2.5 w-2.5" : "h-3 w-3";
  return (
    <span className={`flex shrink-0 items-center justify-center border border-sol-border/40 bg-sol-bg-alt ${box} ${current ? `ring-1 ${agentAccent(type).ring}` : ""}`}>
      <AgentTypeIcon agentType={type} className={icon} />
    </span>
  );
}

/** The slide-in header every second step shares: Back, then what this step is. */
function StepHeader({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 border-b border-sol-border/30 px-3 py-2">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-1 rounded px-1 py-0.5 text-meta text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text"
      >
        <ArrowLeft className="h-3 w-3" />
        {t("Back")}
      </button>
      <span className="text-sol-text-dim/50">·</span>
      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs text-sol-text">{children}</span>
    </div>
  );
}

/** One verb's agent list: pick a row to act (switch, fork) or to go on (hand off). */
function AgentPickStep({
  verb,
  options,
  onPick,
  onBack,
  keepOpen,
}: {
  verb: MoveVerb;
  options: AgentOption[];
  onPick: (type: ConvexAgentType) => void;
  onBack: () => void;
  /** The pick advances inside the panel instead of closing the menu. */
  keepOpen?: boolean;
}) {
  const t = useT();
  const meta = MOVE_VERBS[verb];
  return (
    <div data-pick-step={verb} className="animate-in fade-in-0 slide-in-from-right-4 duration-200 motion-reduce:animate-none">
      <StepHeader onBack={onBack}>
        <span className="whitespace-nowrap font-medium">{t(meta.label)}</span>
      </StepHeader>
      <div className="py-1">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.type}
            disabled={!!o.disabledReason}
            data-agent-row={o.type}
            data-current={o.current || undefined}
            onSelect={(e) => { if (keepOpen) e.preventDefault(); onPick(o.type); }}
            className="mx-1 flex items-center gap-2.5 px-2 py-1.5"
          >
            <AgentMark type={o.type} current={o.current} />
            <span className={`whitespace-nowrap text-xs ${o.disabledReason ? "text-sol-text-secondary" : "text-sol-text"}`}>{o.label}</span>
            {o.disabledReason && <span className="ml-auto shrink truncate pl-2 text-meta text-sol-text-dim">{t(o.disabledReason)}</span>}
            {!o.disabledReason && o.current && <span className="ml-auto text-meta text-sol-text-dim">{t("current")}</span>}
          </DropdownMenuItem>
        ))}
      </div>
    </div>
  );
}

// ── Hand-off step ─────────────────────────────────────────────────────────────

function HandoffStep({
  conversationId,
  agent,
  ownerDeviceId,
  onBack,
  onDone,
}: {
  conversationId: string;
  agent: ConvexAgentType;
  ownerDeviceId?: string | null;
  onBack: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const convex = useConvex();
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(agent)];
  const [modelKey, setModelKey] = useState("default");
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [direction, setDirection] = useState("");
  const [busy, setBusy] = useState(false);
  const label = formatAgentType(agent);

  const submit = () => {
    if (busy) return;
    setBusy(true);
    const s = useInboxStore.getState();
    const real = s.getConvexId(conversationId) ?? conversationId;
    startHandoff(convex, { conversation_id: real, agent_type: agent, model: modelKey, effort, direction })
      .then((res) => {
        toast.success(t("Handed off to {shortId} on {agent}", { shortId: res.short_id, agent: label }));
        useInboxStore.getState().requestNavigate(res.conversation_id);
        onDone();
      })
      .catch((error) => {
        setBusy(false);
        toast.error(error instanceof Error ? error.message : t("Failed to hand off"));
      });
  };

  const modelLabel = modelKey === "default" ? t("default model") : (findModelOption(agent, modelKey)?.label ?? modelKey);

  return (
    <div data-handoff-step={agent} className="animate-in fade-in-0 slide-in-from-right-4 duration-200 motion-reduce:animate-none">
      <StepHeader onBack={onBack}>
        {t("Hand off to")}
        <AgentMark type={agent} current size="sm" />
        <span className="font-medium">{label}</span>
      </StepHeader>
      {cfg ? (
        <div className="py-1">
          <ModelEffortRows
            agentType={agent}
            modelKey={modelKey}
            effort={effort}
            midSession={false}
            ownerDeviceId={ownerDeviceId}
            keepOpen
            onSelect={(sel) => {
              if (sel.model !== undefined) setModelKey(sel.model);
              if (sel.effort !== undefined) setEffort(sel.effort === "default" ? undefined : sel.effort);
            }}
          />
        </div>
      ) : (
        <div className="px-3 py-2 text-meta text-sol-text-dim">{t("{agent} launches with its own configured model.", { agent: label })}</div>
      )}
      <DropdownMenuSeparator />
      <div className={SECTION_LABEL}>{t("Direction")}</div>
      <div className="px-3 pb-2">
        <textarea
          value={direction}
          onChange={(e) => setDirection(e.target.value)}
          // Keep keystrokes out of Radix's menu typeahead / shortcut layer;
          // Cmd+Enter submits, the way the composer does.
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
          }}
          rows={3}
          placeholder={t("What should the next session do first?")}
          className="w-full resize-none rounded-md border border-sol-border/40 bg-sol-bg-alt/40 px-2 py-1.5 text-xs text-sol-text placeholder:text-sol-text-dim/60 outline-none transition-colors focus:border-sol-cyan/50"
        />
        <p className="mt-1.5 text-meta leading-snug text-sol-text-dim">{HANDOFF_EXPLAINER}</p>
        <button
          type="button"
          onClick={submit}
          disabled={busy}
          data-handoff-submit
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-sol-cyan/30 bg-sol-cyan/15 px-3 py-1.5 text-xs font-medium text-sol-cyan transition-colors hover:bg-sol-cyan/25 disabled:cursor-wait disabled:opacity-60"
        >
          {busy ? t("Starting the brief…") : t("Hand off on {model}", { model: modelLabel })}
          {!busy && <ArrowRight className="h-3 w-3" />}
        </button>
      </div>
    </div>
  );
}

// ── The panel ─────────────────────────────────────────────────────────────────

export interface SessionControlPanelProps {
  conversationId: string;
  agentType: string | undefined;
  /** The model the badge shows (full id, e.g. claude-opus-4-8). */
  model: string | undefined;
  effort: string | undefined;
  messageCount: number | undefined;
  ownerDeviceId?: string | null;
  onModelSelect: (sel: { model?: string; effort?: string }) => void;
  /** Close the surrounding menu after a move action fires. */
  onClose: () => void;
}

/**
 * What a session's model control shows: whether it offers models at all
 * (canControlModel), the effort glyph (only where it does), and, for a cloud
 * agent's session, its provider and the sentence saying the provider picks.
 */
function useModelControl(conversationId: string | undefined, agentType: string | undefined, model: string | null | undefined, effort: string | null | undefined) {
  const t = useT();
  const sessionId = useLiveSessionMeta(conversationId)?.sessionId;
  const controllable = canControlModel(agentType, sessionId, model);
  const cloud = useCloudAgentOfConversation(conversationId)?.spec;
  return {
    sessionId,
    controllable,
    cloud,
    glyph: controllable ? effortGlyph(effort) : "",
    cloudNote: cloud ? t("Runs on {provider}, which picks the model", { provider: cloud.label }) : undefined,
  };
}

/**
 * A model stamp as the header names it: a cloud launch by what it asked of
 * the provider ("2 attempts", "ask"; the provider chip beside it names the
 * provider), anything else by formatModel.
 */
function modelLabel(agentType: string | undefined, model: string): string {
  const launch = cloudAgentLaunch(agentType, model);
  if (launch) return cloudAgentLaunchWords(launch).join(" · ");
  return formatCatalogModelLabel(model, agentType) ?? formatModel(model, agentType);
}

export function SessionControlPanel({
  conversationId,
  agentType,
  model,
  effort,
  messageCount,
  ownerDeviceId,
  onModelSelect,
  onClose,
}: SessionControlPanelProps) {
  const t = useT();
  // Which second step is showing: an agent list for a verb, or the hand-off
  // configuration once its agent is chosen.
  const [view, setView] = useState<{ step: "main" } | { step: "pick"; verb: MoveVerb } | { step: "handoff"; agent: ConvexAgentType }>({ step: "main" });
  const blank = (messageCount ?? 0) === 0;
  const { sessionId, controllable, cloud, glyph, cloudNote } = useModelControl(conversationId, agentType, model, effort);
  // The harness stays "Claude Code" or "Codex"; a session under a provider profile says which one beside it.
  const profileRow = profileRowOfLive(useLiveSessionMeta(conversationId), agentType, model);
  const profile = useSessionProfile(profileRow);
  // A cloud session is named by its provider, and its launch by what it asked for ("2 attempts").
  const agentLabel = cloud?.label ?? formatAgentType(agentType);
  const modelText = model ? modelLabel(agentType, model) : "";
  const pinnedAgents = usePinnedAgentIds();
  const device = useRosterDevice(ownerDeviceId);
  const options = moveAgentOptions(agentType, messageCount, pinnedAgents, device);
  const verbs = sessionMoveVerbs(agentType, sessionId, model);
  // One of a cloud agent's attempts (a best-of-N launch, or a branch of one): switched in the branch map.
  const attempts = (model ? cloudAgentLaunch(agentType, model)?.attempts ?? 0 : 0) > 1 || isCloudAgentBranch(agentType, sessionId);
  const { dispatchAction } = useShortcuts();
  const showBackend = canSwitchClaudeBackend(agentType, sessionId, messageCount);
  const { backend } = useClaudeBackend(conversationId);

  const stateLine = cloudNote
    ?? (!controllable
    ? t("{agent} keeps the model it launched with", { agent: agentLabel })
    : blank
      ? t("Blank session · picks apply at launch")
      : t("Live session · picks apply in place"));

  const onSwitch = (type: ConvexAgentType) => {
    onClose();
    void switchSessionAgent(sessionRowFor(conversationId, agentType), type)
      .catch((error) => toast.error(error instanceof Error ? error.message : t("Failed to switch agent")));
  };
  const onFork = (type: ConvexAgentType) => {
    onClose();
    try {
      const fork = forkSessionAsAgent(sessionRowFor(conversationId, agentType), type);
      useInboxStore.getState().requestNavigate(fork.sessionId);
      void fork.ready.catch((error) => toast.error(error instanceof Error ? error.message : t("Failed to fork session")));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("Failed to fork session"));
    }
  };

  if (view.step === "handoff") {
    return (
      <HandoffStep
        conversationId={conversationId}
        agent={view.agent}
        ownerDeviceId={ownerDeviceId}
        onBack={() => setView({ step: "pick", verb: "handoff" })}
        onDone={onClose}
      />
    );
  }
  if (view.step === "pick") {
    const verb = view.verb;
    return (
      <AgentPickStep
        verb={verb}
        options={options[verb]}
        onBack={() => setView({ step: "main" })}
        keepOpen={verb === "handoff"}
        onPick={(type) => {
          if (verb === "switch") onSwitch(type);
          else if (verb === "fork") onFork(type);
          else setView({ step: "handoff", agent: type });
        }}
      />
    );
  }

  return (
    <div data-session-control-panel>
      <div className="flex items-center gap-2.5 border-b border-sol-border/30 bg-sol-bg-alt/40 px-3 py-2.5">
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-sol-border/40 bg-sol-bg ring-1 ${agentAccent(agentType).ring}`}>
          <SessionAgentIcon row={profileRow} labeled className="h-3.5 w-3.5" />
        </span>
        <div className="flex min-w-0 flex-col">
          <div className="flex min-w-0 items-baseline gap-1.5 text-xs">
            <span className="font-medium text-sol-text">{agentLabel}</span>
            {profile && <span data-session-profile className="truncate text-sol-text-dim">{t("via {name}", { name: profile.name })}</span>}
            {modelText && <span className="truncate font-mono text-sol-text-secondary" title={model ? profileModelTitle(model, profile?.modelName) : undefined}>{modelText}</span>}
            {profile?.modelName && <span data-session-model-name className="truncate text-sol-text-dim">{profile.modelName}</span>}
            {glyph && <span className="text-sol-text-dim/80" title={t("{effort} effort", { effort: effort ?? "" })}>{glyph}</span>}
          </div>
          <span data-session-state className="text-meta text-sol-text-dim">{stateLine}</span>
        </div>
      </div>

      {controllable && (
        <div className="py-1">
          <ModelEffortRows
            agentType={agentType}
            modelKey={modelOptionKey(model, agentType)}
            effort={effort}
            ownerDeviceId={ownerDeviceId}
            midSession={!blank}
            onSelect={onModelSelect}
            onStepEffort={(dir) => stepEffort(conversationId, dir, blank)}
          />
        </div>
      )}

      {attempts && (
        <div className="py-1">
          <DropdownMenuItem
            data-attempts-row
            onSelect={() => { onClose(); dispatchAction("conv.toggleTree"); }}
            className="group mx-1 flex items-center gap-2.5 px-2 py-1.5"
          >
            <Split className="h-3.5 w-3.5 shrink-0 text-sol-text-dim transition-colors group-focus:text-sol-cyan" />
            <span className="flex min-w-0 flex-col">
              <span className="text-xs text-sol-text">{t("Switch attempt")}</span>
              <span className="truncate text-meta text-sol-text-dim">{t("Each attempt is a branch: open the branch map")}</span>
            </span>
            <MenuKeyCaps action="conv.toggleTree" className="ml-auto flex shrink-0 gap-0.5" />
          </DropdownMenuItem>
        </div>
      )}

      {showBackend && <>
        <DropdownMenuSeparator className={controllable || attempts ? "" : "hidden"} />
        <BackendRunsInRows conversationId={conversationId} sectionLabelClassName={SECTION_LABEL} />
      </>}

      <DropdownMenuSeparator className={controllable || attempts || showBackend ? "" : "hidden"} />
      <div className={SECTION_LABEL}>{t("Move this session")}</div>
      <div className="pb-1">
        {verbs.map((verb) => {
          const meta = MOVE_VERBS[verb];
          const Icon = MOVE_VERB_ICON[verb];
          return (
            <DropdownMenuItem
              key={verb}
              data-move-row={verb}
              onSelect={(e) => { e.preventDefault(); setView({ step: "pick", verb }); }}
              className="group mx-1 flex items-center gap-2.5 px-2 py-1.5"
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-sol-text-dim transition-colors group-focus:text-sol-cyan" />
              <span className="flex min-w-0 flex-col">
                <span className="text-xs text-sol-text">{t(meta.label)}</span>
                {/* A fork of an SDK session starts in tmux (the SDK path has no fork). */}
                <span className="truncate text-meta text-sol-text-dim">{verb === "fork" && backend === "sdk" ? t("A copy on another agent, in a terminal") : t(meta.hint)}</span>
              </span>
              <ChevronRight className="ml-auto h-3 w-3 shrink-0 text-sol-text-dim/60 transition-transform group-focus:translate-x-0.5" />
            </DropdownMenuItem>
          );
        })}
      </div>
    </div>
  );
}

// ── The header badge ──────────────────────────────────────────────────────────

/**
 * Conversation-header badge. Reads the live store row so an agent or model
 * switch updates the chip immediately. Leftover models from the previous
 * agent are hidden. A local pick overlay holds until the transcript rollup
 * lands the full id (claude-opus → claude-opus-4-8). Owners get the unified
 * session control panel behind it; everyone else a passive readout.
 */
export function HeaderModelControl({
  conversationId,
  agentType: agentTypeProp,
  model: modelProp,
  effort: effortProp,
  messageCount,
  canEdit,
  open,
  onOpenChange,
  variant = "header",
}: {
  /** "composer": the chip in the composer's status row, opening upward. */
  variant?: "header" | "composer";
  conversationId: string | undefined;
  agentType: string | undefined;
  model: string | undefined;
  effort: string | undefined | null;
  messageCount: number | undefined;
  canEdit: boolean;
  /** Controlled open state, so the overflow menu can open the same panel. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const live = useLiveSessionMeta(conversationId);
  // Controlled by the header when the overflow menu also opens the panel;
  // self-owned otherwise, so a bare mount still opens and closes.
  const [selfOpen, setSelfOpen] = useState(false);
  const isOpen = open ?? selfOpen;
  const setOpen = onOpenChange ?? setSelfOpen;
  const agentType = live?.agentType ?? agentTypeProp;
  const storeModel = (live ? live.model : modelProp) ?? undefined;
  const storeEffort = (live ? live.effort : effortProp) ?? undefined;
  const ownerDeviceId = live?.ownerDeviceId;
  const profileRow = profileRowOfLive(live, agentType, storeModel);
  const profile = useSessionProfile(profileRow);
  const [picked, setPicked] = useState<{ model?: string; effort?: string } | null>(null);

  useWatchEffect(() => {
    if (!picked) return;
    const joinedStore = splitJoinedModelEffort(agentType, storeModel);
    const effectiveStoreEffort = storeEffort ?? joinedStore?.effort;
    const modelAck = picked.model === undefined
      || modelOptionKey(joinedStore?.model ?? storeModel, agentType) === (picked.model === "default" ? "default" : picked.model);
    const effortAck = picked.effort === undefined
      || (picked.effort === "default" ? !effectiveStoreEffort : effectiveStoreEffort === picked.effort);
    if (modelAck && effortAck) setPicked(null);
  }, [picked, storeModel, storeEffort, agentType]);

  // Agent switch: drop a pick aimed at the previous agent's catalog.
  useWatchEffect(() => { setPicked(null); }, [agentType]);

  const blank = (messageCount ?? 0) === 0;
  const joinedStore = storeModel ? splitJoinedModelEffort(agentType, storeModel) : null;
  const overlayModel = picked?.model !== undefined
    ? modelStampForPick(agentType, picked.model)
    : (modelFitsAgent(storeModel, agentType) ? (joinedStore ? joinedStore.model : storeModel) : undefined);
  const overlayEffort = picked?.effort !== undefined
    ? (picked.effort === "default" ? undefined : picked.effort)
    : (storeEffort ?? joinedStore?.effort);

  // The panel is the owner's; a blank session still gets it (switch agent,
  // hand off, launch-rail model), so the only gate is ownership.
  const interactive = !!(canEdit && conversationId);
  // A cloud agent's model and effort are the provider's: the trigger names neither and offers none.
  const { cloud, glyph, cloudNote } = useModelControl(conversationId, agentType, storeModel, overlayEffort);

  // An unstamped session runs the user's default: name it rather than say "model".
  const { defaultKey } = useDefaultModelPin(agentType);
  const label = overlayModel ? modelLabel(agentType, overlayModel) : "";
  const triggerLabel = label || (defaultKey && !cloud ? (findModelOption(agentType, defaultKey)?.label ?? defaultKey) : "");

  if (!interactive) {
    if (!label) return null;
    return (
      <div className="hidden sm:flex items-center flex-shrink-0">
        <span className="font-mono truncate max-w-none" title={overlayModel && profileModelTitle(overlayModel, profile?.modelName)}>{label}</span>
        {profile?.modelName && <span className="ml-1 truncate text-sol-text-dim">{profile.modelName}</span>}
        {glyph && <span className="ml-1 text-sol-text-dim/80" title={`${overlayEffort} effort`}>{glyph}</span>}
      </div>
    );
  }

  const composer = variant === "composer";
  const title = cloudNote
    ? `${cloudNote} · switch attempt, fork, hand off`
    : `Model: ${overlayModel ? profileModelTitle(overlayModel, profile?.modelName) : "default"}${overlayEffort ? ` · ${overlayEffort} effort` : ""} · model, agent, fork, hand off`;
  // A cloud launch that asked for nothing more names what the panel does instead: move it (fork or hand off).
  // The effort as a level meter: it lights when Alt+. / Alt+, move it.
  const effortLevels = overlayEffort ? effortLevelsFor(agentType, storeModel, live?.sessionId, blank) : [];
  const triggerBody = <>
    {!triggerLabel && cloud && <MoveRight className="h-2.5 w-2.5 shrink-0" aria-hidden />}
    <span className="truncate max-w-none">{triggerLabel || (cloud ? "move" : "model")}</span>
    {profile?.modelName && label && <span className="truncate max-w-none text-sol-text-dim">{profile.modelName}</span>}
    {effortLevels.length > 0
      ? <EffortMeter levels={effortLevels} effort={overlayEffort} conversationId={conversationId} className="text-sol-text-dim/80" />
      : glyph && <span className="text-sol-text-dim/80">{glyph}</span>}
  </>;

  return (
    <div className={composer ? "flex items-center flex-shrink-0" : "hidden sm:flex items-center flex-shrink-0"}>
      <DropdownMenu open={isOpen} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          {composer ? (
            <button
              type="button"
              data-session-control-trigger="composer"
              onMouseDown={(e) => e.preventDefault()}
              className="group -my-0.5 flex items-center gap-1.5 rounded px-1.5 py-0.5 font-mono text-meta text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text data-[state=open]:bg-sol-bg-alt data-[state=open]:text-sol-text"
            >
              <SessionAgentIcon row={profileRow} className="h-3 w-3" />
              {/* The title rides the model's words, not the agent's mark beside them. */}
              <span className="contents" title={title}>
                {triggerBody}
                <ChevronUp className="h-2.5 w-2.5 opacity-50 transition-opacity group-hover:opacity-80" />
              </span>
            </button>
          ) : (
            <button
              data-session-control-trigger
              className="group flex items-center gap-1 font-mono rounded px-1 transition-colors hover:bg-sol-bg-alt hover:text-sol-text-secondary"
              title={title}
            >
              {triggerBody}
              <svg className="w-2.5 h-2.5 opacity-50 group-hover:opacity-80 transition-opacity" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side={composer ? "top" : undefined} className="w-[21rem] max-w-[calc(100vw-1rem)] p-0">
          <SessionControlPanel
            conversationId={conversationId!}
            agentType={agentType}
            model={overlayModel}
            effort={overlayEffort}
            messageCount={messageCount}
            ownerDeviceId={ownerDeviceId}
            onClose={() => setOpen(false)}
            onModelSelect={(sel) => {
              setPicked((prev) => ({ ...prev, ...sel }));
              void commitModelChange({
                conversationId: conversationId!,
                agentType,
                current: { model: storeModel, effort: storeEffort },
                sel,
                blank,
              });
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
