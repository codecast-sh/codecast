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

import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Layers, Undo2, X } from "lucide-react";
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
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { useDevices } from "./DeviceBadge";
import { LivenessDot, type LivenessState } from "./LivenessDot";
import { SegmentedToggle } from "./SegmentedToggle";
import {
  resolveStableContextPreview,
  selectStableContextPreviewItems,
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
  excluded,
  onToggleExclude,
  onOpen,
}: {
  item: StableContextItem;
  excluded?: boolean;
  onToggleExclude?: () => void;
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
      className={`group relative flex-shrink-0 w-[13.5rem] rounded-md border px-2.5 py-2 text-left transition-colors ${
        excluded
          ? "border-sol-border/40 bg-sol-bg-alt/30 opacity-45"
          : "border-sol-border/60 bg-sol-bg-alt/60 hover:border-sol-text-dim/60"
      } ${onOpen ? "cursor-pointer" : ""}`}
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
        <span className={`text-meta font-medium text-sol-text truncate ${excluded ? "line-through" : ""}`}>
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
      {onToggleExclude && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleExclude();
          }}
          title={excluded ? "Include in context" : "Exclude from context"}
          className={`absolute -top-1.5 -right-1.5 h-4 w-4 rounded-full border flex items-center justify-center transition-opacity ${
            excluded
              ? "opacity-100 border-sol-border bg-sol-bg text-sol-text-dim hover:text-sol-text"
              : "opacity-0 group-hover:opacity-100 border-sol-border bg-sol-bg text-sol-text-dim hover:text-sol-red hover:border-sol-red/50"
          }`}
        >
          {excluded ? <Undo2 className="w-2.5 h-2.5" /> : <X className="w-2.5 h-2.5" />}
        </button>
      )}
    </div>
  );
}

function CardRow({ children }: { children: React.ReactNode }) {
  // overflow-x-auto also clips vertical overflow, so the exclude button that
  // overhangs each card's top-right corner (-top-1.5 -right-1.5) needs
  // headroom INSIDE the scroll container: pad the top/right by the overhang
  // and cancel the top externally so the cards don't shift down.
  return (
    <div className="flex gap-2 overflow-x-auto pt-1.5 -mt-1.5 pr-1.5 pb-1.5 [scrollbar-width:thin]">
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

const MODE_ITEMS = [
  { key: "auto", label: "Auto", title: "Use this machine's default" },
  { key: "team", label: "Team", title: "Team's recent sessions (14d)" },
  { key: "solo", label: "Solo", title: "Your recent sessions (7d)" },
  { key: "off", label: "Off", title: "Don't inject session history" },
];

/**
 * New-session context adjustment: preview the cards that will be injected and
 * let the user swap the mode or drop individual sessions for THIS session.
 */
export function StableContextPicker(props: {
  conversationId: string;
  className?: string;
  // Rendered at the right end of the header line — the new-session surface
  // parks its machine picker here so the two quiet controls share one row.
  trailing?: React.ReactNode;
}) {
  // While No memory is on, the daemon gives the session no recent sessions at all (no-memory.md NM5), so the control and its feed query
  // are not drawn: "Context auto · 15 sessions" would promise what does not happen. The machine picker stays where it was. The pick
  // stays on the stub, and the control is back (its query with it) when the switch goes off. One boolean is read here, so a heartbeat or
  // any other change of the row wakes nothing, and the body's hooks are not conditional: the body is a component of its own.
  const noMemory = useInboxStore((s) => ((s.sessions[props.conversationId] ?? s.conversations[props.conversationId]) as { no_memory?: boolean } | undefined)?.no_memory === true);
  if (noMemory) {
    return (
      <div className={props.className ?? "w-full max-w-2xl mx-auto mt-4"} data-stable-context-hidden>
        <div className="flex items-center justify-end gap-3 flex-shrink-0">{props.trailing}</div>
      </div>
    );
  }
  return <StableContextPickerBody {...props} />;
}

function StableContextPickerBody({ conversationId, trailing, className = "w-full max-w-2xl mx-auto mt-4" }: {
  conversationId: string;
  className?: string;
  trailing?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const state = useTrackedStore([
    (store) => store.sessions[conversationId]?.stable_mode,
    (store) => store.sessions[conversationId]?.stable_exclude,
    (store) => store.sessions[conversationId]?.project_path ?? store.conversations[conversationId]?.project_path,
  ]);
  const row = state.sessions[conversationId] ?? state.conversations[conversationId];
  const chosenMode: StableMode | undefined =
    row?.stable_mode === "team" || row?.stable_mode === "solo" || row?.stable_mode === "off"
      ? row.stable_mode
      : undefined;
  const exclude = row?.stable_exclude ?? [];
  const projectPath = row?.project_path || undefined;

  // "Auto" = whatever the machine that spawns the session has configured.
  // Auto-routing lands on the most-recently-active local device, so its
  // heartbeat-reported stable settings are the honest default to preview.
  const { mostRecentOnlineLocal } = useDevices();
  const deviceDefault = mostRecentOnlineLocal?.settings?.stable_mode ?? "off";
  const deviceGlobal = mostRecentOnlineLocal?.settings?.stable_global === true;

  const { effectiveMode, globalScope } = resolveStableContextPreview(
    chosenMode,
    deviceDefault,
    deviceGlobal,
  );

  const feedArgs = useMemo(
    () =>
      effectiveMode === "off"
        ? ("skip" as const)
        : stableContextPreviewFeedParams(
            effectiveMode,
            globalScope ? undefined : projectPath,
            exclude.length,
          ),
    [effectiveMode, globalScope, projectPath, exclude.length],
  );
  const { data: feed, error: feedError } = useStoredQuery(
    api.conversations.feedForCLI,
    feedArgs,
    // Folded, this is one line with a count: kept live it re-ran the feed on every message of any listed session,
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

  return (
    <div className={className}>
      <div className={`flex items-center justify-between gap-3 ${open ? "mb-2" : ""}`}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex items-center gap-1.5 whitespace-nowrap text-meta text-sol-text-dim hover:text-sol-text transition-colors min-w-0"
        >
          {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          <Layers className="w-3 h-3 text-sol-cyan" />
          <span>Context</span>
          {/* Collapsed, the mode word stands in for the toggle; open, the
              toggle itself shows it. */}
          {!open && <span className="text-sol-cyan/80">{chosenMode ?? "auto"}</span>}
          {effectiveMode !== "off" && feed !== undefined && !(feed as any)?.error && (
            <span className="opacity-70 truncate" title="Sessions the agent is pointed at when it starts">
              · {includedCount} {includedCount === 1 ? "session" : "sessions"}
            </span>
          )}
        </button>
        {/* Controls never shrink — the header text truncates instead. */}
        <div className="flex items-center justify-end gap-3 flex-shrink-0">
          {open && (
            <SegmentedToggle
              value={chosenMode ?? "auto"}
              onChange={(key) => setPrefs({ mode: key === "auto" ? null : key })}
              items={MODE_ITEMS}
            />
          )}
          {trailing}
        </div>
      </div>
      {open && (
        effectiveMode === "off" ? (
          <div className="text-meta text-sol-text-dim/70 border border-dashed border-sol-border/50 rounded-md px-3 py-2">
            {chosenMode === "off"
              ? "No session history will be injected into this session."
              : "Stable context is off on your machine — pick Team or Solo to inject recent session history for this session."}
          </div>
        ) : previewItems.length > 0 ? (
          <CardRow>
            {previewItems.map((item) => {
              const isExcluded = isExcludedStableItem(item.id, exclude);
              return (
                <ContextSessionCard
                  key={item.id}
                  item={item}
                  excluded={isExcluded}
                  onToggleExclude={() => toggleExclude(item.id)}
                />
              );
            })}
          </CardRow>
        ) : feedError || (feed as any)?.error ? (
          <div className="text-meta text-sol-text-dim/70 border border-dashed border-sol-border/50 rounded-md px-3 py-2">
            Context preview unavailable right now — the session will still start with your machine&apos;s configured context.
          </div>
        ) : feed === undefined ? (
          <div className="flex gap-2">
            {[0, 1, 2].map((index) => (
              <div key={index} className="w-[13.5rem] h-[3.25rem] rounded-md border border-sol-border/40 bg-sol-bg-alt/40 animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="text-meta text-sol-text-dim/70 border border-dashed border-sol-border/50 rounded-md px-3 py-2">
            No recent sessions to inject{projectPath ? " for this project" : ""}.
          </div>
        )
      )}
    </div>
  );
}
