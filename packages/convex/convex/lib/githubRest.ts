// GitHub's REST and GraphQL API as the approval status reads and posts it (changeApprovals.ts, lib/automaticReviewHold.ts),
// with an installation token, and what GitHub says a person may do: own an organization, or push to a repository, asked
// before a push token is minted for them from an installation (cloud.hostGitCredential). Imports only lib/sealed: cloud.ts and
// teams.ts load it on every call (entryClosure.test.ts).

import { openToken } from "./sealed";

export const GITHUB = "https://api.github.com";

/** The headers of one request. `token` is as it is stored: a sealed one is opened here, where it is used. */
export async function githubHeaders(token: string, accept = "application/vnd.github+json") {
  return { Authorization: `Bearer ${await openToken(token, "github")}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" };
}

/** One request: a 404 reads as `{ status: 404 }`, any other failure throws, `timeout_ms` without an answer included; a raw or diff `accept` answers text, else JSON. */
export async function rest(url: string, token: string, init: { method?: string; body?: unknown; accept?: string; timeout_ms?: number } = {}): Promise<{ status: number; json?: any; text?: string }> {
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: { ...(await githubHeaders(token, init.accept)), ...(init.body ? { "Content-Type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    ...(init.timeout_ms ? { signal: AbortSignal.timeout(init.timeout_ms) } : {}),
  });
  if (response.status === 404) return { status: 404 };
  if (!response.ok) throw new Error(`GitHub ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return init.accept?.includes("raw") || init.accept?.includes("diff") ? { status: response.status, text: await response.text() } : { status: response.status, json: await response.json() };
}

export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * Whether a GitHub failure says the token itself is dead: 401 "Bad credentials". A person's stored OAuth token (an
 * OAuth App token, which never expires) answers this only once they revoked it or the app's grant, so every later call
 * with it fails the same way until it is forgotten.
 */
export function isRevokedGithubToken(error: unknown): boolean {
  const text = String((error as { message?: unknown } | null)?.message ?? error);
  return /\b401\b/.test(text) && /bad credentials/i.test(text);
}

/** A GitHub user or organization login, before it goes into a request path. */
export const isGithubLogin = (value: string): boolean => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value);

/**
 * Whether the person behind `token` is an active owner of the organization, by
 * GitHub's own answer about them. "expired" when GitHub refuses the token itself
 * (401), "unknown" when it would not say: an App without permission to read
 * members, an organization that blocks it, or GitHub out of reach.
 */
export async function githubOrgOwnership(token: string, org: string): Promise<"yes" | "no" | "expired" | "unknown"> {
  const response = await fetch(`${GITHUB}/user/memberships/orgs/${encodeURIComponent(org)}`, {
    headers: await githubHeaders(token),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (response?.status === 404) return "no";
  if (response?.status === 401) return "expired";
  const membership: any = response?.ok ? await response.json().catch(() => null) : null;
  if (!membership) return "unknown";
  return membership.state === "active" && membership.role === "admin" ? "yes" : "no";
}

/**
 * Does GitHub say the owner of `token` may push to `repository`? One repository
 * read with the person's own OAuth token answers it: `permissions.push` is
 * what GitHub grants THEM, whatever the installation covers. "expired" when
 * GitHub refuses the token itself (401: revoked, or replaced by a newer sign-in),
 * null when the question could not be asked (no token, GitHub unreachable).
 * The caller treats both as a refusal.
 */
export async function viewerCanPush(
  repository: string,
  token: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | "expired" | null> {
  if (!token) return null;
  try {
    const r = await fetchImpl(`${GITHUB}/repos/${repository}`, {
      headers: await githubHeaders(token),
    });
    if (r.status === 401) return "expired";
    if (!r.ok) return r.status === 403 || r.status === 404 ? false : null;
    const body: any = await r.json();
    return body?.permissions?.push === true;
  } catch {
    return null;
  }
}

/**
 * The same question asked with the installation's token, for a person whose own
 * token cannot ask it (a profile-only sign-in). GitHub names the account its
 * answer is about, which must be the one linked to the person: a login can
 * change hands. Null when GitHub did not say.
 */
export async function installationSaysCanPush(
  token: string,
  repository: string,
  viewer: { login: string; id: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | null> {
  try {
    const r = await fetchImpl(`${GITHUB}/repos/${repository}/collaborators/${encodeURIComponent(viewer.login)}/permission`, {
      headers: await githubHeaders(token),
    });
    if (r.status === 404) return false;
    if (!r.ok) return null;
    const body: any = await r.json();
    if (body?.user?.id == null) return null;
    return String(body.user.id) === viewer.id && (body.permission === "admin" || body.permission === "write");
  } catch {
    return null;
  }
}
