// New-session composers (ComposeView), hosted by ComposeHost. Every "New
// Session" affordance opens one. A composer is either the center MODAL (at most
// one, behind a backdrop, owns the keyboard) or DOCKED along the bottom edge
// (any number, non-modal, each collapsible to its title bar). Moving between
// the two is a change of `mode` on the same instance: the host keeps the same
// ComposeView mounted, so the deferred stub, the draft and the pickers carry
// over untouched.
//
// `initialQuery` pre-fills the composer (e.g. doc-review "New agent").
// `context` lets a caller seed the new session's project when there's no
// current conversation to inherit it from — doc review passes the doc's own
// project so the new agent spawns where the doc lives (without it ComposeView
// falls back to currentConversation/recents, which are empty on the docs page →
// a pathless start the daemon defaults to $HOME). `stubId` is the deferred
// session stub the mounted ComposeView reports back, so the slice can tell an
// empty composer from one holding a draft. Ephemeral UI state (raw set), like
// the palette toggle.
import { draftContent } from "../lib/draftContent";
import type { DraftImageRow } from "../lib/draftImages";
import { flushDraftWrite } from "../lib/pendingDraftWrites";
import { isConvexId } from "../lib/entityLinks";
import { dropTemporaryIntentEverywhere } from "./temporarySlice";
import type { StartStamp } from "../lib/sessionStarts";
import { withoutUndo } from "@platform/engine";
import { sync } from "./mutativeMiddleware";

/** `agentType` starts the composer on that agent rather than the default
 *  (the empty inbox's "Ask the assistant" start). `linkedTask` binds the
 *  session it creates to that task, and `start` maps it to a priority (a
 *  compose link, hooks/useComposeLink). */
export type ComposeContext = {
  projectPath?: string;
  /** The machine the session starts on, stamped on the stub as a pick (the
   *  code editor's folder on a cloud host or another Mac runs there). */
  deviceId?: string;
  gitRoot?: string;
  agentType?: string;
  linkedTask?: { _id: string; short_id: string; title?: string; status?: string };
  start?: SessionStart;
  /** A workspace start's machine, model and effort (lib/sessionStarts),
   *  stamped on the stub so the pickers open on them. */
  launch?: { deviceId?: string; model?: string; effort?: string };
};

/** What a new session is born linked to besides its task: createSession's
 *  own args, by short id, each checked by the server against the starter.
 *  `task_start`: the session is started to do its linked task (a composer
 *  opened on the task), so it starts as the task's Start does: the brief, the
 *  task's model and effort, the note on its issue (dispatch createSession). A
 *  chat about a task (ContextChatInput) links it without this.
 *  `orchestrator`: the session is started as `priority`'s orchestrator (its
 *  goal line's Start): the server fixes what it runs on, where and who reads
 *  it, and gives its first message the brief. */
export type SessionStart = { priority?: string; task_start?: boolean; orchestrator?: boolean };
export type ComposeInstance = {
  id: number;
  mode: "modal" | "dock";
  collapsed: boolean;
  initialQuery?: string;
  context?: ComposeContext;
  stubId?: string;
};

/** A session's no-memory mark on its row (InboxSession). */
export type NoMemoryFields = {
  /** Runs without memory (docs/architecture/no-memory.md): set at birth and never turned off. A new-session stub holds the
   *  composer's switch here (setStubNoMemory), and the create asks for it (createOptionsFromStub). */
  no_memory?: boolean;
};

/** The No memory switch rides every create made from the stub and changes nothing about who sees the session. */
export const noMemoryStart = (stub: NoMemoryFields | null | undefined): { no_memory?: true } => (stub?.no_memory === true ? { no_memory: true } : {});

export type ComposeSliceState = {
  composes: ComposeInstance[];
  composeNonce: number;
  openCompose: (initialQuery?: string, context?: ComposeContext, opts?: { dock?: boolean }) => void;
  /** No id closes the modal. */
  closeCompose: (id?: number) => void;
  bindComposeStub: (id: number, stubId: string) => void;
  /** Modal → dock. No id docks the modal. */
  dockCompose: (id?: number) => void;
  /** Dock → modal; a modal already up trades places with it. */
  expandCompose: (id: number) => void;
  setComposeCollapsed: (id: number, collapsed: boolean) => void;
  /** The dock shortcut: minimize the modal when one is up, else open a docked composer. */
  toggleComposeDock: () => void;
  /** Write a workspace start's stamp on a new-session stub (local only; the
   *  fields and what each means: StartStamp, lib/sessionStarts). */
  stampStubStart: (id: string, stamp: StartStamp) => void;
  /** The composer's Ship it switch on a new-session stub (local only). */
  setStubFireAndForget: (id: string, on: boolean) => void;
  /** The composer's Temporary switch on a new-session stub (local only): the create makes the session temporary (startedTemporary). */
  setStubTemporary: (id: string, on: boolean) => void;
  /** The composer's No memory switch on a new-session stub (local only): the create asks for a session without memory
   *  (createOptionsFromStub). Written as the row's own `no_memory`, so the mark reads one field before and after the server's row. */
  setStubNoMemory: (id: string, on: boolean) => void;
};

type StubDraft = { sessions: Record<string, any>; conversations: Record<string, any> };

/** A composer opened for a task (a compose link) is born bound to it: the
 *  create carries the stub's _linkedObject (createSessionFromStub), and the
 *  server links the session and makes it the task's owner in the same
 *  transaction, as the task list's start does. active_task is the new
 *  session's task badge (header, sidebar) from its first optimistic paint, as
 *  ContextChatInput sets it; the composer itself draws no task chip. */
export function bindComposeTask(
  store: { syncRecord: (field: string, id: string, record: any) => void },
  stubId: string,
  task: NonNullable<ComposeContext["linkedTask"]>,
): void {
  const activeTask = { _id: task._id, short_id: task.short_id, title: task.title, status: task.status };
  store.syncRecord("sessions", stubId, { _linkedObject: { type: "task", id: task._id }, active_task: activeTask });
  store.syncRecord("conversations", stubId, { active_task_id: task._id, active_task: activeTask });
}

/** A composer opened from a compose link's start: the stub keeps what the create
 *  links (createSessionFromStub), so a heal that re-issues it links the same. */
export function bindComposeStart(
  store: { syncRecord: (field: string, id: string, record: any) => void },
  stubId: string,
  start: SessionStart,
): void {
  store.syncRecord("sessions", stubId, { _start: start });
}

/** Stamp a workspace start's machine, model and effort on a compose stub, so
 *  its pickers open on them (lib/sessionStarts). The folder and the agent
 *  ride the stub's own create (ComposeContext.projectPath / agentType). */
export function bindComposeLaunch(
  store: Pick<ComposeSliceState, "stampStubStart"> & {
    setSessionTargetDevice: (id: string, deviceId: string | null, opts?: { picked?: boolean }) => void;
    setConversationModel: (id: string, opts: { model?: string | null; effort?: string | null }) => void;
  },
  stubId: string,
  launch: NonNullable<ComposeContext["launch"]>,
): void {
  // Opening is not a choice to undo: the stamp is where the pickers start.
  withoutUndo(() => {
    // Opened on a start by name: the prompt's own guess leaves it alone.
    if (launch.deviceId) store.setSessionTargetDevice(stubId, launch.deviceId, { picked: true });
    store.stampStubStart(stubId, { applied: true, picked: true });
    if (launch.model || launch.effort) store.setConversationModel(stubId, { model: launch.model ?? null, effort: launch.effort ?? null });
  });
}

/** The draft content held for a compose stub, or null when there is none worth
 *  keeping. MessageInput persists text and pasted images (blob previews
 *  included) into drafts[id] synchronously as they change. */
export function composeDraftContent(
  state: { drafts: Record<string, any> },
  id: string | null | undefined,
): { text: string; images: DraftImageRow[] } | null {
  return id ? draftContent(state.drafts[id]) : null;
}

/** The newest kept compose draft no open composer holds: a local stub
 *  (never created on the server) flagged _hasDraft with content in it. An
 *  empty composer reopens onto it, so dismissing never loses what was typed. */
export function findKeptComposeDraft(state: {
  sessions: Record<string, any>;
  drafts: Record<string, any>;
  pendingSessionCreates: Record<string, unknown>;
  composes: ComposeInstance[];
}): string | null {
  const held = new Set(state.composes.map((c) => c.stubId).filter(Boolean));
  let best: { id: string; at: number } | null = null;
  for (const [id, row] of Object.entries(state.sessions)) {
    if (!row?._hasDraft || isConvexId(id) || held.has(id) || state.pendingSessionCreates[id]) continue;
    if (!composeDraftContent(state, id)) continue;
    const at = row.updated_at ?? row.started_at ?? 0;
    if (!best || at > best.at) best = { id, at };
  }
  return best?.id ?? null;
}

export function createComposeSlice(set: any, get: any): ComposeSliceState {
  const patch = (id: number, fields: Partial<ComposeInstance>) =>
    set({ composes: (get().composes as ComposeInstance[]).map((c) => (c.id === id ? { ...c, ...fields } : c)) });
  // A modal making way for another: one holding a draft steps down to the dock,
  // an empty one goes (its unmount abandons the empty stub).
  const displaceModal = (list: ComposeInstance[]): ComposeInstance[] =>
    list.flatMap((c) =>
      c.mode !== "modal" ? [c]
        : (flushDraftWrite(c.stubId), composeDraftContent(get(), c.stubId)) ? [{ ...c, mode: "dock" as const, collapsed: true }]
        : []);
  return {
    composes: [],
    composeNonce: 0,
    openCompose: (initialQuery, context, opts) => {
      const id = get().composeNonce + 1;
      const dock = !!opts?.dock;
      // Two open docks fit beside each other on a laptop; a third opening
      // folds the oldest open one to its title bar.
      const open = (get().composes as ComposeInstance[]).filter((c) => c.mode === "dock" && !c.collapsed);
      const fold = dock && open.length >= 2 ? open[0].id : null;
      const rest = dock
        ? (get().composes as ComposeInstance[]).map((c) => (c.id === fold ? { ...c, collapsed: true } : c))
        : displaceModal(get().composes);
      set({ composeNonce: id, composes: [...rest, { id, mode: dock ? "dock" : "modal", collapsed: false, initialQuery, context }] });
    },
    closeCompose: (id) =>
      set({ composes: (get().composes as ComposeInstance[]).filter((c) => (id == null ? c.mode !== "modal" : c.id !== id)) }),
    bindComposeStub: (id, stubId) => patch(id, { stubId }),
    dockCompose: (id) => {
      const target = (get().composes as ComposeInstance[]).find((c) => (id == null ? c.mode === "modal" : c.id === id));
      if (target) patch(target.id, { mode: "dock", collapsed: false });
    },
    expandCompose: (id) =>
      set({
        composes: displaceModal(get().composes).map((c) => (c.id === id ? { ...c, mode: "modal" as const, collapsed: false } : c)),
      }),
    setComposeCollapsed: (id, collapsed) => patch(id, { collapsed }),
    toggleComposeDock: () => {
      if ((get().composes as ComposeInstance[]).some((c) => c.mode === "modal")) get().dockCompose();
      else get().openCompose(undefined, undefined, { dock: true });
    },
    stampStubStart: sync(function (this: StubDraft, id: string, stamp: StartStamp) {
      for (const row of [this.sessions[id], this.conversations[id]]) {
        if (!row) continue;
        if (stamp.applied) row._start_n = (row._start_n ?? 0) + 1;
        if (stamp.picked !== undefined) row._start_picked = stamp.picked;
        if (stamp.guess !== undefined) row._start_guess = stamp.guess;
        if (stamp.from === null) delete row._start_from;
        else if (stamp.from !== undefined) row._start_from = stamp.from;
        if (stamp.hint !== undefined) row._start_hint = stamp.hint;
      }
    }),
    setStubFireAndForget: sync(function (this: StubDraft, id: string, on: boolean) {
      const row = this.sessions[id];
      if (!row || isConvexId(id)) return;
      // A commit makes an ephemeral session an ordinary one, so the two never ride together: the later press wins.
      if (on) {
        row._fireAndForget = true;
        if (row._temporary) {
          // Ephemeral had made it private. Losing the expiry must not show it to the team: that takes a pick in the sharing menu.
          for (const held of [row, this.conversations[id]]) if (held) { held._visibility = "private"; if (held._team === "team") delete held._team; }
          dropTemporaryIntentEverywhere(this, id, "setStubFireAndForget", get);
        }
      } else delete row._fireAndForget;
    }),
    setStubTemporary: sync(function (this: StubDraft, id: string, on: boolean) {
      if (isConvexId(id)) return;
      const row = this.sessions[id];
      if (on) { if (row) { row._temporary = true; delete row._fireAndForget; } }
      else dropTemporaryIntentEverywhere(this, id, "setStubTemporary", get);
    }),
    setStubNoMemory: sync(function (this: StubDraft, id: string, on: boolean) {
      if (isConvexId(id)) return;
      for (const row of [this.sessions[id], this.conversations[id]]) {
        if (!row) continue;
        if (on) row.no_memory = true;
        else delete row.no_memory;
      }
    }),
  };
}
