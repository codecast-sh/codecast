// Whether a person may push to a repository through a team's GitHub App installation. GitHub decides, before a cloud
// host gets a push login (cloud.hostGitCredential): with the person's own token when it has repo access, and for the
// machines listed below with the app's own token, when the person's sign-in covers only their profile.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../functions";
import { deviceTokenCaller } from "../apiTokens";
import { githubTokenFor } from "@codecast/shared/contracts/githubScopes";
import { generateAppJWT, mintRepositoryName } from "./githubAppToken";
import { GITHUB_API_BASE } from "./githubInstallCallback";
import { sha256Hex } from "./hash";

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
    const r = await fetchImpl(`https://api.github.com/repos/${repository}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (r.status === 401) return "expired";
    if (!r.ok) return r.status === 403 || r.status === 404 ? false : null;
    const body: any = await r.json();
    return body?.permissions?.push === true;
  } catch {
    return null;
  }
}

/** One machine of one person, for one repository. `hash` is the SHA-256 of "<device id>:<user id>", both in full. */
export type AppPushEntry = { repository: string; hash: string };

/**
 * The machines for which the server may ask GitHub with the app's own token. The entry is what permits it, and a new
 * one needs a reviewed change. Any login of the person can turn the machine's switch on or off, so the off that holds
 * is removing the entry.
 */
export const APP_PUSH_MACHINES: readonly AppPushEntry[] = [
  { repository: "codecast-sh/codecast", hash: "5acccdb659f1808bfb02fe6b31aad571cde39a178b38bb9f0176797556c43adc" },
];

/** The listed entry that names this machine AND this person: any account can register any device id. */
async function entriesFor(deviceId: string, userId: Id<"users">, entries: readonly AppPushEntry[]) {
  const hash = await sha256Hex(`${deviceId}:${userId}`);
  return entries.filter((e) => e.hash === hash);
}

/** What the app path needs to know about the person. Server only: `token` is their basic sign-in. */
export type AppPushAsk = { on: boolean; github_id: string | null; token: string | null };

/**
 * `{ app_push }` when a listed machine asks for its repository through a team's installation and the person's token
 * lacks repo access. Empty for everyone else, whose answer stays as it is: also for a request without the person's
 * token (a browser session) and for a token bound to another machine, since `deviceId` is only what the request says.
 * The switch is the device row's `app_push`, read on every request; a row without it is off.
 */
export async function appPushAsk(
  ctx: { db: any },
  user: any,
  { device_id: deviceId, api_token }: { device_id: string; api_token?: string },
  resolved: { personal: boolean; repository: string },
  entries: readonly AppPushEntry[] = APP_PUSH_MACHINES,
): Promise<{ app_push?: AppPushAsk }> {
  if (!user || resolved.personal || githubTokenFor(user, "repo")) return {};
  if (!(await entriesFor(deviceId, user._id, entries)).some((e) => e.repository === resolved.repository)) return {};
  const caller = await deviceTokenCaller(ctx, api_token);
  if (caller?.userId !== user._id || (caller?.boundDeviceId && caller.boundDeviceId !== deviceId)) return {};
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", user._id).eq("device_id", deviceId))
    .first();
  return { app_push: { on: device?.app_push === true, github_id: user.github_id ?? null, token: githubTokenFor(user, "read:user") } };
}

// The machine's git helper gives up after 15 seconds, and the push login is still to be minted after these requests.
const ASK_MS = 9_000;

/** One GitHub request. Null when no answer came (network, timeout, not JSON); a redirect is not followed. */
async function askGithub(signal: AbortSignal, path: string, token: string, body?: object): Promise<{ status: number; json: any } | null> {
  try {
    const r = await fetch(`${GITHUB_API_BASE}${path}`, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: {
        Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "manual",
      signal,
    });
    return { status: r.status, json: r.status === (body ? 201 : 200) ? await r.json() : null };
  } catch {
    return null;
  }
}

/** The two answers name the same GitHub account: the numeric id, which survives a renamed login. */
const isAccount = (id: unknown, githubId: string) => typeof id === "number" && String(id) === githubId;

const SIGN_IN = "Sign in with GitHub once in codecast (the basic sign-in is enough, no repo access needed), then retry";

/**
 * Why this person gets no push login through the app path, or null when GitHub says they may push. Their own sign-in
 * says who they are, and a token of the app that can only read the repository's metadata says what they may do there.
 * That token is minted for this one question: it is not cached, returned or logged. Anything but a clear yes is a no.
 */
export async function appPushRefusal(
  ctx: { runMutation: (ref: any, args: any) => Promise<any> },
  ask: AppPushAsk,
  at: { installation_id: number; account_login: string; repository: string; viewer_user_id: Id<"users"> },
): Promise<string | null> {
  const { repository } = at;
  if (!ask.on) {
    return `push to ${repository} through the codecast GitHub App is switched off for this machine. Ask the machine's person to switch it on`;
  }
  const { github_id, token } = ask;
  if (!github_id || !token) return `codecast holds no GitHub sign-in of yours, so GitHub cannot confirm that you may push to ${repository}. ${SIGN_IN}`;
  const unclear = `GitHub could not confirm that you may push to ${repository}. Retry in a moment`;

  const signal = AbortSignal.timeout(ASK_MS);
  const me = await askGithub(signal, "/user", token);
  if (me?.status === 401) {
    await ctx.runMutation(internal.githubApi.forgetRevokedGithubToken, { user_id: at.viewer_user_id, token });
    return `GitHub no longer accepts the sign-in codecast holds for you, so it cannot confirm you may push to ${repository}. ${SIGN_IN}`;
  }
  const login = me?.json?.login;
  if (!me?.json || typeof login !== "string" || !login) return unclear;
  if (!isAccount(me.json.id, github_id)) return `the GitHub sign-in codecast holds is not the account linked to you, so it cannot confirm you may push to ${repository}. ${SIGN_IN}`;

  const jwt = await generateAppJWT().catch(() => null);
  if (!jwt) return unclear;
  const minted = await askGithub(signal, `/app/installations/${at.installation_id}/access_tokens`, jwt, {
    repositories: [mintRepositoryName(repository)],
    permissions: { metadata: "read" },
  });
  const appToken = minted?.json?.token;
  if (typeof appToken !== "string" || !appToken) return unclear;

  const access = await askGithub(signal, `/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`, appToken);
  if (!access?.json || !isAccount(access.json.user?.id, github_id) || typeof access.json.permission !== "string") return unclear;
  if (access.json.permission === "admin" || access.json.permission === "write") return null;
  return `your GitHub account (${login}) cannot push to ${repository}, so the ${at.account_login} installation will not push for you`;
}

/** Turn the app path on or off for a machine: a listed one, by any login of its own person. */
export async function setAppPushOn(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string,
  enabled: boolean,
  entries: readonly AppPushEntry[] = APP_PUSH_MACHINES,
): Promise<null> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
  if (!device) throw new Error("Unknown device");
  if (!(await entriesFor(deviceId, userId, entries)).length) {
    throw new Error("app_push is not available for this machine: it is on no list of machines that may push through the codecast GitHub App");
  }
  await ctx.db.patch(device._id, { app_push: enabled });
  return null;
}

/** devices.applyDeviceSnippet hands the `app_push` setting here, for the caller it already checked. */
export const setAppPush = internalMutation({
  args: { user_id: v.id("users"), device_id: v.string(), enabled: v.boolean() },
  handler: (ctx, args) => setAppPushOn(ctx, args.user_id, args.device_id, args.enabled),
});
