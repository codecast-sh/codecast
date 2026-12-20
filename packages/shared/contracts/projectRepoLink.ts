// A project's opt-in link to a repo (docs/architecture/session-projects.md SP7),
// per person: "this project is this repo". The link only places a new session
// that has no project from a pick, a move, a task or plan, or a parent, and it
// ranks below all of them (sessionProject.ts, rule 4).
//
// PURE isomorphic string work: the server, the daemon-fed rows and both clients
// match a session to a link with the one function here. A repo is matched by the
// normalized git remote (gitRemote.ts, never a second normalizer), so every
// machine that checks the repo out lands in the project. A folder with no remote
// can only be named per machine, by its path.
import { normalizeGitRemote, isGitRemoteKey } from "./gitRemote";

/** What a session needs to be matched: where its checkout is and which machine runs it. */
export interface RepoLinkSession {
  git_remote_url?: string | null;
  git_root?: string | null;
  project_path?: string | null;
  owner_device_id?: string | null;
}

/** The thing a link names: a repo by its remote, or a remote-less folder on one machine. */
export type RepoLinkTarget =
  | { kind: "repo"; repo_key: string }
  | { kind: "folder"; device_id: string; path: string };

/** The marker `conversations.project_via_link` carries when the link placed a session at its birth. */
export const LINK_MARK_NEW = "new";
const MOVE_MARK_PREFIX = "move:";

/** The marker one run of the one-time move stamps, so that run alone can be undone. */
export const moveMarkOf = (at: number): string => `${MOVE_MARK_PREFIX}${Math.floor(at)}`;
export const isMoveMark = (mark: unknown): mark is string => typeof mark === "string" && /^move:\d{1,16}$/.test(mark);
export const isLinkMark = (mark: unknown): boolean => mark === LINK_MARK_NEW || isMoveMark(mark);

/** The most links one person may hold. */
export const REPO_LINKS_PER_USER_MAX = 200;
const FOLDER_PATH_MAX = 1024;
const DEVICE_ID_MAX = 200;

/** A folder path as a link stores it: no trailing slash (the root stays "/"), no control characters, bounded. */
export function normalizeFolderPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || trimmed.length > FOLDER_PATH_MAX || /[\u0000-\u001f]/.test(trimmed)) return null;
  const path = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, "") : trimmed;
  return path.length > 0 ? path : "/";
}

export const isDeviceId = (raw: unknown): raw is string => typeof raw === "string" && raw.length > 0 && raw.length <= DEVICE_ID_MAX && !/\s/.test(raw);

/** What a session belongs to for a link: its repo when its remote names one, else its folder on its machine, else nothing.
 *  Only the key ever leaves a checkout, never the remote itself (a remote can carry credentials). */
export function repoLinkTargetOf(s: RepoLinkSession): RepoLinkTarget | null {
  const key = normalizeGitRemote(s.git_remote_url);
  if (key) return { kind: "repo", repo_key: key };
  const path = normalizeFolderPath(s.git_root || s.project_path);
  const device = s.owner_device_id;
  return path && isDeviceId(device) ? { kind: "folder", device_id: device, path } : null;
}

/** One string per target, for equality: what two sessions must share to land in one project. */
export function repoLinkTargetKey(t: RepoLinkTarget): string {
  return t.kind === "repo" ? `repo:${t.repo_key}` : `folder:${t.device_id}\n${t.path}`;
}

/** A target a client sent, checked: a repo key `normalizeGitRemote` made, or a device and a folder path. Null for anything else. */
export function checkedRepoLinkTarget(raw: { repo_key?: unknown; device_id?: unknown; folder_path?: unknown }): RepoLinkTarget | null {
  if (raw.repo_key !== undefined) return isGitRemoteKey(raw.repo_key) && raw.device_id === undefined && raw.folder_path === undefined ? { kind: "repo", repo_key: raw.repo_key } : null;
  const path = normalizeFolderPath(raw.folder_path);
  return path && isDeviceId(raw.device_id) ? { kind: "folder", device_id: raw.device_id, path } : null;
}

/** What the server sends a client for one of the viewer's own links. */
export interface ProjectRepoLinkRow {
  _id: string;
  /** `${project_id}|${target key}`: a client paints its own link under this key until the server row supersedes it (altKey). */
  client_key: string;
  user_id: string;
  project_id: string;
  repo_key?: string;
  device_id?: string;
  folder_path?: string;
  /** The one-time move's marker while it can still be undone. */
  move_mark?: string;
  moved_count?: number;
  /** A run over the person's sessions in the target while it goes: pages moving them in, or taking them back out (`moved_count` follows). */
  move_run?: "moving" | "undoing";
  /** When the run's last page ran: a run older than RUN_STALE_MS is dead (repoLinkRunLive). */
  run_at?: number;
  /** The count behind the move's review, filled in page by page: `nonce` is the client's own, `capped` says it stopped at its cap. */
  preview?: RepoLinkPreview;
  updated_at: number;
}

export interface RepoLinkPreview {
  nonce: string;
  count: number;
  done: boolean;
  capped: boolean;
}

/** A count as a person reads it: "37", or "1000+" when the count stopped at its cap. */
export const repoLinkCountText = (p: Pick<RepoLinkPreview, "count" | "capped">): string => `${p.count}${p.capped ? "+" : ""}`;

/** A run whose last page is older than this is dead (a page failed), and may be started again. */
export const RUN_STALE_MS = 10 * 60 * 1000;

/** Whether a link's run is still going at `now`: one whose last page ran within RUN_STALE_MS. The server, the web and the phone
 *  all judge a run by this, so a dead run is never shown as progress and never blocks a restart. */
export const repoLinkRunLive = (l: Pick<ProjectRepoLinkRow, "move_run" | "run_at">, now: number): boolean => !!l.move_run && (l.run_at ?? 0) > now - RUN_STALE_MS;

/** Whether a project takes sessions a link sends it: a finished (done) project takes none, whether the link places a new session
 *  or the one-time move takes an old one. The server refuses the move by it, and the clients offer no move by it. */
export const takesLinkedSessions = (project: { status?: string }): boolean => project.status !== "done";

/** Whether a link holds sessions a move put in the project, which Undo takes back out. A marker with nothing under it (a move that
 *  died before its first page, or found nothing) holds none: no Undo is offered for it. */
export const repoLinkCanUndo = (l: Pick<ProjectRepoLinkRow, "move_mark" | "moved_count">): boolean => !!l.move_mark && (l.moved_count ?? 0) > 0;

/** Whether a link still holds a move that can be undone, or is in a live run: it can be neither unlinked nor handed to another
 *  project. A dead run holds nothing by itself. */
export const repoLinkHoldsMove = (l: Pick<ProjectRepoLinkRow, "move_mark" | "moved_count" | "move_run" | "run_at">, now: number): boolean => repoLinkCanUndo(l) || repoLinkRunLive(l, now);

/** The row key a link is painted under before the server row arrives. */
export const repoLinkClientKey = (projectId: string, t: RepoLinkTarget): string => `${projectId}|${repoLinkTargetKey(t)}`;

/** The target a stored link names. */
export function targetOfLink(row: Pick<ProjectRepoLinkRow, "repo_key" | "device_id" | "folder_path">): RepoLinkTarget | null {
  return checkedRepoLinkTarget(row);
}

/** The project a new session belongs in by the links it is matched against, or null. A repo has one link per person, so the first match is the only one. */
export function projectForSession(s: RepoLinkSession, links: readonly Pick<ProjectRepoLinkRow, "project_id" | "repo_key" | "device_id" | "folder_path">[]): string | null {
  const own = repoLinkTargetOf(s);
  if (!own) return null;
  const key = repoLinkTargetKey(own);
  for (const link of links) {
    const t = targetOfLink(link);
    if (t && repoLinkTargetKey(t) === key) return link.project_id;
  }
  return null;
}

/** One place a person could link a project to: a repo, or a remote-less folder on one machine, with how much work is there. */
export interface RepoLinkCandidate {
  target: RepoLinkTarget;
  key: string;
  sessions: number;
  updated_at: number;
}

/** The repos and remote-less folders the person's own sessions sit in, most recently used first: what the link control offers.
 *  A session whose owner is another person is left out, since a link only places its owner's sessions. */
export function repoLinkCandidates(
  sessions: Iterable<RepoLinkSession & { updated_at?: number; user_id?: string | null }>,
  viewerId: string | null | undefined,
  max = 50,
): RepoLinkCandidate[] {
  const byKey = new Map<string, RepoLinkCandidate>();
  for (const s of sessions) {
    if (s.user_id && viewerId && s.user_id !== viewerId) continue;
    const target = repoLinkTargetOf(s);
    if (!target) continue;
    const key = repoLinkTargetKey(target);
    const seen = byKey.get(key);
    const at = s.updated_at ?? 0;
    if (seen) {
      seen.sessions++;
      seen.updated_at = Math.max(seen.updated_at, at);
    } else byKey.set(key, { target, key, sessions: 1, updated_at: at });
  }
  return [...byKey.values()].sort((a, b) => b.updated_at - a.updated_at || b.sessions - a.sessions).slice(0, max);
}
