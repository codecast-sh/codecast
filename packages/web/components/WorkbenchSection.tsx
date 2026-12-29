import { Fragment, useCallback, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { LayoutDashboard, Users, UserMinus, RefreshCw, Copy } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore, type SavedViewRow } from "../store/inboxStore";
import { chipFilterOf, matchesWorkbench, type WorkbenchSnapshot } from "../store/workbench";
import { reorderedWorkbenchKeys, sortedWorkbenches, workbenchLanding, workbenchShareTeam, workbenchWorkspace, workspaceLabel } from "../lib/workbenchList";
import { saveCurrentWorkbench, switchToWorkbench, updateCurrentWorkbench } from "../lib/workbenchSwitch";
import { KeyCap } from "./KeyboardShortcutsHelp";
import { getShortcutsForAction, formatShortcutParts, useKeyBindingsVersion, type ShortcutAction } from "../shortcuts";
import { useT } from "../hooks/useI18n";
import { tActive } from "@codecast/shared/i18n";
import { useMountEffect } from "../hooks/useMountEffect";
import { useEventListener } from "../hooks/useEventListener";

// Saved layouts (store/workbench.ts): the whole chrome arrangement as a named,
// one-click switch. Nothing ships by default — every row here is one the user
// saved from a real arrangement, and adjusting one is the same gesture in
// reverse: switch to it, move the panels, hit update. No per-panel controls
// appear anywhere; the point of a workbench is that you stop touching panels.
// The rows sit in the order the person drags them into (ui.layout_order).

function keyHint(action: ShortcutAction): string[] | null {
  const defs = getShortcutsForAction(action);
  return defs.length ? formatShortcutParts(defs[0]) : null;
}

/** The one naming box the rail uses: saving a new layout, renaming one, and
 *  naming a copy. It opens with its text selected and reports once: the
 *  trimmed name on Enter, Tab, a shortcut or a press elsewhere, null on
 *  Escape. Focus the app moves by itself does not end it: a double-click's
 *  first click switches layout, and the conversation that switch opens
 *  focuses its composer. */
function LayoutNameInput({ initial = "", placeholder, onDone }: {
  initial?: string;
  placeholder?: string;
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const userLeft = useRef(false);
  useMountEffect(() => ref.current?.select());
  useEventListener("pointerdown", (e) => { if (e.target !== ref.current) userLeft.current = true; }, document, { capture: true });
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      ref={ref}
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === "Tab") finish(value.trim());
        if (e.key === "Escape") finish(null);
        if (e.metaKey || e.ctrlKey || e.altKey) userLeft.current = true;
      }}
      onBlur={() => {
        if (userLeft.current) finish(value.trim());
        else requestAnimationFrame(() => { if (!done.current) ref.current?.focus(); });
      }}
      placeholder={placeholder}
      className="w-full min-w-0 bg-sol-bg-alt border border-sol-border rounded px-2 py-0.5 text-[13px] text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-cyan"
    />
  );
}

export function WorkbenchSection({
  isNarrow,
  onMobileClose,
}: {
  isNarrow: boolean;
  onMobileClose?: () => void;
}) {
  useKeyBindingsVersion();
  const t = useT();
  const router = useRouter();
  const pathname = usePathname();
  const workspace = useInboxStore((s) => s.workspace);
  const zen = useInboxStore((s) => s.clientState.ui?.zen_mode ?? false);
  const inboxScope = useInboxStore((s) => s.clientState.ui?.inbox_scope ?? "mine");
  const savedViewRows = useInboxStore((s) => s.savedViews);
  const activeWorkbenchId = useInboxStore((s) => s.activeWorkbenchId);
  const deleteSavedView = useInboxStore((s) => s.deleteSavedView);
  const updateSavedView = useInboxStore((s) => s.updateSavedView);
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  const teams = useInboxStore((s) => s.teams);
  const layoutOrder = useInboxStore((s) => s.clientState.ui?.layout_order);
  const hiddenLayouts = useInboxStore((s) => s.clientState.ui?.hidden_layouts);
  // The chip filter is part of the layout, so matching reads it too. Selected
  // field by field: one selector returning the composed filter would hand
  // zustand a fresh object every render.
  const activeBucketFilter = useInboxStore((s) => s.activeBucketFilter);
  const activeProjectFilter = useInboxStore((s) => s.activeProjectFilter);
  const activeProjectPath = useInboxStore((s) => s.activeProjectPath);
  const bucketFilterExclude = useInboxStore((s) => s.bucketFilterExclude);
  const projectFilterExclude = useInboxStore((s) => s.projectFilterExclude);
  const extraBucketFilters = useInboxStore((s) => s.extraBucketFilters);
  const extraProjectFilters = useInboxStore((s) => s.extraProjectFilters);
  const buckets = useInboxStore((s) => s.buckets);

  const liveFilter = useMemo(
    () => chipFilterOf({ activeBucketFilter, activeProjectFilter, activeProjectPath, bucketFilterExclude, projectFilterExclude, extraBucketFilters, extraProjectFilters, buckets }),
    [activeBucketFilter, activeProjectFilter, activeProjectPath, bucketFilterExclude, projectFilterExclude, extraBucketFilters, extraProjectFilters, buckets],
  );

  const saved = useMemo(
    () => sortedWorkbenches({ savedViews: savedViewRows ?? {}, clientState: { ui: { active_team_id: activeTeamId, layout_order: layoutOrder, hidden_layouts: hiddenLayouts } } }),
    [savedViewRows, activeTeamId, layoutOrder, hiddenLayouts],
  );
  // Teammates' layouts this rail would list had you not removed them: the
  // way back to one, at the foot of the list, for as long as any is hidden.
  const hiddenHere = useMemo(() => {
    const hidden = new Set(hiddenLayouts ?? []);
    return sortedWorkbenches({ savedViews: savedViewRows ?? {}, clientState: { ui: { active_team_id: activeTeamId } } }).filter((v) => hidden.has(v._id));
  }, [savedViewRows, activeTeamId, hiddenLayouts]);

  // On screen as saved: the arrangement, in the workspace the layout opens in.
  const matches = useCallback(
    (v: SavedViewRow) => workbenchWorkspace(v) === (activeTeamId ?? null)
      && matchesWorkbench(workspace, v.prefs as WorkbenchSnapshot, { zen, filter: liveFilter, buckets, inboxScope }),
    [activeTeamId, workspace, zen, liveFilter, buckets, inboxScope],
  );

  // The row you are "in". The stamped id (last switch) wins, so the highlight
  // survives while you adjust panels away from the saved shape — exactly the
  // moment the update affordance matters. Matching is the fallback for an
  // arrangement that happens to equal a workbench you never clicked.
  const activeId = useMemo(() => {
    if (activeWorkbenchId && saved.some((v) => v._id === activeWorkbenchId)) return activeWorkbenchId;
    return saved.find(matches)?._id;
  }, [saved, activeWorkbenchId, matches]);

  // Drifted from the saved shape → the active row offers update without hover.
  const activeIsDirty = useMemo(() => {
    const v = saved.find((r) => r._id === activeId);
    return !!v && !matches(v);
  }, [saved, activeId, matches]);

  const [naming, setNaming] = useState(false);
  // The row whose name is being edited, and the row a copy is being named
  // under. A copy is made when its name is settled, so the create carries
  // the name and there is no rename racing the server's first echo.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  // Drag a layout onto another to move it there: before the row when the
  // pointer is above its middle, after it otherwise.
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; after: boolean } | null>(null);
  const clearDrag = useCallback(() => {
    setDraggingId(null);
    setDropHint(null);
  }, []);
  const moveLayout = useCallback((draggedId: string, targetId: string, after: boolean) => {
    const st = useInboxStore.getState();
    const next = reorderedWorkbenchKeys(st.savedViews ?? {}, st.clientState.ui?.layout_order, draggedId, targetId, after);
    if (next) st.updateClientUI({ layout_order: next });
  }, []);

  const apply = useCallback(
    (v: SavedViewRow) => {
      switchToWorkbench(v.prefs as WorkbenchSnapshot, router, pathname, v._id);
      onMobileClose?.();
    },
    [router, pathname, onMobileClose],
  );

  const commitSave = useCallback((trimmed: string | null) => {
    setNaming(false);
    if (!trimmed) return;
    saveCurrentWorkbench(trimmed, pathname ?? undefined);
  }, [pathname]);

  const commitRename = useCallback((v: SavedViewRow, trimmed: string | null) => {
    setRenamingId(null);
    if (trimmed && trimmed !== v.name) updateSavedView(v._id, { name: trimmed });
  }, [updateSavedView]);

  // The copy lands just below its original, opens where it does, and is yours
  // alone, even when the original is a teammate's shared layout. Escape keeps
  // the suggested name, the way a duplicate in Finder does: the duplicate was
  // the ask.
  const commitCopy = useCallback((v: SavedViewRow, typed: string | null, suggested: string) => {
    setCopyingId(null);
    const st = useInboxStore.getState();
    const { workspace: opensIn } = workbenchLanding(st, v);
    const { client_key } = st.createSavedView({ name: typed || suggested, page: "workspace", prefs: { ...structuredClone(v.prefs ?? {}), workspace: opensIn }, team_id: opensIn ?? undefined });
    const now = useInboxStore.getState();
    const next = reorderedWorkbenchKeys(now.savedViews ?? {}, now.clientState.ui?.layout_order, `temp_view_${client_key}`, v._id, true);
    if (next) now.updateClientUI({ layout_order: next });
  }, []);

  // A teammate's shared layout is theirs to delete, so removing one takes it
  // off your rail alone (ui.hidden_layouts). Undo, or the "Show hidden" row
  // at the foot of the list, puts it back.
  const unhide = useCallback((ids: string[]) => {
    const st = useInboxStore.getState();
    st.updateClientUI({ hidden_layouts: (st.clientState.ui?.hidden_layouts ?? []).filter((id) => !ids.includes(id)) });
  }, []);
  const hide = useCallback((v: SavedViewRow) => {
    const st = useInboxStore.getState();
    st.updateClientUI({ hidden_layouts: [...(st.clientState.ui?.hidden_layouts ?? []).filter((id) => id !== v._id), v._id] });
    toast.success(tActive("Removed \"{name}\" from your layouts", { name: v.name }), {
      action: { label: tActive("Undo"), onClick: () => unhide([v._id]) },
    });
  }, [unhide]);

  // The share stamps its team (workbenchShareTeam) on the row, so a layout from
  // before workspaces were recorded has its own written down first.
  const toggleShare = useCallback((v: SavedViewRow) => {
    if (v.shared) {
      updateSavedView(v._id, { shared: false });
      toast.success(tActive("\"{name}\" is private again", { name: v.name }));
      return;
    }
    const st = useInboxStore.getState();
    const team = workbenchShareTeam(st, v);
    if (!team) {
      toast.error(tActive("Pick a team first"), { description: tActive("A shared layout needs a team to share with.") });
      return;
    }
    if (!workbenchLanding(st, v).reachable) {
      toast.error(tActive("\"{name}\" can't be shared", { name: v.name }), { description: tActive("You don't have access to the workspace it was saved in.") });
      return;
    }
    updateSavedView(v._id, { shared: true, team_id: team, prefs: { ...v.prefs, workspace: workbenchWorkspace(v) } });
    toast.success(tActive("\"{name}\" shared with {team}", { name: v.name, team: workspaceLabel(st, team) }));
  }, [updateSavedView]);

  const update = useCallback(
    (v: SavedViewRow) => {
      updateCurrentWorkbench(v, pathname ?? undefined);
    },
    [pathname],
  );

  // The narrow rail is icon-only navigation; a layout switcher earns no icon
  // there, and the empty state would be unreadable. Wide rail only.
  if (isNarrow) return null;

  return (
    <div data-rail-group="layouts" className="mt-4 mb-1">
      <div className="flex items-center px-4 mb-1">
        <span className="flex-1 text-xs font-medium text-sol-text-dim uppercase tracking-wide">Layouts</span>
        {!naming && (
          <button
            onClick={() => setNaming(true)}
            className="p-0.5 opacity-60 hover:opacity-100 text-sol-text-dim hover:text-sol-text transition-all"
            title="Save the current layout"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" d="M12 5v14m-7-7h14" />
            </svg>
          </button>
        )}
      </div>
      <div className="text-sm">
        {saved.length === 0 && !naming && (
          <button
            onClick={() => setNaming(true)}
            className="w-full flex items-center gap-2.5 px-4 py-1.5 text-left text-[13px] text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight/40 transition-colors"
          >
            <LayoutDashboard className="w-3.5 h-3.5 flex-shrink-0" />
            <span>Save current layout…</span>
          </button>
        )}
        {saved.map((v, i) => {
          const active = v._id === activeId;
          const hint = i < 9 ? keyHint(`workbench.${i + 1}` as ShortcutAction) : null;
          const mine = v.is_mine !== false;
          const showUpdateAlways = active && activeIsDirty && mine;
          const renaming = renamingId === v._id;
          const copyName = `${v.name} copy`;
          const scope = { teams, clientState: { ui: { active_team_id: activeTeamId } } };
          const landing = workbenchLanding(scope, v);
          const opensIn = landing.reachable
            ? t("Opens in {workspace}", { workspace: workspaceLabel(scope, landing.workspace) })
            : t("Saved in a workspace you don't have access to");
          const shareTeam = workbenchShareTeam(scope, v);
          const shareTitle = v.shared
            ? t("Stop sharing with {team}", { team: workspaceLabel(scope, shareTeam) })
            : !shareTeam
              ? t("Switch to a team to share this layout")
              : landing.reachable
                ? t("Share with {team}", { team: workspaceLabel(scope, shareTeam) })
                : t("Can't be shared: saved in a workspace you don't have access to");
          return (
            <Fragment key={v._id}>
            <div
              data-layout-row={v._id}
              draggable={!renaming}
              onDragStart={(e) => {
                e.dataTransfer.setData("codecast/layout-id", v._id);
                e.dataTransfer.effectAllowed = "move";
                setDraggingId(v._id);
              }}
              onDragEnd={clearDrag}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes("codecast/layout-id")) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const after = e.clientY > rect.top + rect.height / 2;
                setDropHint((cur) => (cur?.id === v._id && cur.after === after ? cur : { id: v._id, after }));
              }}
              onDragLeave={() => setDropHint((cur) => (cur?.id === v._id ? null : cur))}
              onDrop={(e) => {
                const draggedId = e.dataTransfer.getData("codecast/layout-id");
                if (!draggedId) return;
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                moveLayout(draggedId, v._id, e.clientY > rect.top + rect.height / 2);
                clearDrag();
              }}
              style={dropHint?.id === v._id ? { boxShadow: `inset 0 ${dropHint.after ? "-2px" : "2px"} 0 0 var(--sol-cyan)` } : undefined}
              className={`flex items-center group/wb border-l-2 transition-colors motion-reduce:transition-none ${draggingId === v._id ? "opacity-40" : ""} ${
                active
                  ? "bg-sol-bg-highlight text-sol-text border-sol-cyan"
                  : "text-sol-text-muted border-transparent hover:text-sol-text hover:bg-sol-bg-highlight/60"
              }`}
            >
              {renaming ? (
                <div className="flex-1 flex items-center gap-2.5 px-4 py-1 min-w-0">
                  <LayoutDashboard className="w-3.5 h-3.5 flex-shrink-0" />
                  <LayoutNameInput initial={v.name} onDone={(n) => commitRename(v, n)} />
                </div>
              ) : (
              <button
                onClick={() => apply(v)}
                onDoubleClick={mine ? () => setRenamingId(v._id) : undefined}
                className="flex-1 flex items-center gap-2.5 px-4 py-1.5 min-w-0 text-left"
                title={`${mine ? t("Switch to \"{name}\" (double-click to rename, drag to reorder)", { name: v.name }) : t("Switch to \"{name}\" (drag to reorder)", { name: v.name })}\n${opensIn}`}
                aria-current={active ? "true" : undefined}
              >
                <LayoutDashboard className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="truncate text-[13px] min-w-0">{v.name}</span>
                {v.shared && (
                  <span title={mine ? "Shared with your team" : `Shared by ${v.owner_name ?? "a teammate"}`}>
                    <Users className="w-3 h-3 flex-shrink-0 text-sol-text-dim" />
                  </span>
                )}
              </button>
              )}
              {/* Update is THE adjust gesture — pinned visible the moment the
                  active layout drifts from what this row has saved. */}
              {showUpdateAlways && !renaming && (
                <button
                  onClick={() => update(v)}
                  className="p-1 mr-1 rounded text-sol-cyan hover:text-sol-text flex-shrink-0"
                  title="Update to the current layout"
                >
                  <RefreshCw className="w-3 h-3" />
                </button>
              )}
              {!renaming && (
                <span className="hidden group-hover/wb:flex items-center flex-shrink-0 mr-1">
                  {mine && !showUpdateAlways && (
                    <button
                      onClick={() => update(v)}
                      className="p-1 rounded text-sol-text-dim hover:text-sol-text flex-shrink-0"
                      title="Update to the current layout"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    onClick={() => setCopyingId(v._id)}
                    className="p-1 rounded text-sol-text-dim hover:text-sol-text flex-shrink-0"
                    title={t("Duplicate")}
                    aria-label={t("Duplicate")}
                  >
                    <Copy className="w-3 h-3" />
                  </button>
                  {mine && (
                    <>
                      <button
                        onClick={() => toggleShare(v)}
                        className="p-1 rounded text-sol-text-dim hover:text-sol-text flex-shrink-0"
                        data-share-layout
                        title={shareTitle}
                        aria-label={shareTitle}
                      >
                        {v.shared ? <UserMinus className="w-3 h-3" /> : <Users className="w-3 h-3" />}
                      </button>
                      <button
                        onClick={() => deleteSavedView(v._id)}
                        className="p-1 rounded text-sol-text-dim hover:text-sol-text flex-shrink-0"
                        title="Remove saved layout"
                      >
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </>
                  )}
                  {!mine && (
                    <button
                      onClick={() => hide(v)}
                      className="p-1 rounded text-sol-text-dim hover:text-sol-text flex-shrink-0"
                      title={t("Remove from your layouts")}
                      aria-label={t("Remove from your layouts")}
                    >
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  )}
                </span>
              )}
              {hint && !renaming && (
                <span className="flex items-center gap-0.5 mr-2 flex-shrink-0 group-hover/wb:hidden">
                  {hint.map((part, j) => (
                    <KeyCap key={j} size="xs">{part}</KeyCap>
                  ))}
                </span>
              )}
            </div>
            {copyingId === v._id && (
              <div className="flex items-center gap-2.5 px-4 py-1 border-l-2 border-transparent text-sol-text-muted">
                <LayoutDashboard className="w-3.5 h-3.5 flex-shrink-0" />
                <LayoutNameInput initial={copyName} onDone={(n) => commitCopy(v, n, copyName)} />
              </div>
            )}
            </Fragment>
          );
        })}
        {naming && (
          <div className="px-4 py-1">
            <LayoutNameInput placeholder="Name this layout…" onDone={commitSave} />
          </div>
        )}
        {hiddenHere.length > 0 && (
          <button
            data-show-hidden-layouts
            onClick={() => unhide(hiddenHere.map((v) => v._id))}
            className="w-full px-4 py-1 pl-[42px] text-left text-xs text-sol-text-dim hover:text-sol-text transition-colors"
            title={hiddenHere.map((v) => v.name).join(", ")}
          >
            {t("{count, plural, one {Show # hidden layout} other {Show # hidden layouts}}", { count: hiddenHere.length })}
          </button>
        )}
      </div>
    </div>
  );
}
