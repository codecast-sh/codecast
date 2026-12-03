"use client";
// Moving work on the chart: a session or a role dropped on a person or a role
// reports there from now on. A drop, a pick from the node menu or the picker
// moves at once, and the toast carries an Undo. Who may pick up what is decided here,
// so a card the server would refuse is never draggable and nothing snaps back
// silently: an admin moves anything, a role's host moves the role, a session's
// owner moves the session. A role never moves under itself or its own reports.
// A person moves under a person: an admin moves anyone, a person moves
// themself, anyone takes a person under themself, and a manager lets a report
// go (to the top of the chart). Never under someone who reports to them.
// The writes are the store's reparent actions: the card moves in the same tick
// and the server's answer comes back as a toast. MoveConfirm stays for the
// session map, which asks before a move.
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ArrowRightLeft, ArrowUpToLine, Search } from "lucide-react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useEventListener } from "../../hooks/useEventListener";
import { sessionWorkState, useInboxStore, type InboxSession } from "../../store/inboxStore";
import { managersAfterMove, orgPersonReparentMakesCycle, orgRoleReparentMakesCycle, reparentToastLine, roleMayHoldSessionRow } from "../../store/orgSlice";
import { mayChangeManagers } from "../../store/orgProfile";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../ui/dialog";
import { Avatar } from "../tasks/TaskCommentStream";
import { OrgButton } from "./OrgButton";
import { parentNodeId, type OrgLayoutNode } from "./orgLayout";
import type { OrgReparentRequest } from "./OrgGraph";
import type { MoveSubject, OrgPeopleView } from "./useOrgPeopleView";
import { sameParent, type OrgParentRef, type OrgSession, type OrgTree } from "./orgTypes";

/** `ref` null: the top of the chart (a person who reports to nobody). */
export type MoveTarget = { ref: OrgParentRef | null; id: string; title: string; sub: string; kind: "person" | "role" | "top"; image?: string };

const TOP_TARGET_ID = "top";
export const sameTarget = (a: OrgParentRef | null, b: OrgParentRef | null) => (a && b ? sameParent(a, b) : a === b);

export type OrgMoves = {
  canEditRole: (roleId: string) => boolean;
  canMoveSession: (s: OrgSession) => boolean;
  /** Whether `userId` may go under `managerId` (null: the top) by this viewer's hand. */
  canMovePerson: (userId: string, target: OrgParentRef | null) => boolean;
  canDropPerson: (userId: string, target: OrgParentRef) => boolean;
  /** Which cards may be picked up at all. */
  canDrag: (n: OrgLayoutNode) => boolean;
  /** A drop on the People chart: moves at once, with an Undo on the toast. */
  requestMove: (req: OrgReparentRequest) => void;
  /** A move the person already chose (the menu, the picker, a drop on the Everything chart). */
  move: (subject: MoveSubject, target: OrgParentRef | null, targetTitle: string) => void;
  /** Sessions dropped from the inbox (one card or its whole selection): each moves at once, then one toast. */
  dropSessions: (conversationIds: readonly string[], target: OrgParentRef, targetTitle: string) => void;
  /** Every person and live role a subject could report to, minus where it would close a loop. */
  targetsFor: (subject: MoveSubject) => MoveTarget[];
  /** The searchable list of every target, for one subject or a whole selection. */
  openPicker: (subjects: MoveSubject | MoveSubject[]) => void;
  /** Bumped after a cancelled or settled drop, so the chart puts the card back in its slot. */
  resetKey: number;
  /** The picker; render it anywhere on the screen. */
  ui: ReactNode;
};

export function useOrgMoves(tree: OrgTree | null, people: Pick<OrgPeopleView, "findSession" | "currentParentOf" | "movePagedSession">): OrgMoves {
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const [picker, setPicker] = useState<MoveSubject[] | null>(null);
  const openPicker = useCallback((x: MoveSubject | MoveSubject[]) => setPicker(Array.isArray(x) ? x : [x]), []);
  const [resetKey, setResetKey] = useState(0);
  const bump = useCallback(() => setResetKey((k) => k + 1), []);

  const me = tree?.people.find((p) => p.is_me) ?? (meId ? tree?.people.find((p) => p.user_id === meId) : undefined);
  const myId = me?.user_id ?? meId;
  const isAdmin = me?.role === "admin" || me?.role === "owner" || tree?.workspace.kind === "user";
  const canEditRole = useCallback((roleId: string) => {
    const r = tree?.roles.find((x) => x._id === roleId);
    return !!r && (isAdmin || r.host_user_id === myId);
  }, [tree, isAdmin, myId]);
  const canMoveSession = useCallback((s: OrgSession) => isAdmin || s.owner_user_id === myId, [isAdmin, myId]);
  const teamId = tree?.workspace.kind === "team" ? tree.workspace.id : null;
  // The server's rule (orgPeople.performSetManagers), on the list the move writes.
  const canMovePerson = useCallback((userId: string, target: OrgParentRef | null) => {
    if (!teamId || !myId || !tree) return false;
    return mayChangeManagers(tree, userId, managersAfterMove(tree, userId, target));
  }, [teamId, myId, tree]);
  const canDropPerson = useCallback((userId: string, target: OrgParentRef) => canMovePerson(userId, target), [canMovePerson]);
  // Who may drop a person where is canDropPerson's (the managers rule); in a team every person card can be picked up.
  const canDrag = useCallback((n: OrgLayoutNode) => (n.kind === "session" ? canMoveSession(n.session) : n.kind === "role" ? canEditRole(n.role._id) : n.kind === "person" ? !!teamId : false), [canMoveSession, canEditRole, teamId]);

  const { findSession, currentParentOf, movePagedSession } = people;
  /** Write one move. Resolves to the line the toast says, or null when it says nothing of its own. */
  const commit = useCallback(async (subject: MoveSubject, target: OrgParentRef | null, targetTitle: string): Promise<string | null> => {
    const st = useInboxStore.getState();
    if (subject.kind === "person") {
      if (!teamId) return null;
      if (!tree) return null;
      st.reparentOrgPerson(teamId, subject.id, managersAfterMove(tree, subject.id, target));
      return target ? `${subject.title} now reports to ${targetTitle}.` : `${subject.title} now reports to nobody.`;
    }
    if (!target) return null;
    if (subject.kind === "session") {
      // The row may live only in a loaded page (past the tree's top N) or only
      // in the inbox: the slice gets it so counts move, and the pages draw it once, under the target.
      const row = findSession(subject.id) ?? inboxOrgSession(subject.id, st.sessions[subject.id]);
      movePagedSession(subject.id, target, row);
      const r = await st.reparentOrgSession(subject.id, target, { row });
      return r ? reparentToastLine(r.short_id ?? row?.short_id ?? "The session", targetTitle, "session", r.told) : null;
    }
    // One line says both things (S11): the role, and how many hands were told.
    const handle = tree?.roles.find((r) => r._id === subject.id)?.handle;
    const r = await st.reparentOrgRole(subject.id, target);
    return r ? reparentToastLine(handle ? `@${handle}` : subject.title, targetTitle, "role", r.told) : null;
  }, [tree, teamId, findSession, movePagedSession]);

  /** The server's privacy rule (roleMayHoldSession), read off the inbox row:
   *  a team role never takes a session its team cannot see. The chart's own
   *  session rows carry no privacy, so a row the inbox lacks is left to the server. */
  const sessionMayGoUnderRole = useCallback((sessionId: string, roleId: string): boolean => {
    const role = tree?.roles.find((r) => r._id === roleId);
    const st = useInboxStore.getState();
    const row = (st.sessions as Record<string, any>)[sessionId] ?? (st.conversations as Record<string, any> | undefined)?.[sessionId];
    return !role || roleMayHoldSessionRow(role, row);
  }, [tree]);

  /** Whether a subject may go under a target at all: allowed, not where it is, no loop. */
  const allowed = useCallback((subject: MoveSubject, target: OrgParentRef | null): boolean => {
    if (!tree) return false;
    if (subject.kind === "person") {
      if (target && ((target.kind === "user" && target.user_id === subject.id) || orgPersonReparentMakesCycle(tree, subject.id, target))) return false;
      if (!canMovePerson(subject.id, target)) return false;
    } else if (!target) {
      return false;
    } else if (subject.kind === "role") {
      if (!canEditRole(subject.id)) return false;
      if (target.kind === "role" && target.role_id === subject.id) return false;
      if (orgRoleReparentMakesCycle(tree, subject.id, target)) return false;
    } else {
      // A session the chart does not hold yet comes from the inbox; the server decides who may file it.
      const s = findSession(subject.id);
      if (s ? !canMoveSession(s) : !useInboxStore.getState().sessions[subject.id]) return false;
      if (target.kind === "role" && !sessionMayGoUnderRole(subject.id, target.role_id)) return false;
    }
    return !sameTarget(currentParentOf(subject), target);
  }, [tree, canEditRole, canMoveSession, canMovePerson, findSession, currentParentOf]);

  const titleOf = useCallback((ref: OrgParentRef | null) => {
    if (!ref) return "nobody";
    if (ref.kind === "user") return tree?.people.find((p) => p.user_id === ref.user_id)?.name ?? "them";
    return tree?.roles.find((r) => r._id === ref.role_id)?.name ?? "the role";
  }, [tree]);

  /** Every move on the chart: what may move goes at once, the card lands in the
   *  same tick, and one toast says where with an Undo that puts each back where it was. */
  const moveAll = useCallback((subjects: MoveSubject[], target: OrgParentRef | null, targetTitle: string, undoable = true) => {
    const moving = subjects.filter((x) => allowed(x, target));
    if (!moving.length) {
      // A drop the privacy rule refuses says why, in the server's words, rather than snapping back silently.
      if (target?.kind === "role" && subjects.some((x) => x.kind === "session" && !sessionMayGoUnderRole(x.id, target.role_id))) {
        const handle = tree?.roles.find((r) => r._id === target.role_id)?.handle;
        toast.error(`That session is private to you, and ${handle ? `@${handle}` : targetTitle} is a role your team can read; share the session with the team first, or keep it under you.`);
      }
      return 0;
    }
    const from = moving.map((x) => ({ subject: x, ref: currentParentOf(x) }));
    const undo = undoable ? { label: "Undo", onClick: () => { for (const f of from) void commit(f.subject, f.ref, titleOf(f.ref)).catch(() => {}); toast.success(moving.length === 1 ? "Moved back." : `${moving.length} moved back.`); } } : undefined;
    const lines = moving.map((x) => commit(x, target, targetTitle).catch(() => null));
    if (moving.length === 1) void lines[0].then((line) => { if (line) toast.success(line, undo ? { action: undo } : undefined); });
    else toast.success(`${moving.length} now report to ${targetTitle}.`, undo ? { action: undo } : undefined);
    return moving.length;
  }, [allowed, currentParentOf, commit, titleOf, sessionMayGoUnderRole, tree]);

  const requestMove = useCallback((req: OrgReparentRequest) => {
    // A multi-selection moves what may move; the rest stays where it is.
    moveAll([req.subject, ...(req.also ?? [])], req.target, req.targetTitle);
    bump();
  }, [moveAll, bump]);
  const move = useCallback((subject: MoveSubject, target: OrgParentRef | null, targetTitle: string) => {
    setPicker(null);
    moveAll([subject], target, targetTitle);
  }, [moveAll]);
  const dropSessions = useCallback((ids: readonly string[], target: OrgParentRef, targetTitle: string) => {
    moveAll(ids.map((id): MoveSubject => ({ kind: "session", id, title: "" })), target, targetTitle);
  }, [moveAll]);

  const allTargets = useMemo<MoveTarget[]>(() => (tree ? [
    ...tree.people.map((p) => ({ ref: { kind: "user", user_id: p.user_id } as OrgParentRef, id: parentNodeId({ kind: "user", user_id: p.user_id }), title: p.name, sub: p.is_me ? "you" : p.role, kind: "person" as const, image: p.image })),
    ...tree.roles.filter((r) => r.status !== "retired").map((r) => ({ ref: { kind: "role", role_id: r._id } as OrgParentRef, id: parentNodeId({ kind: "role", role_id: r._id }), title: r.name, sub: `@${r.handle}`, kind: "role" as const })),
  ] : []), [tree]);
  const targetsFor = useCallback((subject: MoveSubject): MoveTarget[] => {
    if (subject.kind === "person") {
      // People only, plus the top of the chart, each one this viewer may pick.
      const top: MoveTarget = { ref: null, id: TOP_TARGET_ID, title: "Nobody", sub: "top of the chart", kind: "top" };
      return [...allTargets, top].filter((t) => (t.ref === null || t.ref.kind === "user") && allowed(subject, t.ref)
        || sameTarget(currentParentOf(subject), t.ref));
    }
    if (subject.kind === "session") return allTargets.filter((t) => t.ref?.kind !== "role" || sessionMayGoUnderRole(subject.id, t.ref.role_id));
    return allTargets.filter((t) => !(t.ref?.kind === "role" && (t.ref.role_id === subject.id || (tree && orgRoleReparentMakesCycle(tree, subject.id, t.ref)))));
  }, [allTargets, tree, allowed, currentParentOf, sessionMayGoUnderRole]);

  const ui = (
    <>
      {picker && (
        <MovePicker
          subjects={picker}
          current={picker.length === 1 ? currentParentOf(picker[0]) : undefined}
          // A group sees every target at least one of it may move to.
          targets={picker.length === 1 ? targetsFor(picker[0]) : allTargets.filter((t) => picker.some((x) => allowed(x, t.ref)))}
          onPick={(t) => { setPicker(null); moveAll(picker, t.ref, t.title); }}
          onClose={() => setPicker(null)}
        />
      )}
    </>
  );
  return { canEditRole, canMoveSession, canMovePerson, canDropPerson, canDrag, requestMove, move, dropSessions, targetsFor, openPicker, resetKey, ui };
}

/** An inbox row the chart does not hold yet, as the chart's session row, so the move paints under its target at once. */
function inboxOrgSession(id: string, s: InboxSession | undefined): OrgSession | null {
  if (!s) return null;
  return { _id: id, short_id: id.slice(0, 7), title: s.title ?? "", agent_type: s.agent_type, state: sessionWorkState(s), updated_at: s.updated_at, subagent_count: 0, is_anchor: false, project_path: s.project_path, git_branch: s.git_branch };
}

// ---------------------------------------------------------------- confirm popover

export function MoveConfirm({ req, onConfirm, onCancel }: { req: OrgReparentRequest; onConfirm: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useMountEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button[data-primary]")?.focus();
  });
  useEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); onCancel(); }
  }, undefined, { capture: true });
  const w = 280;
  const x = Math.max(12, Math.min(req.at.x - w / 2, (typeof window !== "undefined" ? window.innerWidth : 1200) - w - 12));
  const y = Math.max(12, req.at.y + 14);
  return (
    <>
      <div className="fixed inset-0 z-40" onMouseDown={onCancel} />
      <div ref={ref} className="fixed z-50 rounded-xl border p-3 org-pop-in" style={{ left: x, top: y, width: w, background: "var(--sol-card)", borderColor: "color-mix(in srgb, var(--sol-border) 45%, transparent)", boxShadow: "0 18px 48px -18px rgba(0,0,0,0.5), 0 3px 10px rgba(0,0,0,0.12)" }} role="dialog" aria-modal="false" aria-label="Confirm move" data-move-confirm>
        <div className="text-[12.5px] leading-snug" style={{ color: "var(--sol-text)" }}>
          Move <b className="font-semibold">{req.subject.title}</b>{req.also?.length ? <> and {req.also.length} more</> : null} under <b className="font-semibold">{req.targetTitle}</b>?
        </div>
        <div className="mt-1 text-meta" style={{ color: "var(--sol-text-dim)" }}>
          {req.subject.kind === "session"
            // A drop on a person ADDS them as an owner and hands them the
            // reporting line (performReparentSession defaults a bare user target to `add`).
            ? req.target.kind === "user" ? "This person also owns the session, and it reports to them." : "The session keeps its owners and reports to this role."
            : req.subject.kind === "person" ? "They and everyone under them move together."
            : "The role and everything under it move together."}
        </div>
        <div className="mt-2.5 flex items-center justify-end gap-1.5">
          <button type="button" onClick={onCancel} className="h-7 px-2.5 rounded-md text-[12px] hover:bg-sol-bg-highlight" style={{ color: "var(--sol-text-muted)" }} data-move-cancel>Cancel</button>
          <OrgButton primary data-primary onClick={onConfirm} size="sm">Move</OrgButton>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- move picker

function MovePicker({ subjects, current, targets, onPick, onClose }: { subjects: MoveSubject[]; /** Where a single subject reports now; undefined for a group. */ current: OrgParentRef | null | undefined; targets: MoveTarget[]; onPick: (t: MoveTarget) => void; onClose: () => void }) {
  const one = subjects.length === 1 ? subjects[0] : null;
  const [q, setQ] = useState("");
  const needle = q.toLowerCase();
  const list = targets.filter((t) => !q || t.title.toLowerCase().includes(needle) || t.sub.toLowerCase().includes(needle));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[380px] p-0 gap-0 overflow-hidden" style={{ background: "var(--sol-card)", borderColor: "color-mix(in srgb, var(--sol-border) 40%, transparent)" }}>
        <DialogHeader className="px-4 pt-4 pb-2">
          <DialogTitle className="text-[15px]" style={{ fontFamily: "var(--font-serif)" }}>{one ? `Move ${one.kind}` : `Move ${subjects.length}`}</DialogTitle>
          <DialogDescription className="text-[12px] truncate" style={{ color: "var(--sol-text-muted)" }}>{one ? one.title : subjects.map((x) => x.title).filter(Boolean).join(", ")}</DialogDescription>
        </DialogHeader>
        <div className="px-3 pb-2">
          <div className="flex items-center gap-2 h-9 px-2.5 rounded-lg border" style={{ borderColor: "color-mix(in srgb, var(--sol-border) 40%, transparent)", background: "var(--sol-bg-alt)" }}>
            <Search className="w-3.5 h-3.5" style={{ color: "var(--sol-text-dim)" }} />
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Person or role…" className="flex-1 bg-transparent outline-none text-[13px]" style={{ color: "var(--sol-text)" }} />
          </div>
        </div>
        <div className="max-h-[320px] overflow-y-auto px-2 pb-3">
          {list.length === 0 && <p className="px-2.5 py-3 text-[12px]" style={{ color: "var(--sol-text-dim)" }}>No match.</p>}
          {list.map((t) => {
            const isCurrent = current !== undefined && sameTarget(current, t.ref);
            return (
              <button key={t.id} type="button" disabled={isCurrent} onClick={() => onPick(t)} className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors hover:bg-sol-bg-highlight/70 disabled:opacity-50 disabled:cursor-default">
                {t.kind === "person" ? <Avatar name={t.title} image={t.image} /> : t.kind === "top" ? <ArrowUpToLine className="w-4 h-4" style={{ color: "var(--sol-text-dim)" }} /> : <span className="w-5 h-5 rounded-md inline-flex items-center justify-center text-meta font-semibold" style={{ background: "var(--sol-violet)", color: "var(--sol-bg)", fontFamily: "var(--font-mono)" }}>@</span>}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium" style={{ color: "var(--sol-text)" }}>{t.title}</span>
                  <span className="block truncate text-meta" style={{ color: "var(--sol-text-dim)" }}>{t.sub}{isCurrent ? " · current" : ""}</span>
                </span>
                {!isCurrent && <ArrowRightLeft className="w-3.5 h-3.5" style={{ color: "var(--sol-text-dim)" }} />}
              </button>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
