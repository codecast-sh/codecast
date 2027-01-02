"use client";

/**
 * Stable-context cards — the session feed injected into an agent at start,
 * rendered as people-readable cards instead of the raw <stable-context> block
 * (which the transcript sync strips as a meta entry).
 *
 * Two surfaces share one card renderer:
 *   - StableContextCards: read-only strip at the TOP of a conversation, fed by
 *     conversations.stable_context (the record `cast stable-context` posts at
 *     injection). A snapshot by design — it shows what the agent actually saw.
 *   - StableContextPicker: the NEW-session null state. Previews what the hook
 *     WILL inject (same feedForCLI query, same params) and lets the user
 *     override the mode or exclude individual cards for this session. Choices
 *     are stamped on the local stub row (setStableContextPrefs) and ride the
 *     createSession dispatch like model/effort.
 */

import { Fragment, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, CircleSlash, Layers, Undo2, User, Users, X, type LucideIcon } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import {
  isExcludedStableItem,
  parseStableContext,
  type StableMode,
  type StableContextData,
  type StableContextItem,
} from "@codecast/shared/contracts";
import { relTimeShort } from "@/lib/utils";
import { useStoredQuery } from "../hooks/useStoredQuery";
import { useT } from "../hooks/useI18n";
import { useNoMemoryMachineNote } from "../hooks/useNoMemory";
import { isConvexId, useInboxStore, useTrackedStore } from "../store/inboxStore";
import { useDevices } from "./DeviceBadge";
import { LivenessDot, type LivenessState } from "./LivenessDot";
import { FOOT_PICK } from "./ModelEffortPicker";
import { useIsolatedInfo } from "../hooks/useLaunchModes";
import { LaunchFacts, LaunchFactsTip } from "./conversation/launchModes";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { modernMenuLabel } from "./ui/styles";
import {
  resolveStableContextPreview,
  selectStableContextPreviewItems,
  stableContextMachine,
  stableContextPreviewFeedParams,
} from "./stableContextPreview";

function livenessFor(item: StableContextItem): LivenessState {
  if (item.work_state === "working" || item.is_live) return "active";
  if (item.work_state === "needs_input") return "blocked";
  return "dormant";
}

function projectName(path?: string | null): string | null {
  return path ? path.split("/").pop() || null : null;
}

/** ISO string (feed) or epoch — the record stores whatever the feed returned. */
function toEpoch(ts?: string | number): number | null {
  if (ts == null) return null;
  const value = typeof ts === "number" ? ts : Date.parse(ts);
  return Number.isFinite(value) ? value : null;
}

function ContextSessionCard({
  item,
  onOpen,
}: {
  item: StableContextItem;
  onOpen?: () => void;
}) {
  const epoch = toEpoch(item.updated_at);
  const meta = [
    epoch ? relTimeShort(epoch) : null,
    item.message_count != null ? `${item.message_count} msgs` : null,
    projectName(item.project_path),
  ].filter(Boolean) as string[];
  const author = item.owned_by_me ? null : item.user_name;

  return (
    <div
      className={`group relative flex-shrink-0 w-[13.5rem] rounded-md border px-2.5 py-2 text-left transition-colors border-sol-border/60 bg-sol-bg-alt/60 hover:border-sol-text-dim/60 ${onOpen ? "cursor-pointer" : ""}`}
      onClick={onOpen}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={
        onOpen
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpen();
              }
            }
          : undefined
      }
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <LivenessDot state={livenessFor(item)} size="xs" className="flex-shrink-0" />
        <span className={`text-meta font-medium text-sol-text truncate`}>
          {item.title}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-meta text-sol-text-dim font-mono truncate">
        {meta.map((value, index) => (
          <span key={`${value}-${index}`} className="flex items-center gap-1.5 flex-shrink-0">
            {index > 0 && <span className="opacity-50">·</span>}
            {value}
          </span>
        ))}
        {author && (
          <>
            <span className="opacity-50">·</span>
            <span className="text-sol-yellow/80 truncate">{author}</span>
          </>
        )}
      </div>
    </div>
  );
}

function CardRow({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-2 overflow-x-auto pb-1.5 [scrollbar-width:thin]">
      {children}
    </div>
  );
}

/**
 * Read-only strip at the top of a conversation: the context this session was
 * started with. Renders nothing when no record exists (pre-feature sessions,
 * stable mode off).
 */
export function StableContextCards({ stableContext }: { stableContext?: string | null }) {
  const [open, setOpen] = useState(false);
  const data: StableContextData | null = useMemo(
    () => parseStableContext(stableContext),
    [stableContext],
  );
  if (!data || data.items.length === 0) return null;

  const openSession = (id: string) => useInboxStore.getState().navigateToSession(id);

  return (
    <div className="conv-col mx-auto px-4 sm:px-5 md:px-6 pt-2 pb-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-meta text-sol-text-dim hover:text-sol-text transition-colors mb-1.5"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        <Layers className="w-3 h-3 text-sol-cyan" />
        <span>
          Started with <span className="text-sol-text font-medium">{data.items.length}</span>{" "}
          {data.items.length === 1 ? "session pointer" : "session pointers"} from the{" "}
          <span className="text-sol-cyan">{data.mode}</span> feed
          {data.global ? " (all projects)" : ""}
        </span>
      </button>
      {open && (
        <CardRow>
          {data.items.map((item) => (
            <ContextSessionCard key={item.id} item={item} onOpen={() => openSession(item.id)} />
          ))}
        </CardRow>
      )}
    </div>
  );
}

/**
 * What a new session starts knowing, as one ladder: the recent sessions of the machine's default, the team or yourself,
 * none, or Isolated, where the session also leaves nothing for later ones to read (docs/architecture/no-memory.md).
 */
const MODES: { key: "auto" | StableMode; label: string; hint: string; Icon: LucideIcon }[] = [
  { key: "auto", label: "Auto", hint: "this machine's default", Icon: Layers },
  { key: "team", label: "Team", hint: "last 14 days", Icon: Users },
  { key: "solo", label: "Solo", hint: "your last 7 days", Icon: User },
  { key: "off", label: "Off", hint: "starts blank", Icon: CircleSlash },
];

/**
 * The new-session composer's context menu: one button that says how many recent sessions the agent is pointed at, opening
 * on the ladder above and, under it, those sessions, each of which can be left out of THIS session.
 */
export function StableContextPicker({ conversationId }: { conversationId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const state = useTrackedStore([
    (store) => store.sessions[conversationId]?.no_memory,
    (store) => store.sessions[conversationId]?.agent_type ?? store.conversations[conversationId]?.agent_type,
    (store) => store.sessions[conversationId]?.stable_mode,
    (store) => store.sessions[conversationId]?.stable_exclude,
    (store) => store.sessions[conversationId]?.target_device_id,
    (store) => store.sessions[conversationId]?.owner_device_id,
    (store) => store.sessions[conversationId]?.project_path ?? store.conversations[conversationId]?.project_path,
  ]);
  const row = state.sessions[conversationId] ?? state.conversations[conversationId];
  // While Isolated is on, the daemon gives the session no recent sessions at all (no-memory.md NM5), so no feed is asked for and no
  // count is claimed. The mode picked before stays on the stub and is back when another step is picked.
  const isolated = row?.no_memory === true;
  const agentType = row?.agent_type;
  const chosenMode: StableMode | undefined =
    row?.stable_mode === "team" || row?.stable_mode === "solo" || row?.stable_mode === "off"
      ? row.stable_mode
      : undefined;
  const exclude = row?.stable_exclude ?? [];
  const projectPath = row?.project_path || undefined;

  // "Auto" = whatever the machine that spawns the session has configured.
  const machine = stableContextMachine(row, useDevices());
  const deviceDefault = machine?.settings?.stable_mode ?? "off";
  const deviceGlobal = machine?.settings?.stable_global === true;

  const { effectiveMode, globalScope } = resolveStableContextPreview(
    chosenMode,
    deviceDefault,
    deviceGlobal,
  );

  const feedArgs = useMemo(
    () =>
      isolated || effectiveMode === "off"
        ? ("skip" as const)
        : stableContextPreviewFeedParams(
            effectiveMode,
            globalScope ? undefined : projectPath,
            exclude.length,
          ),
    [isolated, effectiveMode, globalScope, projectPath, exclude.length],
  );
  const { data: feed, error: feedError } = useStoredQuery(
    api.conversations.feedForCLI,
    feedArgs,
    // Closed, this is one button with a count: kept live it re-ran the feed on every message of any listed session,
    // 14,000 times an hour (2027-01-01). The agent reads the feed for itself when it starts.
    { breakAfterMs: 20_000, once: !open },
  );

  const items: StableContextItem[] = useMemo(() => {
    const conversations: any[] = (feed as any)?.conversations ?? [];
    return conversations.map((conversation) => ({
      id: String(conversation.id),
      title: String(conversation.title ?? "Untitled"),
      project_path: conversation.project_path ?? null,
      updated_at: conversation.updated_at,
      message_count: conversation.message_count,
      work_state: conversation.work_state,
      is_live: conversation.is_live,
      user_name: conversation.user?.name ?? conversation.user?.email ?? null,
      owned_by_me: conversation.owned_by_me,
    }));
  }, [feed]);
  const previewItems = useMemo(
    () =>
      effectiveMode === "off"
        ? []
        : selectStableContextPreviewItems(items, effectiveMode, exclude),
    [items, effectiveMode, exclude],
  );

  const setPrefs = (prefs: { mode?: string | null; exclude?: string[] | null }) =>
    useInboxStore.getState().setStableContextPrefs(conversationId, prefs);

  const toggleExclude = (id: string) => {
    const short = id.slice(0, 7);
    const isExcluded = isExcludedStableItem(id, exclude);
    setPrefs({
      exclude: isExcluded
        ? exclude.filter((value) => !isExcludedStableItem(id, [value]))
        : [...exclude, short],
    });
  };

  const includedCount = previewItems.filter(
    (item) => !isExcludedStableItem(item.id, exclude),
  ).length;

  const info = useIsolatedInfo(agentType);
  // Isolated is fixed at the start, so a session that exists has no such step.
  const offersIsolated = !isConvexId(conversationId);
  const machineNote = useNoMemoryMachineNote(row?.target_device_id);
  const setIsolated = (on: boolean) => useInboxStore.getState().setStubNoMemory(conversationId, on);
  const pickMode = (key: string) => {
    if (isolated) setIsolated(false);
    setPrefs({ mode: key === "auto" ? null : key });
  };
  const counted = feed !== undefined && !(feed as any)?.error;
  const words = effectiveMode === "off" ? t("No context")
    : counted ? t("{count, plural, one {# session} other {# sessions}}", { count: includedCount }) : t("Context");

  const step = (key: string, on: boolean, Icon: LucideIcon, label: string, hint: string, tone: string, onPick: () => void) => (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      data-context-option={key}
      onClick={onPick}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-sol-bg-alt focus-visible:bg-sol-bg-alt focus-visible:outline-none"
    >
      <span className={`w-3 text-center ${on ? "text-sol-cyan" : "text-transparent"}`}>●</span>
      <Icon className={`h-3.5 w-3.5 shrink-0 ${on ? tone : "text-sol-text-dim"}`} />
      <span className={on ? "font-medium text-sol-text" : ""}>{label}</span>
      <span className="ml-auto pl-3 text-meta text-sol-text-dim">{hint}</span>
    </button>
  );

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <LaunchFactsTip info={isolated && !open ? info : null} side="top">
          <PopoverTrigger asChild>
            <button type="button" className={`${FOOT_PICK} ${isolated ? "!text-sol-violet" : ""}`} data-new-session-context={isolated ? "isolated" : chosenMode ?? "auto"} title={isolated ? undefined : t("What this session starts knowing")}>
              {isolated ? <info.Icon className="h-3.5 w-3.5" /> : <Layers className="h-3.5 w-3.5" />}
              {isolated ? info.label : words}
              <ChevronDown className="h-3 w-3 opacity-50" />
            </button>
          </PopoverTrigger>
        </LaunchFactsTip>
        <PopoverContent align="start" collisionPadding={8} className="w-[20rem] max-w-[calc(100vw-1rem)] p-1">
          <div className={`px-2 py-1.5 text-mark font-semibold uppercase tracking-wider text-sol-text-dim ${modernMenuLabel}`}>{t("Starts knowing")}</div>
          <div role="radiogroup" aria-label={t("Starts knowing")}>
            {MODES.map((m) => <Fragment key={m.key}>{step(m.key, !isolated && (chosenMode ?? "auto") === m.key, m.Icon, t(m.label), t(m.hint), "text-sol-cyan", () => pickMode(m.key))}</Fragment>)}
            {offersIsolated && (
              <LaunchFactsTip info={isolated ? null : info} className="block">
                {step("isolated", isolated, info.Icon, info.label, info.hint, info.tone, () => setIsolated(true))}
              </LaunchFactsTip>
            )}
          </div>
          {isolated ? (
            // On, the facts stay in view: a touch screen has no hover, and "Isolated" must not read as a sandbox.
            <div className="mt-1 border-t border-sol-border/40 px-2 py-2" data-isolated-facts><LaunchFacts info={info} /></div>
          ) : effectiveMode !== "off" && (
            <div className="mt-1 max-h-[14rem] overflow-y-auto border-t border-sol-border/40 pt-1 [scrollbar-width:thin]" data-context-sessions>
              {previewItems.length > 0 ? previewItems.map((item) => (
                <ContextSessionRow key={item.id} item={item} excluded={isExcludedStableItem(item.id, exclude)} onToggle={() => toggleExclude(item.id)} />
              )) : feedError || (feed as any)?.error ? (
                <div className="px-2 py-1.5 text-meta text-sol-text-dim">{t("Preview unavailable")}</div>
              ) : feed === undefined ? (
                [0, 1, 2].map((index) => <div key={index} className="mx-2 my-1.5 h-4 rounded bg-sol-bg-alt motion-safe:animate-pulse" />)
              ) : (
                <div className="px-2 py-1.5 text-meta text-sol-text-dim">{t("No recent sessions")}</div>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>
      {/* Said beside the button, not inside the menu: the server refuses the start on such a machine. */}
      {isolated && machineNote && <span className="order-last basis-full px-2 text-meta text-sol-yellow" data-no-memory-machine>{machineNote}</span>}
    </>
  );
}

/** One session the agent will be pointed at, and the press that leaves it out. */
function ContextSessionRow({ item, excluded, onToggle }: { item: StableContextItem; excluded: boolean; onToggle: () => void }) {
  const t = useT();
  const epoch = toEpoch(item.updated_at);
  return (
    <button type="button" onClick={onToggle} aria-pressed={!excluded} title={excluded ? t("Include in context") : t("Exclude from context")} data-context-session={item.id}
      className={`group flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-meta hover:bg-sol-bg-alt ${excluded ? "opacity-45" : ""}`}>
      <LivenessDot state={livenessFor(item)} size="xs" className="shrink-0" />
      <span className={`min-w-0 flex-1 truncate text-sol-text ${excluded ? "line-through" : ""}`}>{item.title}</span>
      {!item.owned_by_me && item.user_name && <span className="max-w-[6rem] shrink-0 truncate text-sol-yellow/80">{item.user_name}</span>}
      {epoch && <span className="shrink-0 tabular-nums text-sol-text-dim">{relTimeShort(epoch)}</span>}
      {excluded ? <Undo2 className="h-3 w-3 shrink-0" /> : <X className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-70 group-focus-visible:opacity-70" />}
    </button>
  );
}
