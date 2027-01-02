// The command menu's pick lists for one session that a session menu shows as a
// submenu: which workspace, which priority, how loudly it notifies, and when
// "Since you looked" shows. Each reads the store once when the list opens and
// writes through the action its submenu uses. Press a row through
// useReviewedPick: one that shares the session carries the review to show first,
// and one that takes it from a team says so, for the changes that team keeps.
import type { ComponentType } from "react";
import { Bell, ListRestart, Lock, Target, Users, X } from "lucide-react";
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import type { LeavingTeam } from "../hooks/useReviewedPick";
import { workspaceMoveLedger } from "../components/consequential/workspaceMoveLedger";
import { useInboxStore } from "../store/inboxStore";
import { gestureToast } from "../store/undoStack";
import { sessionNotifyKey } from "../store/sessionNotifyTypes";
import { moveSessionToPriority, priorityTargetsNow, sessionPriorityOf, takeSessionOffPriority, workspaceLabel } from "./priorityTargetsNow";
import { recapPrefsOf, sessionChoicePatch, type RecapSessionChoice } from "./recapSetting";
import { sessionWorkspaceOf } from "./sessionFlowWorkspace";
import { NOTIFY_LEVELS, type NotifyLevelChoice } from "./sessionNotify";
import { leavesTeam, workspaceChoices } from "./sessionWorkspace";
import { workspaceKeyHasFeatureIn } from "./teamFeatureRule";

export type SessionPickMode = "session_workspace" | "session_priority" | "session_notify" | "session_recap";
type Pick = { key: string; label: string; active?: boolean; section?: string; icon?: ComponentType<{ className?: string }>; review?: SwitchLedger | null; leaves?: LeavingTeam; run: () => void };

const TITLE: Record<SessionPickMode, string> = {
  session_workspace: "Move to workspace…",
  session_priority: "Move to priority…",
  session_notify: "Notifications for this session…",
  session_recap: "Since you looked, for this session…",
};
export const RECAP_CHOICES: Array<{ value: RecapSessionChoice; label: string }> = [
  { value: "default", label: "Use my default" },
  { value: "always", label: "Always for this session" },
  { value: "off", label: "Off for this session" },
];

export const isSessionPick = (mode: string): mode is SessionPickMode => Object.prototype.hasOwnProperty.call(TITLE, mode);
export const sessionPickTitle = (mode: SessionPickMode): string => TITLE[mode];

/** The rows of one pick list; empty when the session offers no such choice. */
export function sessionPicks(mode: SessionPickMode, session: any): Pick[] {
  const s = useInboxStore.getState();
  const id = String(session._id);
  if (mode === "session_workspace") {
    const choices = workspaceChoices(session, s.teams as any, s.currentUser?._id) ?? [];
    if (choices.length < 2) return [];
    const from = choices.find((c) => c.current);
    return choices.map((c) => ({
      key: c.teamId ?? "personal", label: c.name, active: c.current, icon: c.teamId ? Users : Lock,
      review: workspaceMoveLedger(session, from, c),
      ...(!c.current && leavesTeam(session, c.teamId) ? { leaves: { conversationId: id, move: c } } : {}),
      run: () => { if (!c.current) gestureToast(`Moved to ${c.name}`, () => useInboxStore.getState().moveSessionToWorkspace(id, c.teamId)); },
    }));
  }
  if (mode === "session_priority") {
    const { groups, rows } = priorityTargetsNow();
    const on = sessionPriorityOf(session, rows);
    return [
      ...groups.flatMap((g) => g.targets.map((t) => ({
        key: t.shortId, label: `#${t.rank} ${t.title}`, active: t.id === String(on?._id), icon: Target,
        section: groups.length > 1 ? workspaceLabel(g.workspace) : undefined,
        run: () => { if (t.id !== String(on?._id)) moveSessionToPriority(id, on, t.shortId, t.title); },
      }))),
      ...(on ? [{ key: "__off__", label: `Take off ${on.title}`, icon: X, run: () => takeSessionOffPriority(id, on) }] : []),
    ];
  }
  if (mode === "session_notify") {
    const level = ((s.sessionNotify as any)[sessionNotifyKey(id)]?.level ?? "default") as NotifyLevelChoice;
    return NOTIFY_LEVELS.map((l) => ({ key: l.key, label: l.label, active: l.key === level, icon: Bell, run: () => useInboxStore.getState().setSessionNotify(id, l.key) }));
  }
  if (!workspaceKeyHasFeatureIn(s.teams as any, sessionWorkspaceOf(s as any, id), "session_recap")) return [];
  const ui = s.clientState.ui as any;
  const current = recapPrefsOf(ui, id).session;
  return RECAP_CHOICES.map((c) => ({ key: c.value, label: c.label, active: c.value === current, icon: ListRestart, run: () => useInboxStore.getState().updateClientUI(sessionChoicePatch(ui, id, c.value) as any) }));
}
