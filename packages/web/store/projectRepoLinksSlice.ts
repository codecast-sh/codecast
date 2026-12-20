// The viewer's project-to-repo links (docs/architecture/session-projects.md SP7).
// The `projectRepoLinks` collection is registered in clientSyncRegistry (beside
// the repo icons); this slice holds the actions. A link paints the viewer's own
// row in the same tick (a stub keyed by `client_key` until the server row carrying
// that key supersedes it) and rides `dispatch` to the side effect of the same name
// (convex/dispatchRepoLinks.ts). Unlinking moves no session. The move of earlier
// sessions, its undo and the count behind its review are server runs of scheduled
// pages: they paint nothing here. Their state (running, how many so far, the count)
// is the link row's, which the sync brings back, and the sessions themselves arrive
// through the sync log like any other change.
import {
  checkedRepoLinkTarget,
  repoLinkClientKey,
  repoLinkHoldsMove,
  repoLinkTargetKey,
  targetOfLink,
  type ProjectRepoLinkRow,
  type RepoLinkTarget,
} from "@codecast/shared/contracts/projectRepoLink";
import { action } from "./mutativeMiddleware";

export type { ProjectRepoLinkRow };

/** What the dispatch side effects take: a target as the server names it. */
export type RepoLinkWireTarget = { repo_key?: string; device_id?: string; folder_path?: string };

export const wireTargetOf = (t: RepoLinkTarget): RepoLinkWireTarget =>
  t.kind === "repo" ? { repo_key: t.repo_key } : { device_id: t.device_id, folder_path: t.path };

export type ProjectRepoLinksSliceActions = {
  /** "This project is this repo". A target another project of the viewer's held moves here. */
  setProjectRepoLink: (projectId: string, target: RepoLinkWireTarget) => void;
  /** Take a link away. The sessions it placed stay where they are. */
  removeProjectRepoLink: (projectId: string, target: RepoLinkWireTarget) => void;
  /** The explicit one-time move of the repo's earlier sessions into the project. */
  moveSessionsToProjectRepoLink: (projectId: string, target: RepoLinkWireTarget) => void;
  /** Undo that move: the sessions it placed leave the project. */
  undoProjectRepoLinkMove: (projectId: string, target: RepoLinkWireTarget) => void;
  /** Count what the move would take, for its review: the link row's `preview` fills in under this nonce. */
  previewProjectRepoLinkMove: (projectId: string, target: RepoLinkWireTarget, nonce: string) => void;
};

type LinksDraft = {
  projectRepoLinks: Record<string, ProjectRepoLinkRow>;
  currentUser?: { _id: string } | null;
};

/** The viewer's row for a target, whichever project holds it (the collection holds only their own). */
function ownRow(draft: LinksDraft, t: RepoLinkTarget): ProjectRepoLinkRow | undefined {
  const key = repoLinkTargetKey(t);
  return Object.values(draft.projectRepoLinks).find((r) => {
    const rt = targetOfLink(r);
    return !!rt && repoLinkTargetKey(rt) === key;
  });
}

export function createProjectRepoLinksSlice(): ProjectRepoLinksSliceActions {
  return {
    setProjectRepoLink: action(function (this: LinksDraft, projectId: string, wire: RepoLinkWireTarget) {
      const me = this.currentUser?._id ? String(this.currentUser._id) : null;
      const t = checkedRepoLinkTarget(wire);
      if (!me || !t) return;
      const held = ownRow(this, t);
      if (held) {
        if (String(held.project_id) === projectId) return;
        // A link holding a move that can be undone stays with its project (the server refuses too).
        if (repoLinkHoldsMove(held, Date.now())) return;
        // The target changes hands: one link per person and target.
        held.project_id = projectId;
        held.client_key = repoLinkClientKey(projectId, t);
        delete held.move_mark;
        delete held.moved_count;
        held.updated_at = Date.now();
        return;
      }
      const key = repoLinkClientKey(projectId, t);
      this.projectRepoLinks[key] = { _id: key, client_key: key, user_id: me, project_id: projectId, ...wire, updated_at: Date.now() };
    }),
    removeProjectRepoLink: action(function (this: LinksDraft, projectId: string, wire: RepoLinkWireTarget) {
      const t = checkedRepoLinkTarget(wire);
      const held = t ? ownRow(this, t) : undefined;
      if (held && String(held.project_id) === projectId && !repoLinkHoldsMove(held, Date.now())) delete this.projectRepoLinks[held._id];
    }),
    // The move and its undo are server runs: nothing is painted here, since the sessions arrive through the sync log and the
    // link row's own run state, marker and count arrive with the run (an optimistic marker would never match the server's).
    moveSessionsToProjectRepoLink: action(function (this: LinksDraft, _projectId: string, _target: RepoLinkWireTarget) {}),
    undoProjectRepoLinkMove: action(function (this: LinksDraft, _projectId: string, _target: RepoLinkWireTarget) {}),
    previewProjectRepoLinkMove: action(function (this: LinksDraft, _projectId: string, _target: RepoLinkWireTarget, _nonce: string) {}),
  };
}
