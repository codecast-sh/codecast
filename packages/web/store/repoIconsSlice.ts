// The viewer's repo icon writes. The `userRepoIcons` collection is registered
// in clientSyncRegistry (persistence, pending protection, the feed); this slice
// holds the one action. A pick paints the viewer's own row in the same tick, or
// a stub keyed by the row's `client_key` when there is none yet (the server row
// carrying that key supersedes it), and rides `dispatch` to the side effect of
// the same name (convex/dispatch.ts), which calls projects.setRepoIcon.
import { isGitRemoteKey } from "@codecast/shared/contracts/gitRemote";
import { normalizeRepoIconChoice } from "@codecast/shared/contracts/repoIcon";
import { action } from "./mutativeMiddleware";

/** What projects.listRepoIcons sends. `guess_image` (a storage id) rides only while the guess is what is drawn. */
export type UserRepoIconRow = {
  _id: string;
  client_key?: string;
  user_id: string;
  repo_key: string;
  choice: string;
  /** Whether the daemon guessed an image, even when the choice hides it. */
  has_guess?: boolean;
  guess_image?: string;
  updated_at: number;
};

export type RepoIconsSliceActions = {
  /** The viewer's choice for a repo: "guess", "letter", or an icon string encoded like projects.icon. */
  setRepoIcon: (repoKey: string, choice: string) => void;
};

type RepoIconsDraft = {
  userRepoIcons: Record<string, UserRepoIconRow>;
  currentUser?: { _id: string } | null;
};

/** The row key a viewer's own repo icon is painted under before the server row arrives. */
export const repoIconClientKey = (userId: string, repoKey: string): string => `${userId}|${repoKey}`;

export function createRepoIconsSlice(): RepoIconsSliceActions {
  return {
    setRepoIcon: action(function (this: RepoIconsDraft, repoKey: string, choice: string) {
      const me = this.currentUser?._id ? String(this.currentUser._id) : null;
      if (!me || !isGitRemoteKey(repoKey)) return;
      let canonical: string;
      try {
        canonical = normalizeRepoIconChoice(choice);
      } catch {
        return;
      }
      const own = Object.values(this.userRepoIcons).find((r) => String(r.user_id) === me && r.repo_key === repoKey);
      if (own) {
        own.choice = canonical;
        return;
      }
      const key = repoIconClientKey(me, repoKey);
      this.userRepoIcons[key] = { _id: key, client_key: key, user_id: me, repo_key: repoKey, choice: canonical, updated_at: Date.now() };
    }),
  };
}
