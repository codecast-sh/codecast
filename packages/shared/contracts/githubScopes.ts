// What a person's stored GitHub token is allowed to do, and the one question
// every feature asks about it. Sign-in and Settings > Accounts linking ask
// GitHub for the basic profile only (read:user user:email). The features that
// act as the person on GitHub (reviews, `cast pr`, PR comments, org sync,
// clones as the viewer) need `repo` and, for org membership, `read:org`, which
// a separate connect step asks for (convex/lib/githubConnect.ts). So a feature
// checks for its scope, not just for a token: a basic-only token answers the
// same way as no token at all.
//
// PURE isomorphic data and functions: the Convex backend, the web app and the
// tests read the same rule.

/** What sign-in and linking ask for. */
export const GITHUB_SIGN_IN_SCOPES = ["read:user", "user:email"] as const;

/** What the connect step asks for: the sign-in scopes plus the two the features need. */
export const GITHUB_CONNECT_SCOPES = ["read:user", "user:email", "repo", "read:org"] as const;

/**
 * A token stored before scopes were recorded has no `github_scopes`. Sign-in
 * asked for `read:user user:email repo read:org` for nearly all of that time,
 * so that is what it is treated as holding, and nobody has to sign in again.
 * A few legacy tokens may lack `repo`: those stored between 2025-12-24 and
 * 2026-01-05 were granted `read:user user:email read:org`. Such a person gets
 * GitHub's own 404 or 403 from a call that needs `repo`, which is no worse than
 * before this rule existed.
 */
export const GITHUB_LEGACY_SCOPES: readonly string[] = GITHUB_CONNECT_SCOPES;

/** The scope a feature needs: `repo` for acting on repositories, `read:org` for org membership. */
export type GithubNeed = "repo" | "read:org";

// Broader scopes that cover a narrower one, per GitHub's scope documentation.
const COVERED_BY: Record<string, readonly string[]> = {
  "read:user": ["user"],
  "read:org": ["write:org", "admin:org"],
};

/** GitHub reports scopes comma separated (`read:user,user:email`); a request lists them space separated. Takes either. */
export function parseGithubScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
  if (typeof raw !== "string") return [];
  return [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
}

/** Whether a grant of `granted` scopes lets calls that need `required`. */
export function githubScopeGranted(granted: readonly string[], required: string): boolean {
  return granted.includes(required) || (COVERED_BY[required] ?? []).some((s) => granted.includes(s));
}

/** The fields of a user row the question reads. */
export type GithubTokenHolder = {
  github_access_token?: string | null;
  github_scopes?: readonly string[] | null;
} | null | undefined;

/** The scopes the person's stored token holds: none without a token, the recorded ones, else the legacy wide grant. */
export function githubGrantedScopes(user: GithubTokenHolder): string[] {
  if (!user?.github_access_token) return [];
  return user.github_scopes ? [...user.github_scopes] : [...GITHUB_LEGACY_SCOPES];
}

/**
 * The token a feature may use as this person, or null: the one rule behind
 * every read of `users.github_access_token`. Null for no token and for a token
 * that lacks the scope, so callers keep their one "no token" answer.
 * `read:user` asks only who the person is, which the basic sign-in covers.
 */
export function githubTokenFor(user: GithubTokenHolder, need: GithubNeed | "read:user"): string | null {
  if (!user?.github_access_token) return null;
  return githubScopeGranted(githubGrantedScopes(user), need) ? user.github_access_token : null;
}

/**
 * What a screen offers a person who wants a feature that needs `need`: nothing
 * when their token has it, the connect step when GitHub is linked without it,
 * and linking first when it is not linked. `user` is the signed-in row as the
 * app reads it, whose `github_scopes` already holds the effective scopes
 * (users.getCurrentUser), so a token from before scopes were recorded reads as
 * the wide grant it is. A row with no `github_scopes` field at all is one the
 * app cached before that field existed: it reads as the same legacy wide grant
 * the server gives it, until the live query replaces it, so it never shows a
 * legacy user "profile only" for a moment. The server always sends the field
 * (an empty list for no token), so a basic-only person says so explicitly.
 */
export function githubConnectOffer(
  user: { github_id?: string | null; github_scopes?: readonly string[] | null } | null | undefined,
  need: GithubNeed,
): "link" | "connect" | null {
  if (!user?.github_id) return "link";
  return githubScopeGranted(user.github_scopes ?? GITHUB_LEGACY_SCOPES, need) ? null : "connect";
}

/** The fields of a user row (as stored) the refusal wording reads. */
export type GithubAccessHolder = (GithubTokenHolder & { github_id?: string | null }) | null | undefined;

/**
 * Why a feature that needs `need` has no token for this person, from the row as
 * stored: `link` when GitHub is not linked at all, `connect` when it is linked
 * but the token lacks the scope (a profile-only sign-in, or a token with no
 * token left), null when the person has what the feature needs.
 */
export function githubAccessGap(user: GithubAccessHolder, need: GithubNeed): "link" | "connect" | null {
  if (!user?.github_id && !user?.github_access_token) return "link";
  return githubTokenFor(user, need) ? null : "connect";
}

/** Where the person acts on a gap: the page that links GitHub and offers the connect step. */
export const GITHUB_ACCESS_PAGE = "Settings > Accounts";

/**
 * The sentence that tells the person what to do about a gap, the one wording
 * every refusal uses so a profile-only person is never told to connect GitHub
 * (it is connected) and nobody is pointed at a button that is not there.
 */
export function githubAccessAdvice(gap: "link" | "connect", need: GithubNeed): string {
  if (gap === "link") return `Connect GitHub in ${GITHUB_ACCESS_PAGE}`;
  return `Allow ${need === "read:org" ? "org" : "repo"} access in ${GITHUB_ACCESS_PAGE}`;
}
