import { useMemo, useRef, useState } from "react";
import { Check, Eye, EyeOff, GripVertical, Pencil, Star } from "lucide-react";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useShallow } from "zustand/react/shallow";
import {
  AGENT_MODEL_CONFIG,
  modelAgentKey,
  cloudAgentProviderForLaunch,
  findModelOption,
  dynamicModelOption,
  type ModelOption,
} from "@codecast/shared/contracts";
import { modelRail } from "@codecast/shared/contracts/modelRail";
import { useDynamicModels } from "../hooks/useDynamicModels";
import { modelKeepKeys, useDefaultModelPin, useModelPreference } from "../hooks/useModelPreferences";
import { useT } from "../hooks/useI18n";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { ContextMenu, CtxItem, useContextMenu } from "./ui/context-menu";
import { useInboxStore } from "../store/inboxStore";
import { useLiveSessionMeta } from "../hooks/useLiveSessionMeta";
import { useAgentDefinitions } from "../hooks/useSyncAgentDefinitions";
import { toConvexAgentType } from "@codecast/shared/contracts";
import { modelOptionKey, modelFitsAgent, effortGlyph } from "../lib/modelSwitch";
import { commitModelChange, notifyModelToast as notifyToast } from "../lib/modelSwitchWeb";
import { stepEffort, stepEffortLevel, useEffortPulse } from "../lib/effortStep";
import { MenuKeyCaps } from "./KeyboardShortcutsHelp";
import { ClaudeProfileModelRows, ClaudeProfileRows, type ClaudeProfileScope } from "./ClaudeProfileRows";
import { ClaudeProfileGlyph } from "./ClaudeProfileGlyph";
import { claudeProfilesWithLooks, launchClaudeProfilePick, launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import { claudeProfileRowSig, commitClaudeProfilePick, claudeProfileScopeMode, viewerRunsSession } from "../lib/claudeProfilePick";
import { useLaunchAgentProfile } from "../hooks/useLaunchAgentProfile";

// First-class model/effort control for the web. The commit rails live in
// lib/modelSwitch.ts (shared with the mobile switcher); this module owns the
// model/effort rows (ModelEffortRows) every picker composes, the new-session
// launch pill (LaunchModelPill, blank sessions) and the agent-definition pill.
// The conversation-header badge lives in SessionControlMenu.tsx: it wraps the
// same rows in the unified session control panel (model, effort, switch,
// fork, hand off).

export { useDefaultModelPin } from "../hooks/useModelPreferences";

/** The drag type a model row adds to its drag, so the list accepts a drop only from one of its own rows. */
const MODEL_DRAG_TYPE = "codecast/model-row";
// The quiet text of a row stays legible on the row's highlight (4.5:1 in every theme).
const ON_HIGHLIGHT = "group-data-[highlighted]:text-sol-text-secondary";

export interface ModelEffortRowsProps {
  agentType: string | undefined;
  modelKey: string;
  effort: string | undefined | null;
  /** Live-session rail (no "default" effort stop). */
  midSession: boolean;
  onSelect: (opts: { model?: string; effort?: string }) => void;
  /** Dynamic clients: scope the live inventory to the session's device. */
  ownerDeviceId?: string | null;
  /** Keep the surrounding menu open after a model pick (a multi-step panel
   *  that collects the choice instead of committing it). */
  keepOpen?: boolean;
  /** Only the model list, or only the effort levels (the new-session foot
   *  gives each its own menu). Omitted, both. */
  part?: "model" | "effort";
  /** ←/→ while the menu is open: one effort level down or up. Given, the
   *  step goes through the session's own stepping (lib/effortStep: one switch
   *  per run of presses); omitted, it is an ordinary effort pick. */
  onStepEffort?: (dir: 1 | -1) => void;
  /** New-session picker for an agent with profiles (Claude Code, Codex) on a
   *  machine that can start them: a profile list above the model list, which
   *  then lists the chosen profile's own models. */
  profileScope?: ClaudeProfileScope;
}

/**
 * The model list (static rail or a dynamic client's live inventory with
 * search), the default pin, and the effort chips — the rows themselves, with
 * no menu chrome, so one definition serves the launch pill, the header
 * session control panel, and its hand-off step.
 */
export function ModelEffortRows({
  agentType,
  modelKey,
  effort,
  midSession,
  onSelect,
  ownerDeviceId,
  keepOpen = false,
  part,
  onStepEffort,
  profileScope,
}: ModelEffortRowsProps) {
  const t = useT();
  const { defaultKey, setDefault } = useDefaultModelPin(agentType);
  const prefs = useModelPreference(agentType);
  // What a hidden preference never takes off the list: the model the session is on and the pinned default.
  const keep = useMemo(() => modelKeepKeys(prefs.pref, modelKey, defaultKey), [prefs.pref, modelKey, defaultKey]);
  const { dynamic, all } = useDynamicModels(agentType, ownerDeviceId);
  const [search, setSearch] = useState("");
  // Few people arrange the list, so its rows carry no controls until the pencil in the heading is
  // pressed. Closing the menu unmounts the rows, so the next one opens plain.
  const [arranging, setArranging] = useState(false);
  const rowMenu = useContextMenu<string>();
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ key: string; after: boolean } | null>(null);
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(agentType)];
  // The list, its hidden models and the efforts are decided in modelRail, the
  // one function the phone's sheets call too. Typing searches the device's
  // full inventory (a dynamic client) and the hidden models.
  const rail = modelRail({ agentType, launch: !midSession, inventory: dynamic ? all : undefined, pref: prefs.pref, keep });
  // A client with cloud agent providers (Cursor; Codex: Codex Cloud and the
  // Agents API) lists its local models and each provider's side by side; the
  // composer's "run in the cloud" switch and its choice of provider pick
  // which, so show only those (local ones for a local launch). No cloud
  // agent takes an effort from codecast, so a cloud launch offers none.
  const lane = cloudAgentProviderForLaunch(agentType, modelKey)?.id ?? null;
  // Claude Code's picker: ←/→ move effort while the menu is open, whichever
  // row holds focus. Only where this rail offers effort levels.
  const stepsEffort = !!cfg && part !== "model" && cfg.efforts.length > 0 && !lane;
  // Heard on the whole menu: a menu opened by the pointer holds focus on its
  // content, above these rows. Latest props through a ref, one listener.
  const rowsRef = useRef<HTMLDivElement>(null);
  const onArrow = useRef<(dir: 1 | -1) => void>(() => {});
  onArrow.current = (dir) => {
    if (onStepEffort) { onStepEffort(dir); return; }
    const next = cfg && stepEffortLevel(cfg.efforts, effort, dir);
    if (next) onSelect({ effort: next });
  };
  useWatchEffect(() => {
    const menu = stepsEffort ? rowsRef.current?.closest<HTMLElement>("[role=menu]") : null;
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      onArrow.current(dir);
    };
    menu.addEventListener("keydown", onKey, true);
    return () => menu.removeEventListener("keydown", onKey, true);
  }, [stepsEffort]);
  if (!cfg || !rail) return null;
  const effortLabel = (
    <DropdownMenuLabel className="flex items-center gap-2 text-mark uppercase tracking-wider text-sol-text-dim">
      Effort
      <span className="ml-auto flex items-center gap-1.5 normal-case tracking-normal" title="Lower, raise (←/→ while open)">
        <MenuKeyCaps action="conv.effortDown" className="flex items-center gap-[2px]" />
        <MenuKeyCaps action="conv.effortUp" className="flex items-center gap-[2px]" />
      </span>
    </DropdownMenuLabel>
  );
  const laneModels = rail.models
    .filter((m) => (cloudAgentProviderForLaunch(agentType, m.key)?.id ?? null) === lane);
  // A launch with a pinned default has no separate "Default" row: the pinned
  // model's own row is the default, marked, and reads as current until another
  // is picked. (A pin outside the listed rows keeps the row, under its name.)
  const pinListed = !!defaultKey && laneModels.some((m) => m.key === defaultKey);
  const models = !midSession && pinListed ? laneModels.filter((m) => m.key !== "default") : laneModels;
  const q = search.trim().toLowerCase();
  const optionFor = (id: string) => cfg.models.find((m) => m.key === id) ?? dynamicModelOption(id);
  // Hidden models stay reachable: arranging lists them last, and search (a
  // dynamic client, whose inventory is long) covers the whole inventory.
  const hiddenRows = rail.hidden.filter((m) => (cloudAgentProviderForLaunch(agentType, m.key)?.id ?? null) === lane);
  // Search answers for every model of the inventory, listed or hidden, each once.
  const matches = q && dynamic
    ? (() => {
        const seen = new Set<string>();
        const out: ModelOption[] = [];
        for (const m of [...all.map(optionFor), ...hiddenRows]) {
          if (seen.has(m.key) || !(m.label.toLowerCase().includes(q) || m.key.toLowerCase().includes(q))) continue;
          seen.add(m.key);
          out.push(m);
        }
        return out.slice(0, 24);
      })()
    : [];
  // The keys the person can drag, in the order shown.
  const shownKeys = models.filter((m) => m.key !== "default").map((m) => m.key);
  const dropOn = (target: string, after: boolean) => {
    if (dragKey && dragKey !== target) prefs.move(shownKeys, dragKey, after ? shownKeys[shownKeys.indexOf(target) + 1] ?? null : target);
  };
  const focusRow = (key: string) => requestAnimationFrame(() => {
    rowsRef.current?.querySelector<HTMLElement>(`[data-model-key="${CSS.escape(key)}"]`)?.focus();
  });
  // The transcript rollup stores the bare model id (no provider), so highlight
  // dynamic rows on a path-suffix match too.
  const isCurrent = (key: string) =>
    key === modelKey
    || (!midSession && pinListed && modelKey === "default" && key === defaultKey)
    || (dynamic && modelKey !== "default" && key.endsWith(`/${modelKey}`));
  // Only launchable options can be arranged or be the codecast default (the
  // same bar the server holds).
  const isPinnable = (m: ModelOption) => m.key !== "default" && !!m.cliAlias;
  const starred = (key: string) => !!prefs.pref?.starred?.includes(key);
  const hidden = (key: string) => !!prefs.pref?.hidden?.includes(key);
  const toggleDefault = (key: string) => setDefault(key === defaultKey ? null : key);
  const modelRow = (m: ModelOption, found = false) => {
    const pinnable = isPinnable(m);
    const isDefault = m.key === defaultKey;
    const isStarred = starred(m.key);
    // A hidden model still listed is the one the session is on or the pinned default.
    const isHidden = hidden(m.key);
    // Reordering is for the listed rows, not for what search or the hidden list found.
    const movable = pinnable && !found && !isHidden;
    const draggable = arranging && movable;
    const hint0 = dropHint?.key === m.key ? dropHint : null;
    // The "default" row: named after the pinned model when there is one, and
    // "No default" when there is none (the agent's own setting decides).
    const isDefaultRow = m.key === "default";
    const label = !isDefaultRow ? m.label
      : defaultKey ? findModelOption(agentType, defaultKey)?.label ?? defaultKey
      : m.label === "Default" ? "No default" : m.label;
    const hint = !isDefaultRow ? m.hint
      : defaultKey ? "Your default"
      : m.label === "Default" ? "The agent's own setting picks the model" : m.hint;
    return (
      <DropdownMenuItem
        key={m.key}
        // While arranging a press on a row picks nothing: a drag that ends short must not switch the model.
        onSelect={(e) => { if (keepOpen || arranging) e.preventDefault(); if (!arranging && !isCurrent(m.key)) onSelect({ model: m.key }); }}
        onContextMenu={pinnable ? (e) => rowMenu.open(e, m.key) : undefined}
        data-model-key={m.key}
        draggable={draggable}
        onDragStart={draggable ? (e) => { e.dataTransfer.setData(MODEL_DRAG_TYPE, m.key); e.dataTransfer.effectAllowed = "move"; setDragKey(m.key); } : undefined}
        onDragEnd={draggable ? () => { setDragKey(null); setDropHint(null); } : undefined}
        onDragOver={dragKey && draggable ? (e) => {
          // Starred rows stay above the rest, so a row takes a drop only from its own kind.
          if (!e.dataTransfer.types.includes(MODEL_DRAG_TYPE) || starred(dragKey) !== isStarred) return;
          e.preventDefault();
          const box = e.currentTarget.getBoundingClientRect();
          const after = e.clientY > box.top + box.height / 2;
          setDropHint((cur) => (cur?.key === m.key && cur.after === after ? cur : { key: m.key, after }));
        } : undefined}
        onDrop={dragKey && draggable ? (e) => { e.preventDefault(); dropOn(m.key, dropHint?.key === m.key && dropHint.after); setDragKey(null); setDropHint(null); } : undefined}
        // Alt+↑/↓ moves the row, the keyboard path of the drag.
        onKeyDown={movable ? (e) => {
          if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          e.stopPropagation();
          prefs.step(shownKeys, m.key, e.key === "ArrowUp" ? -1 : 1);
          focusRow(m.key);
        } : undefined}
        // The highlight is the cyan tint in every style (the classic mustard leaves the quiet text
        // under 4.5:1), and a row that can be dragged shows a grab cursor and a grip. The row whose
        // right-click menu is open keeps the tint, since the focus went to that menu.
        className={`group relative flex items-start gap-2 focus:bg-sol-cyan/10 data-[highlighted]:bg-sol-cyan/10 ${rowMenu.menu?.payload === m.key ? "bg-sol-cyan/10" : ""} ${draggable ? "cursor-grab active:cursor-grabbing" : ""} ${dragKey === m.key ? "opacity-40" : ""}`}
      >
        {hint0 && <div aria-hidden className={`pointer-events-none absolute left-1 right-1 h-0.5 rounded bg-sol-cyan ${hint0.after ? "-bottom-px" : "-top-px"}`} />}
        {/* One slot of one width, so the names stay put when arranging starts: the mark of the model in use, or the grip. */}
        {arranging
          ? <span className="flex w-3 shrink-0 self-center">{draggable && <GripVertical aria-hidden data-model-grip className="h-3 w-3 text-sol-text-dim" />}</span>
          : <span className={`mt-0.5 w-3 shrink-0 text-center text-xs ${isCurrent(m.key) ? "text-sol-cyan" : "text-transparent"}`}>●</span>}
        <span className="flex flex-col min-w-0 grow">
          {/* "default" sits on the name's line, so the description keeps the row's width. */}
          <span className="flex items-baseline gap-2">
            <span className={`min-w-0 truncate text-xs ${isCurrent(m.key) ? "text-sol-text font-medium" : isHidden ? "text-sol-text-muted" : "text-sol-text-secondary"}`}>{label}</span>
            {pinnable && !arranging && isDefault && <span data-model-default className={`ml-auto shrink-0 text-meta text-sol-text-dim ${ON_HIGHLIGHT}`}>{t("default")}</span>}
          </span>
          {hint && <span className={`text-meta truncate text-sol-text-dim ${ON_HIGHLIGHT}`}>{hint}</span>}
        </span>
        {pinnable && arranging && (
          <span className="flex shrink-0 items-center gap-1 self-center">
            <button
              type="button"
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleDefault(m.key); }}
              className={`rounded px-1 py-0.5 text-meta whitespace-nowrap text-sol-text-dim hover:text-sol-text ${ON_HIGHLIGHT} ${isDefault ? "" : "hidden group-hover:block group-data-[highlighted]:block"}`}
              title={isDefault ? t("Clear default") : t("Launch every new session with this model")}
            >
              {isDefault ? t("default") : t("make default")}
            </button>
            <button
              type="button"
              aria-label={isStarred ? t("Unstar") : t("Star")}
              aria-pressed={isStarred}
              title={isStarred ? t("Unstar") : t("Star")}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); prefs.star(m.key, !isStarred); }}
              className={`rounded p-1 hover:text-sol-yellow ${isStarred ? "text-sol-yellow" : "text-sol-text-muted"}`}
            >
              <Star className="h-3 w-3" fill={isStarred ? "currentColor" : "none"} />
            </button>
            <button
              type="button"
              aria-label={isHidden ? t("Show") : t("Hide")}
              title={isHidden ? t("Show") : t("Hide")}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); prefs.hide(m.key, !isHidden); }}
              className="rounded p-1 text-sol-text-muted hover:text-sol-text"
            >
              {isHidden ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            </button>
          </span>
        )}
      </DropdownMenuItem>
    );
  };
  if (part === "effort") {
    return (
      <div ref={rowsRef}>
        {effortLabel}
        {rail.efforts.map((level: string) => {
          const active = level === "default" ? !effort : level === effort;
          return (
            <DropdownMenuItem key={level} onSelect={() => { if (!active) onSelect({ effort: level }); }} className="flex items-center gap-2 text-xs">
              <span className={`w-3 text-center ${active ? "text-sol-cyan" : "text-transparent"}`}>●</span>
              <span className={active ? "text-sol-text font-medium" : "text-sol-text-secondary"}>{level}</span>
              {level !== "default" && <EffortMeter levels={cfg.efforts} effort={level} className="ml-auto text-sol-text-muted" />}
            </DropdownMenuItem>
          );
        })}
      </div>
    );
  }
  return (
    // The list owns its keys while focus is in it (data-owns-keys): the new-session page's own
    // ⌥↑/⌥↓ chord stands aside, so Alt+↑/↓ here reorders the row under focus.
    <div ref={rowsRef} data-owns-keys="" className="group/rows">
      {/* The same verbs without arranging first. Closing it hands the focus back to the row, so the arrows go on from there. */}
      <ContextMenu state={{ ...rowMenu, close: () => { if (rowMenu.menu) focusRow(rowMenu.menu.payload); rowMenu.close(); } }}>
        {(key) => (
          <>
            <CtxItem icon={Check} onSelect={() => toggleDefault(key)}>{key === defaultKey ? t("Clear default") : t("Make default")}</CtxItem>
            <CtxItem icon={Star} onSelect={() => prefs.star(key, !starred(key))}>{starred(key) ? t("Unstar") : t("Star")}</CtxItem>
            <CtxItem icon={hidden(key) ? Eye : EyeOff} onSelect={() => prefs.hide(key, !hidden(key))}>{hidden(key) ? t("Show") : t("Hide")}</CtxItem>
          </>
        )}
      </ContextMenu>
      {profileScope && !profileScope.locked && <ClaudeProfileRows scope={profileScope} keepOpen={keepOpen} />}
      {profileScope?.profile ? <ClaudeProfileModelRows scope={profileScope} keepOpen={keepOpen} /> : (
        <>
          <DropdownMenuLabel className="flex items-center text-mark uppercase tracking-wider text-sol-text-dim">
            Model
            {[...models, ...hiddenRows].some(isPinnable) && (
              <button
                type="button"
                aria-label={arranging ? t("Done") : t("Arrange models")}
                aria-pressed={arranging}
                title={arranging ? t("Done") : t("Arrange models")}
                onClick={() => setArranging((v) => !v)}
                className={`-my-1 ml-auto rounded p-1 transition-opacity focus-visible:opacity-100 ${arranging ? "text-sol-cyan" : "opacity-50 hover:text-sol-text group-hover/rows:opacity-100"}`}
              >
                {arranging ? <Check className="h-3 w-3" /> : <Pencil className="h-3 w-3" />}
              </button>
            )}
          </DropdownMenuLabel>
          {models.map((m) => modelRow(m))}
          {arranging && hiddenRows.map((m) => modelRow(m, true))}
        </>
      )}
      {/* A bare catalog (agy) lists every model above, and a static client's few models are all listed or a press of the pencil away: search only helps a longer inventory. */}
      {dynamic && all.length > models.filter((m) => m.key !== "default").length && (
        // A rule above the box starts the search: what it lists may repeat a model listed above.
        <div data-model-search className="mt-1 border-t border-sol-border/60 pt-0.5">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            // Keep keystrokes out of Radix's menu typeahead / shortcut layer.
            onKeyDown={(e) => e.stopPropagation()}
            placeholder={t("Search {count} models…", { count: all.length })}
            className="mx-2 my-1 w-[calc(100%-1rem)] rounded border border-sol-border/40 bg-transparent px-2 py-1 text-xs text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-cyan/60"
          />
          <div className="max-h-48 overflow-y-auto">
            {matches.map((m) => modelRow(m, true))}
            {q && matches.length === 0 && (
              <div className="px-3 py-1.5 text-meta text-sol-text-dim">{t("No models match \"{search}\"", { search })}</div>
            )}
          </div>
        </div>
      )}
      {part !== "model" && cfg.efforts.length > 0 && !lane && <>
        <DropdownMenuSeparator />
        {effortLabel}
        {/* Chips size to their label and wrap — clients with many effort levels
            (pi: off/minimal/low/medium/high/xhigh + default = 7) flow onto a second
            row instead of overflowing narrow equal-width columns. `grow` lets each
            chip expand to fill its row; whitespace-nowrap keeps a label on one line. */}
        <div className="flex flex-wrap gap-1 px-2 pb-1.5">
          {/* "default" = no pin, the agent's saved default wins. Launch rail
              only: the live picker has no session-scoped default stop (the
              /effort auto one-shot rewrites the user's GLOBAL config). */}
          {rail.efforts.map((level: string) => {
            const active = level === "default" ? !effort : level === effort;
            return (
              <button
                key={level}
                onClick={() => { if (!active) onSelect({ effort: level }); }}
                className={`grow whitespace-nowrap px-2 py-1 rounded text-meta border transition-colors ${
                  active
                    ? "border-sol-cyan/60 bg-sol-cyan/10 text-sol-cyan"
                    : "border-sol-border/40 text-sol-text-dim hover:text-sol-text hover:border-sol-border"
                }`}
              >
                {level}
              </button>
            );
          })}
        </div>
      </>}
    </div>
  );
}

/** Tracks whether `at` was less than `ms` ago, re-rendering when it lapses. */
function useRecent(at: number | undefined, ms: number): boolean {
  const [, tick] = useState(0);
  const left = at ? at + ms - Date.now() : 0;
  const recent = left > 0;
  useWatchEffect(() => {
    if (!recent) return;
    const t = setTimeout(() => tick((n) => n + 1), left);
    return () => clearTimeout(t);
  }, [at, recent]);
  return recent;
}

/**
 * An effort level as rising bars, one per level the agent has, filled up to
 * the current one, so where it sits on the scale (and that it can move) reads
 * at a glance. With a conversation it answers the effort keys: the bars light
 * cyan for a moment on each step, and shake when the scale has no further level.
 */
export function EffortMeter({ levels, effort, conversationId, className = "" }: {
  levels: readonly string[];
  effort: string | null | undefined;
  conversationId?: string;
  className?: string;
}) {
  const pulse = useEffortPulse(conversationId);
  const lit = useRecent(pulse?.at, 700);
  if (levels.length === 0) return null;
  const at = effort ? levels.indexOf(effort) : -1;
  const span = Math.max(levels.length - 1, 1);
  return (
    <span
      key={pulse?.edge ? pulse.at : "meter"}
      aria-hidden
      className={`inline-flex h-2.5 shrink-0 items-end gap-[1.5px] transition-colors duration-500 ${lit ? "!text-sol-cyan" : ""} ${lit && pulse?.edge ? "motion-safe:animate-effort-bump" : ""} ${className}`}
    >
      {levels.map((level, i) => (
        <span
          key={level}
          className={`w-[2px] rounded-[1px] bg-current transition-opacity duration-150 ${i <= at ? "opacity-100" : "opacity-25"}`}
          style={{ height: `${35 + (65 * i) / span}%` }}
        />
      ))}
    </span>
  );
}

/** ModelEffortRows inside their own dropdown content — the launch pill's menu. */
export function ModelEffortMenu(props: ModelEffortRowsProps) {
  return (
    <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-1rem)]">
      <ModelEffortRows {...props} />
    </DropdownMenuContent>
  );
}


/** A picker trigger in the new-session composer foot: a quiet text button. */
export const FOOT_PICK = "inline-flex items-center gap-1.5 h-7 px-2 rounded-md text-xs whitespace-nowrap text-sol-text-muted hover:text-sol-text hover:bg-sol-bg/60 data-[state=open]:bg-sol-bg/60 data-[state=open]:text-sol-text transition-colors";

/**
 * A blank session's launch model and effort, read off the live row, with the
 * rows' props (including the commit) and the words a trigger shows: the model
 * that launches, or that none is pinned.
 */
export function useLaunchModel(conversationId: string) {
  const live = useLiveSessionMeta(conversationId);
  const agentType = live?.agentType ?? "claude_code";
  const { defaultKey } = useDefaultModelPin(agentType);
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(agentType)];
  // A Codex or OpenCode stub on a profile holds that profile's own model id, which is no catalog model.
  const modelKey = modelFitsAgent(live?.model, agentType) && !(agentType === "codex" && live?.codexProfile) && !(agentType === "opencode" && live?.opencodeProfile)
    ? modelOptionKey(live?.model, agentType)
    : "default";
  const opt = findModelOption(agentType, modelKey);
  const claudeProfile = useLaunchClaudeProfile(conversationId, agentType, live);
  const agentProfile = useLaunchAgentProfile(conversationId, agentType, live);
  const profileScope = claudeProfile ?? agentProfile;
  // A cloud agent launch runs at its provider's effort, whatever one was picked before.
  const cloudLaunch = !!cloudAgentProviderForLaunch(agentType, modelKey);
  const pinLabel = defaultKey ? findModelOption(agentType, defaultKey)?.label ?? defaultKey : undefined;
  // What the trigger says: the model that launches; with no pin and no pick,
  // that no default is set.
  const noDefault = modelKey === "default" && !pinLabel && opt?.label === "Default";
  const profile = profileScope?.profiles.find((p) => p.id === profileScope.profile);
  const label = profile ? profileScope!.model ?? profile.name
    : modelKey === "default" && pinLabel ? pinLabel : noDefault ? "no default" : opt?.label ?? "Model";
  const rowProps: ModelEffortRowsProps = {
    agentType,
    modelKey,
    effort: live?.effort,
    midSession: false,
    ownerDeviceId: live?.ownerDeviceId,
    profileScope,
    onSelect: (sel) => {
      void commitModelChange({
        conversationId,
        agentType,
        current: { model: live?.model, effort: live?.effort },
        sel,
        blank: true,
      });
    },
  };
  return {
    cfg, rowProps, label, noDefault: noDefault && !profile, cloudLaunch, effort: live?.effort ?? null,
    glyph: profile ? <ClaudeProfileGlyph icon={profile.icon} color={profile.color} /> : null,
  };
}

/**
 * The profile choice of a blank Claude Code session, when the machine it will
 * run on can start one (its daemon says so). A profile the machine does not have
 * reads as the default, which is what starts: the picker shows what runs.
 */
function useLaunchClaudeProfile(conversationId: string, agentType: string, live: ReturnType<typeof useLiveSessionMeta>): ClaudeProfileScope | undefined {
  const deviceId = launchDeviceId(live);
  // The roster row churns with every heartbeat (last_seen, telemetry), and this runs under
  // every agent pill: subscribe to what the profile rows branch on, and read the row once that changes.
  const sig = useInboxStore((s) => claudeProfileRowSig(deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const device = useMemo(() => (deviceId ? useInboxStore.getState().machineRoster.find((d) => d.device_id === deviceId) : undefined) as Parameters<typeof claudeProfilesWithLooks>[0], [deviceId, sig]);
  const current = launchClaudeProfilePick(device, live?.claudeProfile, live?.claudeProfileModel);
  // A co-owner sees no profile rows: only the runner can pick, the server refuses the rest.
  const runner = useInboxStore((s) => viewerRunsSession((s.conversations[conversationId] ?? s.sessions[conversationId]) as any, (s as any).currentUser?._id));
  if (agentType !== "claude_code" || !runner) return undefined;
  const scope = claudeProfileScopeMode(conversationId, device, current.profile);
  if (!scope) return undefined;
  return {
    profiles: claudeProfilesWithLooks(device),
    ...current,
    ...(scope === "locked" ? { locked: true } : {}),
    onPick: (next) => { void commitClaudeProfilePick({ conversationId, next, notify: notifyToast }); },
  };
}

/** The launch model as a trigger shows it: "Opus", or a dim "no default". */
export function LaunchModelLabel({ label, noDefault, glyph }: { label: string; noDefault: boolean; glyph?: React.ReactNode }) {
  return <span className={`${noDefault ? "text-sol-text-dim" : ""} ${glyph ? "inline-flex items-center gap-1.5" : ""}`}>{glyph}{label}</span>;
}

const Chevron = () => (
  <svg className="w-2.5 h-2.5 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
  </svg>
);

/**
 * Launch model/effort pill for the new-session surface — sits in the agent
 * pill row and relaunches the blank session with --model/--effort flags via
 * reconfigureSession (the same idempotent respawn the agent pills use).
 */
export function LaunchModelPill({ conversationId }: { conversationId: string }) {
  const { cfg, rowProps, label, noDefault, cloudLaunch, effort, glyph: profileGlyph } = useLaunchModel(conversationId);
  if (!cfg) return null;
  const glyph = cloudLaunch ? null : effortGlyph(effort);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border whitespace-nowrap transition-all border-sol-border/30 text-sol-text-dim hover:text-sol-text hover:border-sol-border/60 font-mono"
          title="Model and effort for this session"
        >
          <LaunchModelLabel label={label} noDefault={noDefault} glyph={profileGlyph} />
          {glyph && <span className="opacity-80">{glyph}</span>}
          <Chevron />
        </button>
      </DropdownMenuTrigger>
      <ModelEffortMenu {...rowProps} />
    </DropdownMenu>
  );
}

/** Blank session: launch as a named agent definition (Settings > Agent
 *  Library). Picking one stamps the row; a definition that names a client
 *  flips the agent pill too, and its model rides the create through the
 *  server's resolveSpawnDefinition. Hidden until the workspace has one. */
export function AgentDefinitionPill({ conversationId, variant = "chip" }: { conversationId: string; variant?: "chip" | "ghost" }) {
  const definitions = useAgentDefinitions();
  const live = useLiveSessionMeta(conversationId);
  if (definitions.length === 0) return null;
  const current = live?.agentDefinition;
  const pick = (name: string | null) => {
    const s = useInboxStore.getState();
    s.setConversationAgentDefinition(conversationId, name);
    const def = name ? definitions.find((d) => d.name === name) : undefined;
    if (def?.agent) s.setConversationAgent(conversationId, toConvexAgentType(def.agent));
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={variant === "ghost" ? `${FOOT_PICK} ${current ? "!text-sol-cyan" : ""}` : `inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border whitespace-nowrap transition-all font-mono ${
            current ? "border-sol-cyan/50 bg-sol-cyan/10 text-sol-cyan" : "border-sol-border/30 text-sol-text-dim hover:text-sol-text hover:border-sol-border/60"
          }`}
          title="Launch as a named agent definition"
        >
          {current ? `as ${current}` : "as…"}
          <svg className="w-2.5 h-2.5 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="min-w-[16rem]">
        <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Agent definition</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => pick(null)} className={!current ? "text-sol-cyan" : ""}>
          <span className="font-mono text-xs">none</span>
          <span className="ml-2 text-meta text-sol-text-dim">plain session</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {definitions.map((d) => (
          <DropdownMenuItem key={d._id} onSelect={() => pick(d.name)} className={current === d.name ? "text-sol-cyan" : ""}>
            <div className="flex min-w-0 flex-col">
              <span className="font-mono text-xs">{d.name}<span className="ml-2 text-meta text-sol-text-dim">{[d.agent, d.model, d.effort].filter(Boolean).join(" · ")}</span></span>
              <span className="truncate text-meta text-sol-text-dim">{d.description}</span>
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
