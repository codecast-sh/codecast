"use client";

// Integrated terminal panel, docked across the bottom of the dashboard.
//
// The panel is chrome; the machinery lives in lib/terminal/: endpoint.ts
// resolves the local daemon's loopback endpoint, termSessions.ts owns the
// xterm instances and sockets (module-level, so terminals survive panel
// close/open and re-renders — local-first, no store churn). Terminals are
// backed by tmux sessions on the user's machine, so they also survive page
// reloads: reopening the panel reattaches to whatever was running.

import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { Plus, X, Trash2, ChevronDown, ChevronUp, RotateCw, TerminalSquare, Eye, Users } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { DEFAULT_TERMINAL_HEIGHT } from "../../lib/terminal/panelPrefs";
import {
  getTerminalEndpoint,
  lastDiscoveryFailure,
  probeEndpoint,
  killTerminalSession,
  type DiscoveryFailure,
  type TerminalEndpoint,
  type TerminalSessionInfo,
} from "../../lib/terminal/endpoint";
import {
  attachToContainer,
  closeTab,
  getActiveTabId,
  getInstance,
  getTerminalsVersion,
  listTabs,
  openTerminal,
  reconnectTab,
  setActiveTab,
  subscribeTerminals,
  takeControl,
  type TermTabState,
} from "../../lib/terminal/termSessions";
import { ContextMenu, useContextMenu, CtxItem, CtxSeparator } from "../ui/context-menu";
import { SplitResizeHandle } from "../SplitResizeHandle";
import "@xterm/xterm/css/xterm.css";

// Why the terminal found no daemon, in the words of each cause: a browser that
// blocked the loopback request needs a permission, not a restarted daemon.
function unreachableReason(failure: DiscoveryFailure): string {
  switch (failure) {
    case "probe-failed":
      return "A daemon answered, but this page's connection to it was refused. The browser may be blocking local connections: allow this site to access your local network (address-bar icon), then retry.";
    case "daemon-slow":
      return "The daemon is live but did not answer in time. If the browser is asking to allow local network access, allow it; otherwise retry in a moment.";
    default:
      return "No local daemon reachable. The terminal needs `cast` running on this machine.";
  }
}

import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useTerminalIsland } from "../../hooks/useTerminalIsland";
const MIN_HEIGHT = 110;
const DEFAULT_HEIGHT = 280;

type EndpointState =
  | { phase: "idle" }
  | { phase: "resolving" }
  | { phase: "ready"; endpoint: TerminalEndpoint }
  | { phase: "unavailable"; reason: string };

export function TerminalPanel() {
  // Open state and height are the dock slot's — one layout model, and
  // SLOT_PERSISTENCE keeps this region device-local without its own store.
  const open = useInboxStore((st) => st.workspace.dock.pane != null);
  const storedHeight = useInboxStore((st) => st.workspace.dock.size) ?? DEFAULT_TERMINAL_HEIGHT;

  const convex = useConvex();
  const [ep, setEp] = useState<EndpointState>({ phase: "idle" });
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [maximized, setMaximized] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const island = useTerminalIsland();
  const started = useRef(false);
  const restoredOnce = useRef(false);

  const tabCtxMenu = useContextMenu<TermTabState>();
  const tabsVersion = useSyncExternalStore(subscribeTerminals, getTerminalsVersion, getTerminalsVersion);
  const tabs = listTabs();
  const activeId = getActiveTabId();
  const activeTab = tabs.find((t) => t.id === activeId) ?? null;
  void tabsVersion;

  const defaultCwd = useCallback((): string | undefined => {
    const st = useInboxStore.getState();
    const convId = st.currentSessionId;
    const meta = convId ? (st.conversations[convId] ?? st.sessions[convId]) : null;
    return (meta as { project_path?: string } | null)?.project_path ?? undefined;
  }, []);

  const openShellTab = useCallback(
    (endpoint: TerminalEndpoint, opts?: { name?: string; cwd?: string; title?: string }) => {
      openTerminal({
        endpoint,
        kind: "shell",
        name: opts?.name,
        cwd: opts?.cwd ?? defaultCwd(),
        title: opts?.title,
      });
    },
    [defaultCwd],
  );

  // Build the terminals for a ready endpoint: restore a tab for each tmux
  // session that survived a reload, or open a fresh shell if none did. Only
  // runs with the dock open: each tab is a large-scrollback xterm, and
  // building them into the hidden panel froze the page on load (ct-104318).
  const restoring = useRef(false);
  const restoreTabs = useCallback(
    async (endpoint: TerminalEndpoint) => {
      if (restoring.current) return;
      if (restoredOnce.current) {
        if (listTabs().length === 0) openShellTab(endpoint);
        return;
      }
      restoring.current = true;
      try {
        const existing = await probeEndpoint(endpoint);
        if (existing === null) {
          setEp({ phase: "unavailable", reason: "Terminal sessions are temporarily unavailable. Retry in a moment." });
          return;
        }
        restoredOnce.current = true;
        const openNames = new Set(listTabs().map((t) => t.sessionName));
        for (const sess of existing) {
          // Belt-and-braces: never try to restore a name the daemon would
          // reject (guards against list-format skew between versions).
          if (!/^cast-term-[A-Za-z0-9_-]+$/.test(sess.name)) continue;
          if (!openNames.has(sess.name)) {
            openShellTab(endpoint, { name: sess.name, cwd: sess.path || undefined });
          }
        }
        if (listTabs().length === 0) openShellTab(endpoint);
      } finally {
        restoring.current = false;
      }
    },
    [openShellTab],
  );

  // Resolve the daemon's endpoint (on mount and on retry).
  const resolve = useCallback(
    async (force?: boolean) => {
      setEp({ phase: "resolving" });
      const endpoint = await getTerminalEndpoint(convex, { force });
      if (!endpoint) {
        setEp({ phase: "unavailable", reason: unreachableReason(lastDiscoveryFailure()) });
        return;
      }
      setEp({ phase: "ready", endpoint });
    },
    [convex],
  );

  // Find the daemon as soon as the panel mounts (TerminalDock warms it while
  // closed), so opening the dock skips discovery. A warm-up that found no
  // daemon tries again when someone actually opens the dock.
  useWatchEffect(() => {
    if (!started.current) {
      started.current = true;
      void resolve();
    } else if (open && ep.phase === "unavailable") {
      void resolve(true);
    }
  }, [open, resolve]);

  // Terminals are built only once the dock is open and the daemon is found.
  const readyEndpoint = ep.phase === "ready" ? ep.endpoint : null;
  useWatchEffect(() => {
    if (open && readyEndpoint && listTabs().length === 0) void restoreTabs(readyEndpoint);
  }, [open, readyEndpoint, restoreTabs]);

  // Opening the dock moves typing into the terminal. Also runs when the first
  // tab lands after a cold open, so keystrokes never stay in the composer.
  useWatchEffect(() => {
    if (open && activeId) getInstance(activeId)?.term.focus();
  }, [open, activeId]);

  // --- drag resize ---
  const heightRef = useRef(storedHeight);
  const onHandlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (maximized) return;
      e.preventDefault();
      const startY = e.clientY;
      const startHeight = heightRef.current;
      // Full vertical range: everything from the top of the content area
      // (the panel's flex sibling) down to the panel's bottom edge. The main
      // content is flex-1 min-h-0, so it collapses to zero cleanly.
      const panelEl = panelRef.current;
      const contentEl = panelEl?.previousElementSibling as HTMLElement | null;
      const maxH =
        panelEl && contentEl
          ? Math.round(panelEl.getBoundingClientRect().bottom - contentEl.getBoundingClientRect().top)
          : Math.round(window.innerHeight * 0.9);
      let latest = startHeight;
      // Window-level listeners (not pointer capture): the terminal body is an
      // iframe-free but event-hungry surface, and window listeners keep the
      // drag alive wherever the cursor goes, including outside the viewport.
      const onMove = (ev: PointerEvent) => {
        latest = Math.min(Math.max(startHeight + (startY - ev.clientY), MIN_HEIGHT), maxH);
        setDragHeight(latest);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        heightRef.current = latest;
        setDragHeight(null);
        if (latest !== startHeight) useInboxStore.getState().wsSetSize("dock", latest);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      // Suppress text selection and keep the row-resize cursor for the whole
      // drag, even while the pointer crosses xterm's selection layer.
      document.body.style.userSelect = "none";
      document.body.style.cursor = "row-resize";
    },
    [maximized],
  );
  useWatchEffect(() => {
    heightRef.current = storedHeight;
  }, [storedHeight]);

  const height = dragHeight ?? storedHeight;

  const endpoint = ep.phase === "ready" ? ep.endpoint : null;

  const handleNewTab = () => {
    if (endpoint) openShellTab(endpoint);
    else void resolve(true);
  };

  const handleRestart = (tab: TermTabState) => {
    if (!endpoint) return;
    // Same view, same seat: the daemon resumes it where it can, and a shell
    // whose session ended starts again under its name.
    if (reconnectTab(tab.id, endpoint)) return;
    const { kind, sessionName, cwd, target, title } = tab;
    closeTab(tab.id);
    if (kind === "shell") openShellTab(endpoint, { name: sessionName, cwd, title });
    else if (target) openTerminal({ endpoint, kind: "attach", target, title });
  };

  const handleKill = (tab: TermTabState) => {
    if (tab.kind === "shell" && tab.sessionName && endpoint) {
      if (tab.status === "exited" || tab.status === "error" || tab.status === "offline") {
        void killTerminalSession(endpoint, tab.sessionName);
        closeTab(tab.id);
      } else {
        closeTab(tab.id, { killSession: true });
      }
    } else {
      closeTab(tab.id);
    }
  };

  // Keep the DOM (and thus xterm instances) alive when closed: hide, don't unmount.
  return (
    <div
      data-terminal-panel
      ref={panelRef}
      // Maximized: a huge grow factor lets flexbox hand the panel all free
      // space (the flex-1 content sibling collapses to ~0) — no pixel math,
      // and it tracks window resizes for free.
      className={`flex-col bg-sol-bg ${island.className} ${open ? "flex" : "hidden"} ${maximized ? "flex-[999_1_0%] min-h-0" : "flex-shrink-0"}`}
      style={maximized ? island.style : { ...island.style, height: open ? height : 0 }}
    >
      {/* drag handle */}
      <SplitResizeHandle
        onPointerDown={onHandlePointerDown}
        onDoubleClick={() => setMaximized((m) => !m)}
        disabled={maximized}
        title="Drag to resize · double-click to maximize"
      />

      {/* header */}
      <div className="cc-panel__head gap-1.5">
        <TerminalSquare className="w-3.5 h-3.5 text-sol-text-dim/60 flex-shrink-0" />
        <div className="flex items-center gap-0.5 overflow-x-auto scrollbar-none flex-1 min-w-0">
          {tabs.map((tab) => {
            const isActive = tab.id === activeId;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                onContextMenu={(e) => tabCtxMenu.open(e, tab)}
                className={`group flex items-center gap-1.5 px-2.5 h-[22px] rounded text-meta leading-none max-w-[180px] flex-shrink-0 transition-all duration-100 ${
                  isActive
                    ? "bg-sol-bg text-sol-text shadow-sm border border-sol-border/30"
                    : "text-sol-text-dim/70 hover:text-sol-text-muted hover:bg-sol-bg/50"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                    tab.status === "open"
                      ? tab.kind === "attach"
                        ? "bg-sol-violet"
                        : "bg-sol-green"
                      : tab.status === "connecting"
                        ? "bg-sol-yellow animate-pulse"
                        : "bg-sol-text-dim/40"
                  }`}
                />
                <span className="truncate font-mono">{tab.title}</span>
                {tab.readOnly && <Eye className="w-3 h-3 text-sol-text-dim/50 flex-shrink-0" />}
                <span
                  role="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                  title={tab.kind === "shell" ? "Close tab (shell keeps running in tmux)" : "Close tab"}
                  className={`flex-shrink-0 rounded-sm p-0.5 -mr-1 transition-colors ${
                    isActive
                      ? "text-sol-text-dim/50 hover:text-sol-text hover:bg-sol-text-dim/15"
                      : "opacity-0 group-hover:opacity-100 text-sol-text-dim/40 hover:text-sol-text-dim hover:bg-sol-text-dim/15"
                  }`}
                >
                  <X className="w-3 h-3" />
                </span>
              </button>
            );
          })}
          <button
            onClick={handleNewTab}
            title="New terminal"
            className="flex-shrink-0 p-1 rounded text-sol-text-dim/40 hover:text-sol-text-dim hover:bg-sol-bg/50 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-0.5 flex-shrink-0">
          {activeTab?.status === "open" && <TerminalSeat tab={activeTab} />}
          {activeTab && (activeTab.status === "exited" || activeTab.status === "error" || activeTab.status === "offline") && (
            <button
              onClick={() => handleRestart(activeTab)}
              title="Restart terminal"
              className="p-1 rounded text-sol-text-dim/50 hover:text-sol-cyan transition-colors"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && activeTab.kind === "shell" && (
            <button
              onClick={() => handleKill(activeTab)}
              title="Kill terminal session (ends the tmux session)"
              className="p-1 rounded text-sol-text-dim/50 hover:text-sol-red transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            onClick={() => setMaximized((m) => !m)}
            title={maximized ? "Restore panel size" : "Maximize panel"}
            className="p-1 rounded text-sol-text-dim/50 hover:text-sol-text-muted transition-colors"
          >
            {maximized ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={() => useInboxStore.getState().setDockOpen(false)}
            title="Hide terminal (ctrl+`)"
            className="p-1 rounded text-sol-text-dim/50 hover:text-sol-text-muted transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* body */}
      <div
        className="relative flex-1 min-h-0"
        onMouseDown={(e) => {
          // Click anywhere in the body (including margins below a short
          // buffer) focuses the active terminal — a click that misses xterm
          // by a few pixels must never leave keystrokes routed to whatever
          // input the app focused last (that's how a stray Enter can send a
          // drafted message). Skip real controls (Retry button etc.).
          if ((e.target as HTMLElement).closest("button, a, input, textarea")) return;
          if (activeId) {
            const inst = getInstance(activeId);
            if (inst && inst.state.status === "open") {
              e.preventDefault();
              inst.term.focus();
            }
          }
        }}
      >
        {ep.phase === "resolving" && <ConnectingNote label="Connecting to local daemon…" />}
        {ep.phase === "unavailable" && (
          <CenteredNote>
            <div className="space-y-2">
              <div>{ep.reason}</div>
              <button
                onClick={() => void resolve(true)}
                className="px-2 py-0.5 rounded border border-sol-border/40 text-sol-text-muted hover:text-sol-text hover:border-sol-cyan/50 transition-colors text-meta"
              >
                Retry
              </button>
            </div>
          </CenteredNote>
        )}
        {tabs.map((tab) => (
          <TermContainer key={tab.id} tab={tab} active={tab.id === activeId} />
        ))}
        {activeTab?.status === "error" && (
          <div className="absolute inset-x-0 bottom-0 px-3 py-1.5 text-meta font-mono text-sol-red bg-sol-bg/90 border-t border-sol-border/20">
            {activeTab.statusDetail ?? "terminal error"}
          </div>
        )}
        {activeTab?.status === "offline" && (
          <div className="absolute inset-x-0 bottom-0 px-3 py-1.5 text-meta font-mono bg-sol-bg/90 border-t border-sol-yellow/30">
            <span className="text-sol-yellow">no connection</span>
            <span className="text-sol-text-dim"> — the terminal needs the daemon reachable on this machine · </span>
            <button
              onClick={() => handleRestart(activeTab)}
              className="text-sol-cyan hover:underline"
            >
              retry
            </button>
          </div>
        )}

      </div>

      {/* One menu instance serves the whole tab strip; tabs call open(e, tab).
          The xterm body has no onContextMenu — native selection/copy stays intact. */}
      <ContextMenu state={tabCtxMenu}>
        {(tab) => (
          <>
            <CtxItem icon={Plus} onSelect={handleNewTab}>
              New terminal
            </CtxItem>
            {(tab.status === "exited" || tab.status === "error" || tab.status === "offline") && (
              <CtxItem icon={RotateCw} onSelect={() => handleRestart(tab)}>
                Restart terminal
              </CtxItem>
            )}
            <CtxSeparator />
            {tab.kind === "shell" && (
              <CtxItem icon={Trash2} danger onSelect={() => handleKill(tab)}>
                Kill terminal session
              </CtxItem>
            )}
            <CtxItem icon={X} onSelect={() => closeTab(tab.id)}>
              Close tab
            </CtxItem>
          </>
        )}
      </ContextMenu>
    </div>
  );
}

function CenteredNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center text-[12px] font-mono text-sol-text-dim text-center px-6">
      <div>{children}</div>
    </div>
  );
}

/** Spinner + label, centered in the terminal body. Shared with the per-conversation split. */
export function ConnectingNote({ label }: { label: string }) {
  return (
    <CenteredNote>
      <span className="inline-block w-3 h-3 border border-sol-text-dim/40 border-t-sol-cyan rounded-full animate-spin align-middle mr-2" />
      {label}
    </CenteredNote>
  );
}

/**
 * Where this view stands on a shared terminal: getting its socket back,
 * watching (with the control to take over), read-only, or in control with
 * others watching. Renders nothing for a lone controller. Shared with the
 * per-conversation split.
 */
export function TerminalSeat({ tab }: { tab: TermTabState }) {
  const chip = "inline-flex items-center gap-1 h-[18px] px-1.5 rounded text-meta font-mono border bg-sol-bg/80";
  if (tab.reconnecting) {
    return (
      <span className={`${chip} text-sol-yellow border-sol-yellow/30`}>
        <span className="w-1.5 h-1.5 rounded-full bg-sol-yellow animate-pulse" />
        reconnecting
      </span>
    );
  }
  if (tab.readOnly && !tab.canControl) {
    return <span className={`${chip} text-sol-violet border-sol-violet/30 pointer-events-none`}>read-only</span>;
  }
  if (tab.role === "observer") {
    return (
      <span className="inline-flex items-center gap-1">
        <span
          className={`${chip} ${tab.controlTaken ? "text-sol-orange border-sol-orange/30" : "text-sol-text-dim border-sol-border/40"}`}
          title={tab.controlledElsewhere ? "Another view is typing here" : "Nobody is typing here"}
        >
          <Eye className="w-3 h-3" />
          {tab.controlTaken ? "taken over" : "watching"}
        </span>
        <button
          onClick={() => takeControl(tab.id)}
          disabled={tab.takeoverPending}
          className={`${chip} text-sol-cyan border-sol-cyan/40 hover:bg-sol-cyan/10 disabled:opacity-60 disabled:hover:bg-transparent transition-colors`}
        >
          {tab.takeoverPending ? "Taking…" : tab.controlTaken ? "Take back" : "Take control"}
        </button>
      </span>
    );
  }
  if (tab.role === "controller" && (tab.viewers ?? 1) > 1) {
    return (
      <span className={`${chip} text-sol-text-dim border-sol-border/40`} title={`${tab.viewers} views on this terminal; you are typing`}>
        <Users className="w-3 h-3" />
        {tab.viewers}
      </span>
    );
  }
  return null;
}

function TermContainer({ tab, active }: { tab: TermTabState; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useWatchEffect(() => {
    if (ref.current) attachToContainer(tab.id, ref.current);
  }, [tab.id]);
  // overflow-auto matters for ATTACH tabs: they render at the agent pane's
  // fixed size, which usually exceeds the panel — the container scrolls and
  // attachToContainer keeps it pinned to the pane's bottom. Fitted shells
  // exactly fill the container, so it never scrolls for them.
  return (
    <div className={`absolute inset-0 ${active ? "" : "invisible"}`}>
      <div ref={ref} className="w-full h-full overflow-auto pl-3 pt-1.5" />
    </div>
  );
}
