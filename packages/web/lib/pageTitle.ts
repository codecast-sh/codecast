import { pathLabel } from "./pathLabel";
import { tabTitle } from "./tabTitle";
import { activeWorkspaceKey } from "./workspaceScope";
import { teamMembersOf } from "./activeTeam";

/** The surface a path is on and the specific thing it shows ("Inbox",
 *  "Fix the auth race"), named the way the tab strip names it. The window
 *  title and the chat's way back (lib/chatReturn) both read it, so a page is
 *  called one thing everywhere. */
export function pageTitleParts(path: string, s: any): { surface: string; thing: string } {
  const label = pathLabel(path);
  // An inbox window titles by the session it is SHOWING (the store pointer);
  // the URL's ?s= deep link is the fallback inside tabTitle.
  const inboxish = path.startsWith("/inbox") || path.startsWith("/conversation");
  const sessionId = inboxish ? s.currentSessionId ?? undefined : undefined;
  // The same arguments the tab strip passes, so a tab and its window name a
  // goal, role, project or person the same way.
  const thing = tabTitle({ id: "window", path, sessionId, title: "", createdAt: 0 }, s.sessions, s.chatChannels, teamMembersOf(s), s.currentUser?._id, s.initiatives, activeWorkspaceKey(s.clientState.ui?.active_team_id, s.currentUser?._id), s);
  // An object on the Org screen sits on the Org surface once its name is
  // known ("Codecast Org | Win the private network"); its kind and handle
  // ("Goal in-1") stand in only until the store holds the row.
  const surface = path.startsWith("/org/") && thing !== label ? "Org" : label;
  return { surface, thing };
}
