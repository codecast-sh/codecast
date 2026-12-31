// A compose link's start (lib/composeLink `priority`) opens the composer with
// the priority the create links the session to (dispatch createSession, which puts the session
// in the priority's workspace). The server can still refuse the link (the
// person picked Hidden, the folder is locked private, the priority went
// away); then the person is told so, instead of finding the session unlinked.
// Both apps: web says it in a toast, the phone in an alert (`say`).
import { useInboxStore } from "../store/inboxStore";
import type { SessionStart } from "../store/composeSlice";
import { priorityWorkspaceIn } from "./priorityStartFolder";
import { paintedRow } from "./priorities";

/** How long after the create a refusal is still told: the server's row lands well within it. */
const WATCH_MS = 60_000;

/**
 * What the server's row says of a Start's link: null while only the local
 * stub is known (its `priority_id` is unset; the server always sends one,
 * null when unlinked), "linked", or the sentence telling the person why not.
 * A folder the person mapped to a team keeps its sessions there, and a Start
 * never shares a private one, so those are the usual reasons. `runsIt`: for an
 * orchestrator's start, whether the priority names this session (orchestratorIs).
 */
export function startLinkVerdict(
  row: { priority_id?: string | null; is_private?: boolean; team_id?: string | null } | undefined,
  start: SessionStart,
  priorityWorkspace: string | undefined,
  teamName: (teamId: string) => string | undefined = () => undefined,
  runsIt?: boolean,
): null | "linked" | string {
  if (!row || row.priority_id === undefined) return null;
  const what = start.priority ?? "the priority";
  // An ordinary session can sit on the priority too, so an orchestrator's start asks which session the priority names.
  if (start.orchestrator && row.priority_id && runsIt === undefined) return null;
  if (row.priority_id && (!start.orchestrator || runsIt)) return "linked";
  // Refused only when it has one already, or is no longer open.
  if (start.orchestrator) return `${what} already has an orchestrator or is closed, so this is an ordinary private session`;
  // A priority the store holds no row of: why is unknown here, so say only what happened.
  if (!priorityWorkspace) return `This session isn't on ${what}`;
  if (row.team_id && priorityWorkspace !== `team:${row.team_id}`) return `This folder belongs to ${teamName(String(row.team_id)) ?? "another team"}, so the session isn't on ${what}`;
  if (row.is_private && priorityWorkspace?.startsWith("team:")) return `This session is private, so it isn't on ${what}: share it with the team to link it`;
  return `This session isn't on ${what}`;
}

/** Whether the priority's orchestrator is session `id`, by the server's word: undefined while the store holds no row of it, or only the start's own paint. */
export function orchestratorIs(s: any, shortId: string, id: string): boolean | undefined {
  const row = paintedRow(s, shortId);
  if (!row || s.pending?.[`priorities:${row._id}:session_id`]) return undefined;
  return row.session_id === id;
}

/** Passes `created` through; once it resolves, says (`say`) if the server's row came back without the Start's link. */
export function sayIfStartUnlinked<T>(created: Promise<T>, start: SessionStart | null | undefined, say: (message: string) => void): Promise<T> {
  if (!start?.priority) return created;
  created.then((id) => {
    if (typeof id !== "string") return;
    const settle = (s: ReturnType<typeof useInboxStore.getState>): boolean => {
      const row = (s.sessions as Record<string, any>)[id];
      const workspace = priorityWorkspaceIn(s as any, start.priority!);
      const teamName = (teamId: string) => (s.teams ?? []).find((t: any) => String(t._id) === teamId)?.name as string | undefined;
      const verdict = startLinkVerdict(row, start, workspace, teamName, start.orchestrator ? orchestratorIs(s, start.priority!, id) : undefined);
      if (verdict && verdict !== "linked") say(verdict);
      return verdict != null;
    };
    if (settle(useInboxStore.getState())) return;
    const stop = useInboxStore.subscribe((s) => { if (settle(s)) { stop(); clearTimeout(timer); } });
    const timer = setTimeout(stop, WATCH_MS);
  }, () => {});
  return created;
}

/** Where the composer would put a Start's session (sessionVisibilityPreview.creationTeam, given the priority): its team, or null for none. */
export type StartDestination = { team_id: string; team_name: string; visibility: string } | null | undefined;

/**
 * Before Send: whether a Start's session will land where its priority is, as
 * dispatch createSession and lib/priorityLinks linkSession decide. Null when
 * it will (or nothing is known yet); else why not: the folder keeps it in
 * another team (`folder`), it would stay private on its priority's team
 * (`private`, which the person can fix by sharing), or the folder keeps it
 * private outright (`locked`).
 */
export function startLinkForecast(
  priorityWorkspace: string | undefined,
  destination: StartDestination,
  pick: { visibility?: string; team?: boolean },
): null | { kind: "folder" | "private" | "locked"; team?: string } {
  if (!priorityWorkspace || destination === undefined) return null;
  const level = pick.visibility ?? destination?.visibility;
  const shared = !!destination && (pick.team || level === "summary" || level === "full");
  const lands = shared ? `team:${destination!.team_id}` : "user:";
  if (priorityWorkspace.startsWith("team:")) {
    if (lands === priorityWorkspace) return null;
    if (!destination) return { kind: "locked" };
    if (priorityWorkspace !== `team:${destination.team_id}`) return { kind: "folder", team: destination.team_name };
    return { kind: "private", team: destination.team_name };
  }
  return shared ? { kind: "folder", team: destination!.team_name } : null;
}
