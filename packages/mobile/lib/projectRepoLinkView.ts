// What the phone's project screen says about a project's repo link
// (docs/architecture/session-projects.md SP7). No React Native in here, so bun
// tests it directly. The decisions (what names a link, what the sheet offers,
// what the move's confirm says) are the web's too: both read the shared contract.
import { repoLinkCanUndo, repoLinkCountText, repoLinkHoldsMove, repoLinkRunLive, repoLinkTargetKey, takesLinkedSessions, targetOfLink, type ProjectRepoLinkRow, type RepoLinkCandidate, type RepoLinkTarget } from '@codecast/shared/contracts/projectRepoLink';

/** What names a link: the repo key, or a remote-less folder's path with its machine. */
export function targetLabel(t: RepoLinkTarget, machineName: (deviceId: string) => string): { name: string; where: string | null } {
  return t.kind === 'repo' ? { name: t.repo_key, where: null } : { name: t.path, where: machineName(t.device_id) };
}

/** A link row: the repo key, and the move's state beside it. While a run goes it says how far, and offers neither move nor undo.
 *  A run whose last page is older than RUN_STALE_MS is dead (shared contract): it says nothing and offers Undo or the move again. */
export function linkRowSpec(link: ProjectRepoLinkRow, machineName: (deviceId: string) => string, now: number): { key: string; name: string; meta: string | null; moved: number; canUndo: boolean; running: string | null; holdsMove: boolean } | null {
  const target = targetOfLink(link);
  if (!target) return null;
  const { name, where } = targetLabel(target, machineName);
  const moved = link.moved_count ?? 0;
  const live = repoLinkRunLive(link, now);
  const running = live ? (link.move_run === 'moving' ? `Moving: ${moved} so far` : `Taking back: ${moved} left`) : null;
  return { key: repoLinkTargetKey(target), name, meta: where, moved, canUndo: repoLinkCanUndo(link) && !live, running, holdsMove: repoLinkHoldsMove(link, now) };
}

/** What a link's sheet offers before Unlink: nothing while a run goes, the undo of a move that put sessions in, or the move.
 *  A done project takes no sessions (the server refuses the move), so it is offered no move. */
export function firstRowAction(spec: { canUndo: boolean; running: string | null }, project: { status?: string }): 'undo' | 'move' | null {
  if (spec.running) return null;
  if (spec.canUndo) return 'undo';
  return takesLinkedSessions(project) ? 'move' : null;
}

/** The repos the sheet offers, with the project that already holds one (choosing it takes it over). */
export function candidateItems(
  candidates: readonly RepoLinkCandidate[],
  links: readonly ProjectRepoLinkRow[],
  projectId: string,
  titleOf: (projectId: string) => string | undefined,
  machineName: (deviceId: string) => string,
  now: number,
): Array<{ target: RepoLinkTarget; label: string; detail: string | null }> {
  const heldBy = new Map<string, string>();
  const heldMove = new Set<string>();
  for (const l of links) {
    const t = targetOfLink(l);
    if (!t) continue;
    heldBy.set(repoLinkTargetKey(t), String(l.project_id));
    if (repoLinkHoldsMove(l, now)) heldMove.add(repoLinkTargetKey(t));
  }
  const out: Array<{ target: RepoLinkTarget; label: string; detail: string | null }> = [];
  for (const c of candidates) {
    const holder = heldBy.get(c.key);
    if (holder === projectId) continue;
    const { name, where } = targetLabel(c.target, machineName);
    const takes = holder ? (heldMove.has(c.key) ? 'undo its move first' : `in ${titleOf(holder) ?? 'another project'}`) : null;
    out.push({ target: c.target, label: name, detail: [where, takes].filter(Boolean).join(' · ') || null });
  }
  return out;
}

/** The confirm before the one-time move: the server's count ("37", "1000+" when it stopped at its cap), where from, and the way back. */
export function moveConfirm(preview: { count: number; capped: boolean }, repoName: string, projectTitle: string): { title: string; message: string; confirm: string; blocked: boolean } {
  const count = preview.count;
  const shown = repoLinkCountText(preview);
  if (count === 0) return { title: 'No sessions to move', message: `None of your sessions in ${repoName} are free of a project, task or parent.`, confirm: 'OK', blocked: true };
  return {
    title: `Move ${shown} ${count === 1 && !preview.capped ? 'session' : 'sessions'}?`,
    message: `Yours in ${repoName} with no project, task or parent go into ${projectTitle}. A pick, a task or plan and a worker stay. Undo move takes them back out.`,
    confirm: 'Move',
    blocked: false,
  };
}
