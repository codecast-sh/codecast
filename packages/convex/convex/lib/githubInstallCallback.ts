// The GitHub App install callback (GET /api/github-app/callback): prove the
// person who came back from GitHub controls the installation, spend the
// install intent, and store the installation, all through internal.githubApp
// functions. It lives apart from githubApp.ts so http.ts can mount it without
// importing githubApp, which reaches githubWebhooks and the big import cycle
// (ct-92432). A test drives this real handler (githubApp.install.test.ts).
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import {
  GITHUB_INSTALL_APP_RETURN,
  GITHUB_INSTALL_INTENT_TTL_MS,
  githubInstallTicketId,
  newGithubAppInstallNonce,
  parseGithubAppInstallState,
  type AppConnectionScope,
} from "@codecast/shared/contracts";
import { isTeamMember } from "../privacy";
import { GITHUB, githubHeaders, githubOrgOwnership } from "./githubRest";
import { sha256Hex } from "./hash";

/** The scope an installation row binds to, as the resolvers compare it. */
export function installationScopeKey(row: { team_id?: Id<"teams">; scope_user_id?: Id<"users"> }): string {
  return row.team_id ? `team:${row.team_id}` : row.scope_user_id ? `user:${row.scope_user_id}` : "none";
}

/** Why an intent cannot be used any more, or null while it can. */
export function intentRefusal(intent: Doc<"github_app_install_intents"> | null): string | null {
  if (!intent) return "unknown_intent";
  if (intent.consumed_at) return "intent_already_used";
  return Date.now() > intent.expires_at ? "intent_expired" : null;
}

export type InstallStarter = { ok: true; github_id: string; installation_id?: number } | { ok: false; error: string };

/**
 * Who started an install, read before GitHub is asked about them: the GitHub
 * account linked to that Codecast user, which the person finishing the install
 * must be. Leaves the intent unspent. `installation_id` notes the installation
 * the setup URL named, for when GitHub's authorize page returns without one.
 */
export async function installStarter(ctx: { db: any }, args: { nonce_hash: string; installation_id?: number }): Promise<InstallStarter> {
  const intent = await intentByNonce(ctx, args.nonce_hash);
  const refusal = intentRefusal(intent);
  if (intent && refusal === "intent_expired") await ctx.db.delete(intent._id);
  if (!intent || refusal) return { ok: false, error: refusal ?? "unknown_intent" };
  const githubId = (await ctx.db.get(intent.user_id))?.github_id;
  if (!githubId) return { ok: false, error: "not_linked" };
  if (args.installation_id !== undefined) await ctx.db.patch(intent._id, { installation_id: args.installation_id });
  return { ok: true, github_id: githubId, installation_id: args.installation_id ?? intent.installation_id };
}

type InstallIntent = Doc<"github_app_install_intents">;
type InstallReturn = InstallIntent["return_to"];
type InstallOwner = { user_id: Id<"users">; scope: AppConnectionScope; team_id?: Id<"teams"> };
type Refused = { ok: false; error: string; return_to?: InstallReturn };

const intentByNonce = async (ctx: { db: any }, nonceHash: string): Promise<InstallIntent | null> =>
  await ctx.db
    .query("github_app_install_intents")
    .withIndex("by_nonce_hash", (q: any) => q.eq("nonce_hash", nonceHash))
    .first();

/** Whether the intent's person is still in the team the intent names. */
const intentStillAuthorized = async (ctx: { db: any }, intent: InstallIntent): Promise<boolean> =>
  intent.scope !== "team" || (!!intent.team_id && (await isTeamMember(ctx as any, intent.user_id, intent.team_id)));

/** Spend an intent: single use, unexpired, and its authority still current.
 *  Consuming and checking happen in one mutation, so two callbacks racing the
 *  same nonce cannot both bind. */
export async function spendInstallIntent(ctx: { db: any }, args: { nonce_hash: string }): Promise<({ ok: true } & InstallOwner) | Refused> {
  const intent = await intentByNonce(ctx, args.nonce_hash);
  const refusal = intentRefusal(intent);
  if (intent && refusal === "intent_expired") await ctx.db.delete(intent._id);
  if (!intent || refusal) return { ok: false, error: refusal ?? "unknown_intent" };
  await ctx.db.patch(intent._id, { consumed_at: Date.now() });
  if (!(await intentStillAuthorized(ctx, intent))) return { ok: false, error: "not_a_team_member" };
  return { ok: true, user_id: intent.user_id, scope: intent.scope, team_id: intent.team_id };
}

/* ==========================================================================
 * An install with no client pair
 * ========================================================================== */
//
// With no client pair there is no user token to ask GitHub with, so the intent
// is the only proof (sd-234), and the installation_id in the callback is the
// caller's to write. The callback therefore links nothing. It gives the browser
// GitHub returned to a one-time ticket, and the install is finished by that
// browser signed in as the person who started it (finishInstall). An
// installation gets one ticket ever, for its first arrival here, so a number
// alone is worth nothing once the person who installed it is back.

const HOUR_MS = 60 * 60_000;
/** How far GitHub's clock may run behind ours when we compare creation times. */
const INSTALL_CLOCK_SKEW_MS = 60_000;
/** How long an arrival is kept. An intent claims only what was created after it, so past its own life no arrival matters. */
const ARRIVAL_KEEP_MS = HOUR_MS;
export const INSTALL_TRIES_PER_HOUR = 20;

/** Whether an intent is still good, before GitHub is asked anything. Leaves it unspent. */
export async function checkInstallIntent(ctx: { db: any }, args: { nonce_hash: string }): Promise<{ ok: true; user_id: Id<"users">; return_to?: InstallReturn } | Refused> {
  const intent = await intentByNonce(ctx, args.nonce_hash);
  const refusal = intentRefusal(intent);
  if (intent && refusal === "intent_expired") await ctx.db.delete(intent._id);
  if (!intent || refusal) return { ok: false, error: refusal ?? "unknown_intent", return_to: intent?.return_to };
  return { ok: true, user_id: intent.user_id, return_to: intent.return_to };
}

/**
 * An installation arrives at the callback. The first arrival of one this young
 * is written down whatever becomes of it, with or without an intent. An intent
 * gets the ticket when the installation is new to us and was created after the
 * intent, or is already linked to the intent's own workspace.
 */
export async function reserveInstall(
  ctx: { db: any },
  args: { installation_id: number; created_at?: number; nonce_hash?: string; ticket_hash?: string },
): Promise<{ ok: true; ticket: string } | Refused> {
  const now = Date.now();
  const byInstallation = (q: any) => q.eq("installation_id", args.installation_id);
  const arrived = await ctx.db.query("github_app_install_arrivals").withIndex("by_installation_id", byInstallation).first();
  if (!arrived && args.created_at !== undefined && args.created_at > now - ARRIVAL_KEEP_MS) {
    const old = await ctx.db.query("github_app_install_arrivals").take(5);
    for (const row of old) if (row.arrived_at < now - ARRIVAL_KEEP_MS) await ctx.db.delete(row._id);
    await ctx.db.insert("github_app_install_arrivals", { installation_id: args.installation_id, arrived_at: now });
  }

  const intent = args.nonce_hash ? await intentByNonce(ctx, args.nonce_hash) : null;
  const refusal = intentRefusal(intent);
  if (!intent || refusal || !args.ticket_hash) return { ok: false, error: refusal ?? "unknown_intent", return_to: intent?.return_to };
  const refused = (error: string): Refused => ({ ok: false, error, return_to: intent.return_to });
  if (!(await intentStillAuthorized(ctx, intent))) return refused("not_a_team_member");

  const linked = await ctx.db.query("github_app_installations").withIndex("by_installation_id", byInstallation).first();
  const own = installationScopeKey(intent.scope === "team" ? { team_id: intent.team_id } : { scope_user_id: intent.user_id });
  const fresh = !arrived && args.created_at !== undefined && args.created_at >= intent.created_at - INSTALL_CLOCK_SKEW_MS;
  if (linked ? installationScopeKey(linked) !== own : !fresh) return refused("install_not_fresh");

  await ctx.db.patch(intent._id, {
    consumed_at: now,
    installation_id: args.installation_id,
    ticket_hash: args.ticket_hash,
    ticket_expires_at: now + GITHUB_INSTALL_INTENT_TTL_MS,
  });
  return { ok: true, ticket: githubInstallTicketId(intent._id) };
}

export type InstallTicket = { ok: true; intent_id: Id<"github_app_install_intents">; installation_id: number; owner: InstallOwner } | { ok: false; error: string };

/** The install a ticket finishes, for the signed-in person holding it. */
export async function readInstallTicket(ctx: { db: any }, args: { user_id: string; intent_id: string; ticket_hash: string }): Promise<InstallTicket> {
  const id = ctx.db.normalizeId("github_app_install_intents", args.intent_id);
  const intent: InstallIntent | null = id ? await ctx.db.get(id) : null;
  if (!intent?.ticket_hash || intent.installation_id === undefined) return { ok: false, error: "no_such_installation" };
  if (intent.ticket_hash !== args.ticket_hash) return { ok: false, error: "bad_token" };
  if (String(intent.user_id) !== args.user_id) return { ok: false, error: "wrong_user" };
  if (Date.now() > (intent.ticket_expires_at ?? 0)) return { ok: false, error: "expired" };
  if (!(await intentStillAuthorized(ctx, intent))) return { ok: false, error: "not_a_team_member" };
  return { ok: true, intent_id: intent._id, installation_id: intent.installation_id, owner: { user_id: intent.user_id, scope: intent.scope, team_id: intent.team_id } };
}

/** The signed-in half of an install: the person who started it, holding the ticket their browser was given. */
export async function finishInstall(ctx: any, args: { user_id: string; intent_id: string; ticket_hash: string }): Promise<{ ok: boolean; error?: string }> {
  const ticket: InstallTicket = await ctx.runQuery(internal.githubApp.installTicket, args);
  if (!ticket.ok) return { ok: false, error: ticket.error };
  const read = () => ctx.runAction(internal.githubApp.fetchInstallationDetails, { installation_id: ticket.installation_id });
  try {
    // The page spends its ticket on one call, so one bad answer from GitHub is asked again here.
    await bindInstallation(ctx, ticket.owner, await read().catch(read), { proof: "ticket" }, ticket.intent_id);
    return { ok: true };
  } catch (error) {
    console.error("Failed to finish GitHub App installation:", error);
    return { ok: false, error: "installation_failed" };
  }
}

/** Link an installation to the workspace its intent names, and bring in what is already on the account. */
async function bindInstallation(
  ctx: any,
  owner: InstallOwner,
  details: any,
  proof: { proof: "ticket" } | { proof: "user_token"; verified_login?: string },
  intentId?: Id<"github_app_install_intents">,
): Promise<void> {
  await ctx.runMutation(internal.githubApp.storeInstallation, {
    team_id: owner.scope === "team" ? owner.team_id : undefined,
    scope_user_id: owner.scope === "personal" ? owner.user_id : undefined,
    installation_id: details.installation_id,
    account_login: details.account_login,
    account_type: details.account_type,
    account_id: details.account_id,
    repository_selection: details.repository_selection,
    repositories: details.repositories,
    installed_by_user_id: owner.user_id,
    ...(intentId ? { ticket_intent_id: intentId } : {}),
  });

  // The audit line, identifiers redacted: enough to trace a grant back to
  // the intent that authorised it, never enough to be one.
  console.log("[github-app install] bound", {
    outcome: "ok",
    scope: owner.scope,
    actor: String(owner.user_id).slice(0, 6),
    workspace: String(owner.team_id ?? owner.user_id).slice(0, 6),
    installation_id: details.installation_id,
    account_login: details.account_login,
    ...proof,
  });

  // The pull requests that already exist on the account arrive now, not
  // one webhook at a time as people happen to touch them.
  await ctx.scheduler.runAfter(0, internal.githubApp.backfillInstallationPulls, {
    installation_id: details.installation_id,
  });
}

/* ==========================================================================
 * The install callback
 * ========================================================================== */

const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_OAUTH_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";

export const GITHUB_APP_CALLBACK_PATH = "/api/github-app/callback";

/** The App's OAuth client pair, or null when this deployment has not set it: an install is then finished with a ticket (finishInstall). */
export function githubAppClient(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GITHUB_APP_CLIENT_ID;
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

type AppClient = NonNullable<ReturnType<typeof githubAppClient>>;

/** GitHub's page that asks the person who they are, coming back to the same callback with a `code`. */
function authorizeRedirect(client: AppClient, nonce: string): Response {
  const site = process.env.CUSTOM_AUTH_SITE_URL ?? process.env.CONVEX_SITE_URL ?? "https://convex.codecast.sh";
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: `${site}${GITHUB_APP_CALLBACK_PATH}`,
    state: nonce,
    allow_signup: "false",
  });
  return new Response(null, { status: 302, headers: { Location: `${GITHUB_OAUTH_AUTHORIZE_URL}?${params}` } });
}

/**
 * Does the person who came back from GitHub own the account this installation
 * is on, and are they the person who started the install? The App's own
 * credentials can read ANY installation of the App, so fetching one proves
 * nothing about the caller. The `code` exchanges for a token that speaks for
 * that GitHub user, and three answers are read with it:
 *
 *   GET /user                  the account is the one linked to the Codecast
 *                              user who started this install.
 *   GET /user/installations    the installation exists for them. GitHub lists
 *                              every installation the user can READ one
 *                              repository of, so this alone is not ownership.
 *   the installation's account their own user account, or an organization
 *                              GitHub says they own.
 */
export async function verifyInstallerControlsInstallation(
  client: AppClient,
  installationId: number,
  code: string,
  starterGithubId: string,
): Promise<{ ok: true; login?: string } | { ok: false; error: string }> {
  const tokenResponse = await fetch(GITHUB_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: client.clientId, client_secret: client.clientSecret, code }),
    signal: AbortSignal.timeout(15_000),
  });
  const token = tokenResponse.ok ? (await tokenResponse.json().catch(() => null))?.access_token : null;
  if (typeof token !== "string" || !token) return { ok: false, error: "install_not_authorized" };

  const read = async (path: string): Promise<any | null> => {
    const response = await fetch(`${GITHUB}${path}`, {
      headers: await githubHeaders(token),
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok ? await response.json().catch(() => null) : null;
  };

  const me = await read("/user");
  if (me?.id == null) return { ok: false, error: "install_verification_failed" };
  if (String(me.id) !== starterGithubId) return { ok: false, error: "github_wrong_account" };

  let account: any = null;
  for (let page = 1; page <= 5 && !account; page++) {
    const data = await read(`/user/installations?per_page=100&page=${page}`);
    if (!data) return { ok: false, error: "install_verification_failed" };
    const installations = Array.isArray(data.installations) ? data.installations : [];
    account = installations.find((i: any) => Number(i?.id) === installationId)?.account ?? null;
    if (installations.length < 100) break;
  }
  if (typeof account?.login !== "string") return { ok: false, error: "installer_does_not_control_installation" };

  if (account.type === "Organization") {
    const owner = await githubOrgOwnership(token, account.login);
    if (owner !== "yes") return { ok: false, error: owner === "no" ? "installer_does_not_control_installation" : "install_owner_unconfirmed" };
  } else if (account.id == null || String(account.id) !== String(me.id)) {
    return { ok: false, error: "installer_does_not_control_installation" };
  }
  return { ok: true, login: account.login };
}

/** Where the callback sends the browser, with whatever it has to report: the
 *  settings page, or the phone app's own screen when the app started it. */
function installRedirect(query: string, returnTo?: InstallReturn): Response {
  const page = returnTo === "app" ? GITHUB_INSTALL_APP_RETURN : `${process.env.SITE_URL || "https://codecast.sh"}/settings/integrations/github-app`;
  return new Response(null, { status: 302, headers: { Location: `${page}${query}` } });
}

/** The ticket on its way to the browser: in the fragment, which no server is sent, or in the app link's query. */
function ticketRedirect(id: string, secret: string, returnTo: InstallReturn): Response {
  const ticket = new URLSearchParams({ installation: id, confirm: secret, provider: "github" });
  return installRedirect(returnTo === "app" ? `?${ticket}` : `?github=pending#${ticket}`, returnTo);
}

/** GitHub's numeric id for an installation, or null when the text is not one. */
const installationIdFrom = (raw: string | null): number | null => (raw && /^[0-9]{1,15}$/.test(raw) ? Number(raw) : null);

/** An installation that came back with no usable intent (an install started on
 *  GitHub, or a link that expired) has arrived all the same. */
async function noteArrival(ctx: any, request: Request, installationId: number): Promise<void> {
  // Loaded here because cloud.ts loads this file statically (entryClosure.test.ts).
  const { ipRateLimited } = await import("./httpRateLimit");
  if (await ipRateLimited(ctx, request, "github-install-arrival", 30, HOUR_MS)) return;
  try {
    const details = await ctx.runAction(internal.githubApp.fetchInstallationDetails, { installation_id: installationId });
    await ctx.runMutation(internal.githubApp.reserveInstallation, { installation_id: installationId, created_at: details.created_at });
  } catch (error) {
    console.warn("[github-app install] arrival not noted", { installation_id: installationId, error: String(error) });
  }
}

/** The callback with no client pair: a ticket for the first arrival, and nothing linked yet. */
async function ticketCallback(ctx: any, request: Request, nonceHash: string, installationId: number): Promise<Response> {
  let returnTo: InstallReturn;
  const refused = (error: string) => {
    console.warn("[github-app install] refused", { reason: error, installation_id: installationId });
    return installRedirect(`?error=${error}`, returnTo);
  };
  try {
    const intent: Awaited<ReturnType<typeof checkInstallIntent>> = await ctx.runMutation(internal.githubApp.readTicketIntent, { nonce_hash: nonceHash });
    returnTo = intent.return_to;
    // Counted against the person, whichever of their links the callback carries.
    const over = intent.ok && !(await ctx.runMutation(internal.ipRateLimit.bump, {
      key: `github-install:${intent.user_id}`, max: INSTALL_TRIES_PER_HOUR, window_ms: HOUR_MS,
    })).ok;
    if (!intent.ok || over) {
      await noteArrival(ctx, request, installationId);
      return refused(intent.ok ? "too_many_installs" : intent.error);
    }

    // Before the intent is spent: a GitHub hiccup costs a reload, not a new install.
    const details = await ctx.runAction(internal.githubApp.fetchInstallationDetails, { installation_id: installationId });
    const secret = newGithubAppInstallNonce();
    const reserved: Awaited<ReturnType<typeof reserveInstall>> = await ctx.runMutation(internal.githubApp.reserveInstallation, {
      installation_id: installationId,
      created_at: details.created_at,
      nonce_hash: nonceHash,
      ticket_hash: await sha256Hex(secret),
    });
    return reserved.ok ? ticketRedirect(reserved.ticket, secret, returnTo) : refused(reserved.error);
  } catch (error) {
    console.error("Failed to process GitHub App installation:", error);
    return refused("installation_failed");
  }
}

/**
 * With the client pair, GitHub comes here twice for one install. First from the
 * App's setup URL, with the installation and no word on who the person is: the
 * installation is noted on the intent and they go on to GitHub's authorize page.
 * Then from there, with a `code`. An App set to request user authorization
 * during installation sends both at once, and that works as one step.
 */
export async function installCallbackHandler(ctx: any, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const fromUrl = installationIdFrom(url.searchParams.get("installation_id"));
  const setupAction = url.searchParams.get("setup_action");
  const nonce = parseGithubAppInstallState(url.searchParams.get("state"));
  const client = githubAppClient();
  let returnTo: InstallReturn;
  const refused = (reason: string) => {
    console.warn("[github-app install] refused", { reason, installation_id: fromUrl });
    return installRedirect(`?error=${reason}`, returnTo);
  };
  /** The intent as it stands, unspent. From here on every redirect goes where it says. */
  const readIntent = async (nonceHash: string): Promise<Awaited<ReturnType<typeof checkInstallIntent>>> => {
    const intent = await ctx.runMutation(internal.githubApp.readTicketIntent, { nonce_hash: nonceHash });
    returnTo = intent.return_to;
    return intent;
  };

  if (fromUrl === null && !(nonce && (code || url.searchParams.has("error")))) return new Response("Missing installation_id", { status: 400 });
  if (fromUrl !== null && setupAction !== "install" && setupAction !== "update") {
    if (nonce) await readIntent(await sha256Hex(nonce)).catch(() => null);
    // The settings page shows where things stand by itself; the app's screen has only what it is told.
    return installRedirect(returnTo === "app" ? `?error=${setupAction === "request" ? "install_requested" : "installation_failed"}` : "", returnTo);
  }
  if (!nonce) {
    if (!client && fromUrl !== null) await noteArrival(ctx, request, fromUrl);
    return installRedirect("?error=missing_intent");
  }

  try {
    const nonceHash = await sha256Hex(nonce);
    if (url.searchParams.has("error")) {
      await readIntent(nonceHash);
      return refused("access_denied");
    }
    if (!client) {
      if (fromUrl === null) return new Response("Missing installation_id", { status: 400 });
      return await ticketCallback(ctx, request, nonceHash, fromUrl);
    }

    const known = await readIntent(nonceHash);
    if (!known.ok) return refused(known.error);
    // Ownership before the intent is spent: a GitHub hiccup should cost the
    // caller a retry of the same link, not a new one.
    const started: InstallStarter = await ctx.runMutation(
      internal.githubApp.readInstallIntent,
      { nonce_hash: nonceHash, ...(fromUrl !== null && !code ? { installation_id: fromUrl } : {}) },
    );
    if (!started.ok) return refused(started.error);
    if (!code) return authorizeRedirect(client, nonce);

    const installationId = fromUrl ?? started.installation_id;
    if (installationId === undefined) return new Response("Missing installation_id", { status: 400 });
    const proof = await verifyInstallerControlsInstallation(client, installationId, code, started.github_id);
    if (!proof.ok) return refused(proof.error);

    const intent = await ctx.runMutation(internal.githubApp.consumeInstallIntent, { nonce_hash: nonceHash });
    if (!intent.ok) return refused(intent.error);

    const details = await ctx.runAction(internal.githubApp.fetchInstallationDetails, { installation_id: installationId });
    await bindInstallation(ctx, intent, details, { proof: "user_token", verified_login: proof.login });
    return installRedirect("?success=true", returnTo);
  } catch (error) {
    console.error("Failed to process GitHub App installation:", error);
    return refused("installation_failed");
  }
}
