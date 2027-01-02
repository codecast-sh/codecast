// The long-press menu's "Move to workspace…" (the web's right-click submenu):
// a row that opens a sheet of Personal and the owner's teams, the current one
// checked. No row on a session the viewer does not own, a team session, or
// when the viewer has no team to move it to.
import { useInboxStore, type InboxSession } from '@codecast/web/store/inboxStore';
import { leavesTeam, workspaceChoices, type WorkspaceChoice } from '@codecast/web/lib/sessionWorkspace';
import { showActionSheet, type SheetItem } from '@/lib/popups';

/** `onLeave`: a move that takes the session away from a team, which the caller reviews (components/session/HideSession). */
export function workspaceSheetItems(session: InboxSession, onLeave: (session: InboxSession, to: WorkspaceChoice) => void): SheetItem[] {
  const store = useInboxStore.getState();
  const choices = workspaceChoices(session, store.teams as any, store.currentUser?._id);
  if (!choices || choices.length < 2) return [];
  const move = (to: WorkspaceChoice) => {
    if (to.current) return;
    if (leavesTeam(session, to.teamId)) onLeave(session, to);
    // The store action records its own Undo on the bar.
    else useInboxStore.getState().moveSessionToWorkspace(session._id, to.teamId);
  };
  const pick = () => showActionSheet('Move to workspace', choices.map((c) => ({
    label: c.name,
    icon: c.teamId ? 'users' : 'lock',
    selected: c.current,
    onPress: () => move(c),
  })));
  return [{ label: 'Move to workspace…', icon: 'users', onPress: pick }];
}
