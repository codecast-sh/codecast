// Who an installation binds to, over the REAL install callback.
//
// The callback is a public GET that GitHub sends to whoever finishes an
// install. It used to read the Codecast user and team out of the `state`, which
// was base64 JSON anyone could write: a forged state bound an installation to
// any workspace whose ids the writer knew, and — the sharper half — a caller
// could name THEIR OWN workspace while handing the callback an installation_id
// belonging to someone else's organisation. The App's own credentials read any
// installation of the App, so fetching one proved nothing.
//
// Now the state is a nonce naming an intent this server minted for an
// authenticated caller, and the callback proves the caller controls the
// installation through GitHub's user-token flow before anything is written.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { newGithubAppInstallNonce } from "@codecast/shared/contracts";
import { sha256Hex } from "./lib/hash";
import { INSTALL_TRIES_PER_HOUR, installCallbackHandler } from "./lib/githubInstallCallback";
import {
  createInstallIntent,
  consumeInstallIntent,
  storeInstallation,
  getInstallUrl,
  readInstallIntent,
  readTicketIntent,
  reserveInstallation,
  installTicket,
  finishTicketInstall,
} from "./githubApp";
import { bump } from "./ipRateLimit";
import { confirmConnection } from "./oauthConnectors";

const VICTIM = "u_victim";
const ATTACKER = "u_attacker";
const VICTIM_TEAM = "t_victim";

const INSTALLATION_ID = 4242;
const OTHER_INSTALLATION_ID = 99;

function tables() {
  return {
    users: [{ _id: VICTIM, github_id: "11" }, { _id: ATTACKER, github_id: "22" }],
    teams: [{ _id: VICTIM_TEAM, name: "Victim Team" }],
    team_memberships: [{ _id: "tm_v", user_id: VICTIM, team_id: VICTIM_TEAM, role: "admin", joined_at: 1 }],
    github_app_install_intents: [] as any[],
    github_app_install_arrivals: [] as any[],
    github_app_installations: [] as any[],
    ip_rate_limits: [] as any[],
    github_installation_tokens: [] as any[],
  };
}

const registry: Record<string, any> = {
  "githubApp:createInstallIntent": createInstallIntent,
  "githubApp:consumeInstallIntent": consumeInstallIntent,
  "githubApp:storeInstallation": storeInstallation,
  "githubApp:readInstallIntent": readInstallIntent,
  "githubApp:readTicketIntent": readTicketIntent,
  "githubApp:reserveInstallation": reserveInstallation,
  "githubApp:installTicket": installTicket,
  "githubApp:finishTicketInstall": finishTicketInstall,
  "ipRateLimit:bump": bump,
};

/** The installation GitHub reports for INSTALLATION_ID — an account the caller
 *  may or may not control, which is the whole question under test. */
const INSTALLATION_DETAILS = {
  installation_id: INSTALLATION_ID,
  account_login: "victim-org",
  account_type: "Organization" as const,
  account_id: 7,
  repository_selection: "all" as const,
  repositories: undefined,
  created_at: undefined as number | undefined,
};

/** How many of the next reads of an installation GitHub fails. */
let gitHubDown = 0;

function actionCtx(t: Record<string, any[]>) {
  const db = makeFakeDb(t);
  const scheduled: any[] = [];
  const run = async (ref: any, args: any) => {
    const name = getFunctionName(ref);
    if (name === "githubApp:fetchInstallationDetails") {
      if (gitHubDown > 0) { gitHubDown--; throw new Error("502"); }
      return { ...INSTALLATION_DETAILS, installation_id: args.installation_id };
    }
    const fn = registry[name];
    if (!fn) throw new Error(`no test handler for ${name}`);
    return (fn as any)._handler(name === "githubApp:finishTicketInstall" ? ctx : { db }, args);
  };
  const ctx = {
    db,
    runMutation: run,
    runQuery: run,
    runAction: run,
    scheduler: { runAfter: async (_ms: number, ref: any, args: any) => { scheduled.push({ ref, args }); } },
    _scheduled: scheduled,
  } as any;
  return ctx;
}

type Account = { login: string; id: number; type: "User" | "Organization" };
const ORG: Account = { login: "victim-org", id: 7, type: "Organization" };

/**
 * GitHub, answering for the user token it issued. `me` is the GitHub account
 * that finished the install. `sees` is what `GET /user/installations` lists,
 * which is every installation that person can read one repository of. `role` is
 * their own membership in the organization, or a status when GitHub refuses.
 */
function stubGitHub(opts: { me?: number; sees?: number[]; account?: Account; role?: string | number; codeValid?: boolean } = {}) {
  const { me = 11, sees = [INSTALLATION_ID], account = ORG, role = "admin" } = opts;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return Response.json(opts.codeValid === false ? { error: "bad_verification_code" } : { access_token: "ghu_user" });
    }
    if (url === "https://api.github.com/user") return Response.json({ id: me });
    if (url.startsWith("https://api.github.com/user/installations")) {
      return Response.json({ installations: sees.map((id) => ({ id, account })) });
    }
    if (url === `https://api.github.com/user/memberships/orgs/${account.login}`) {
      return typeof role === "number" ? new Response("{}", { status: role }) : Response.json({ state: "active", role });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as any;
}

const callback = (ctx: any, params: Record<string, string>) =>
  installCallbackHandler(ctx, new Request(`https://site.convex.site/api/github-app/callback?${new URLSearchParams(params)}`));

const errorOf = (res: Response) => new URL(res.headers.get("Location")!).searchParams.get("error");
const successOf = (res: Response) => new URL(res.headers.get("Location")!).searchParams.get("success");

/** A real intent, minted the way getInstallUrl mints it. */
async function mintIntent(ctx: any, over: Record<string, any> = {}): Promise<string> {
  const nonce = newGithubAppInstallNonce();
  const res = await (createInstallIntent as any)._handler(ctx, {
    nonce_hash: await sha256Hex(nonce),
    user_id: VICTIM,
    scope: "team",
    team_id: VICTIM_TEAM,
    ...over,
  });
  expect(res.ok).toBe(true);
  return nonce;
}

const realFetch = globalThis.fetch;
const savedEnv = { id: process.env.GITHUB_APP_CLIENT_ID, secret: process.env.GITHUB_APP_CLIENT_SECRET };
beforeEach(() => {
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.test";
  process.env.GITHUB_APP_CLIENT_SECRET = "client-secret";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of [["GITHUB_APP_CLIENT_ID", savedEnv.id], ["GITHUB_APP_CLIENT_SECRET", savedEnv.secret]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("install callback: the state names no principal", () => {
  test("a forged identity state binds nothing", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    // Exactly the state the old flow accepted: someone else's user and team.
    const forged = btoa(JSON.stringify({ user_id: VICTIM, scope: "team", team_id: VICTIM_TEAM }));
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: forged, code: "c" });
    expect(errorOf(res)).toBe("missing_intent");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("a nonce nobody minted binds nothing", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const res = await callback(ctx, {
      installation_id: String(INSTALLATION_ID), setup_action: "install", state: newGithubAppInstallNonce(), code: "c",
    });
    expect(errorOf(res)).toBe("unknown_intent");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("the intent decides the workspace, whatever the URL says", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    const res = await callback(ctx, {
      installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c",
      // Ignored: nothing in the query names a principal any more.
      user_id: ATTACKER, team_id: "t_attacker",
    });
    expect(successOf(res)).toBe("true");
    expect(t.github_app_installations).toHaveLength(1);
    expect(t.github_app_installations[0]).toMatchObject({
      team_id: VICTIM_TEAM,
      installed_by_user_id: VICTIM,
      installation_id: INSTALLATION_ID,
    });
    expect(t.github_app_installations[0].scope_user_id).toBeUndefined();
    expect(ctx._scheduled).toHaveLength(1);
  });
});

describe("install callback: the caller must control the installation", () => {
  test("an installation the caller does not administer is refused, and writes nothing", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    // The attacker's own intent — authentic — and someone else's installation.
    stubGitHub({ me: 22, sees: [OTHER_INSTALLATION_ID] });
    const nonce = await mintIntent(ctx, { user_id: ATTACKER, scope: "personal", team_id: undefined });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("installer_does_not_control_installation");
    expect(t.github_app_installations).toHaveLength(0);
    // The intent survives a refusal it did not cause, so an honest retry works.
    expect(t.github_app_install_intents[0].consumed_at).toBeUndefined();
  });

  test("a member who does not own the organization is refused", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub({ role: "member" });
    const nonce = await mintIntent(ctx);
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("installer_does_not_control_installation");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("an outside collaborator, whom the organization does not know, is refused", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub({ role: 404 });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: await mintIntent(ctx), code: "c" });
    expect(errorOf(res)).toBe("installer_does_not_control_installation");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test.each([403, 401, 500])("when GitHub answers %d about who owns the organization, nothing is bound", async (role) => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub({ role });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: await mintIntent(ctx), code: "c" });
    expect(errorOf(res)).toBe("install_owner_unconfirmed");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("an installation on another person's user account is refused, and on one's own is accepted", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const go = async () => callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: await mintIntent(ctx), code: "c" });
    stubGitHub({ account: { login: "someone", id: 99, type: "User" } });
    expect(errorOf(await go())).toBe("installer_does_not_control_installation");
    expect(t.github_app_installations).toHaveLength(0);
    stubGitHub({ account: { login: "me", id: 11, type: "User" } });
    expect(successOf(await go())).toBe("true");
  });

  test("the install is finished by the GitHub account linked to the person who started it", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    // An owner of the organization, on a link somebody else started.
    stubGitHub({ me: 11 });
    const nonce = await mintIntent(ctx, { user_id: ATTACKER, scope: "personal", team_id: undefined });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("github_wrong_account");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("a person with no linked GitHub account cannot finish one", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    delete (t.users[0] as any).github_id;           // unlinked meanwhile
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("not_linked");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("with no code yet, the person is sent to GitHub to say who they are, and the return binds", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    const first = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce });
    const to = new URL(first.headers.get("Location")!);
    expect(to.origin + to.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(to.searchParams.get("client_id")).toBe("Iv1.test");
    expect(to.searchParams.get("state")).toBe(nonce);
    expect(to.searchParams.get("redirect_uri")).toEndWith("/api/github-app/callback");
    expect(to.href).not.toContain("client-secret");
    expect(t.github_app_installations).toHaveLength(0);
    expect(t.github_app_install_intents[0].consumed_at).toBeUndefined();
    // GitHub's authorize page returns the code and the state, and no installation.
    const second = await callback(ctx, { state: nonce, code: "c" });
    expect(successOf(second)).toBe("true");
    expect(t.github_app_installations[0]).toMatchObject({ team_id: VICTIM_TEAM, installation_id: INSTALLATION_ID });
  });

  test("declining on GitHub's authorize page binds nothing", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const res = await callback(ctx, { state: await mintIntent(ctx), error: "access_denied" });
    expect(errorOf(res)).toBe("access_denied");
    expect(t.github_app_installations).toHaveLength(0);
  });

  describe("an install the phone app started comes back to the app", () => {
    const go = async (over: Record<string, string>, change: (t: any) => void = () => {}) => {
      const t = tables();
      const ctx = actionCtx(t);
      const state = await mintIntent(ctx, { return_to: "app" });
      change(t);
      const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state, code: "c", ...over });
      return { to: res.headers.get("Location"), linked: t.github_app_installations.length };
    };
    const refusal = (error: string) => ({ to: `codecast://github-app?error=${error}`, linked: 0 });
    beforeEach(() => stubGitHub());
    afterEach(() => { gitHubDown = 0; });

    test("when it worked", async () => expect(await go({})).toEqual({ to: "codecast://github-app?success=true", linked: 1 }));
    test("on Cancel", async () => expect(await go({ error: "access_denied" })).toEqual(refusal("access_denied")));
    test("from the wrong GitHub account", async () => {
      stubGitHub({ me: 22 });
      expect(await go({})).toEqual(refusal("github_wrong_account"));
    });
    test("when GitHub fails", async () => {
      gitHubDown = 1;
      expect(await go({})).toEqual(refusal("installation_failed"));
    });
    test("on a link that expired", async () =>
      expect(await go({}, (t) => { t.github_app_install_intents[0].expires_at = 1; })).toEqual(refusal("intent_expired")));
    test("after leaving the team", async () =>
      expect(await go({}, (t) => { t.team_memberships.length = 0; })).toEqual(refusal("not_a_team_member")));
    test("when an owner has to approve it", async () => expect(await go({ setup_action: "request" })).toEqual(refusal("install_requested")));
  });

  test("a code GitHub refuses to exchange is refused", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub({ codeValid: false });
    const nonce = await mintIntent(ctx);
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "stolen" });
    expect(errorOf(res)).toBe("install_not_authorized");
    expect(t.github_app_installations).toHaveLength(0);
  });

});

// With no client pair configured there is no user token to ask GitHub with
// (sd-234), and the installation_id in the callback URL is the caller's to
// write. So the callback links nothing: the first arrival of a fresh
// installation gets a one-time ticket, and the person who started the install
// finishes it, signed in, with that ticket.
describe("with no client pair configured, the person who started the install finishes it", () => {
  beforeEach(() => {
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;
    stubGitHub();
    INSTALLATION_DETAILS.created_at = Date.now() + 1_000;
  });
  afterEach(() => { INSTALLATION_DETAILS.created_at = undefined; gitHubDown = 0; });

  const back = (ctx: any, state: string | undefined, over: Record<string, string> = {}) =>
    callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", ...(state ? { state } : {}), ...over });
  /** The ticket a callback put in the browser's address, or null. */
  const ticketOf = (res: Response) => {
    const to = new URL(res.headers.get("Location")!);
    const params = to.protocol === "codecast:" ? to.searchParams : new URLSearchParams(to.hash.slice(1));
    const [installation, confirm] = [params.get("installation"), params.get("confirm")];
    return installation && confirm ? { installation, confirm } : null;
  };
  const finish = async (ctx: any, ticket: { installation: string; confirm: string } | null, userId = VICTIM) =>
    (finishTicketInstall as any)._handler(ctx, {
      user_id: userId, intent_id: ticket!.installation.replace("github-app:", ""), ticket_hash: await sha256Hex(ticket!.confirm),
    });
  const attackersIntent = (ctx: any) => mintIntent(ctx, { user_id: ATTACKER, scope: "personal", team_id: undefined });

  test("the callback links nothing, and its person's finish links it to the intent's workspace", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const res = await back(ctx, await mintIntent(ctx));
    const to = new URL(res.headers.get("Location")!);
    expect(to.pathname + to.search).toBe("/settings/integrations/github-app?github=pending");
    expect(new URLSearchParams(to.hash.slice(1)).get("provider")).toBe("github");
    expect(t.github_app_installations).toHaveLength(0);
    expect(ctx._scheduled).toHaveLength(0);
    expect(JSON.stringify(t)).not.toContain(ticketOf(res)!.confirm);

    expect(await finish(ctx, ticketOf(res))).toEqual({ ok: true });
    expect(t.github_app_installations[0]).toMatchObject({ team_id: VICTIM_TEAM, installed_by_user_id: VICTIM, installation_id: INSTALLATION_ID });
    expect(ctx._scheduled).toHaveLength(1);
    // Spent: the same ticket finishes nothing twice.
    expect(await finish(ctx, ticketOf(res))).toEqual({ ok: false, error: "no_such_installation" });
  });

  test("an install finished on a link somebody else sent is linked to nobody", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const theirs = await attackersIntent(ctx);
    // The organization's owner follows it, so the ticket is in the owner's browser.
    const inOwnersBrowser = ticketOf(await back(ctx, theirs));
    expect(await finish(ctx, inOwnersBrowser, VICTIM)).toEqual({ ok: false, error: "wrong_user" });
    // The sender has the state and may learn the number. Neither gets a ticket.
    expect(errorOf(await back(ctx, theirs))).toBe("intent_already_used");
    expect(errorOf(await back(ctx, await attackersIntent(ctx)))).toBe("install_not_fresh");
    expect(await finish(ctx, { ...inOwnersBrowser!, confirm: "guess" }, ATTACKER)).toEqual({ ok: false, error: "bad_token" });
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("a number somebody else already came back with gets no ticket", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const waiting = await attackersIntent(ctx);
    const owners = ticketOf(await back(ctx, await mintIntent(ctx)));
    expect(errorOf(await back(ctx, waiting))).toBe("install_not_fresh");
    expect(await finish(ctx, owners)).toEqual({ ok: true });
    expect(t.github_app_installations).toHaveLength(1);
    expect(t.github_app_installations[0].team_id).toBe(VICTIM_TEAM);
  });

  for (const [name, state] of [["no state", () => undefined], ["a link that expired", (t: any) => { t.github_app_install_intents.at(-1).expires_at = 1; return "own"; }]] as const) {
    test(`an install that came back with ${name} cannot be claimed by its number afterwards`, async () => {
      const t = tables();
      const ctx = actionCtx(t);
      const waiting = await attackersIntent(ctx);
      const own = await mintIntent(ctx);
      expect(errorOf(await back(ctx, state(t) === "own" ? own : undefined))).toBe(name === "no state" ? "missing_intent" : "intent_expired");
      expect(errorOf(await back(ctx, waiting))).toBe("install_not_fresh");
      expect(t.github_app_installations).toHaveLength(0);
    });
  }

  test("tries are counted per person, across links", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    for (let i = 0; i < INSTALL_TRIES_PER_HOUR; i++) {
      gitHubDown = 1;             // no such number yet
      expect(errorOf(await back(ctx, await attackersIntent(ctx), { installation_id: String(9000 + i) }))).toBe("installation_failed");
    }
    expect(errorOf(await back(ctx, await attackersIntent(ctx), { installation_id: "9999" }))).toBe("too_many_installs");
    expect(ticketOf(await back(ctx, await mintIntent(ctx)))).not.toBeNull();
  });

  test("a GitHub failure costs a reload, not the install", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const nonce = await mintIntent(ctx);
    gitHubDown = 1;
    expect(errorOf(await back(ctx, nonce))).toBe("installation_failed");
    const ticket = ticketOf(await back(ctx, nonce));
    gitHubDown = 1;
    expect(await finish(ctx, ticket)).toEqual({ ok: true });
  });

  test("a ticket ends after its time, and with the person's place in the team", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const ticket = ticketOf(await back(ctx, await mintIntent(ctx)));
    const membership = t.team_memberships.splice(0);
    expect(await finish(ctx, ticket)).toEqual({ ok: false, error: "not_a_team_member" });
    t.team_memberships.push(...membership);
    t.github_app_install_intents[0].ticket_expires_at = Date.now() - 1;
    expect(await finish(ctx, ticket)).toEqual({ ok: false, error: "expired" });
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("an install the phone app started comes back to the app, refusals too", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const nonce = await mintIntent(ctx, { return_to: "app" });
    const res = await back(ctx, nonce);
    expect(res.headers.get("Location")).toStartWith("codecast://github-app?installation=");
    expect(await finish(ctx, ticketOf(res))).toEqual({ ok: true });
    expect((await back(ctx, nonce)).headers.get("Location")).toBe("codecast://github-app?error=intent_already_used");
  });

  test("the connectors' confirm call takes the ticket, and only from someone signed in", async () => {
    const t = tables();
    const ctx = { ...actionCtx(t), auth: { getUserIdentity: async () => null as any } };
    const ticket = ticketOf(await back(ctx, await mintIntent(ctx)))!;
    const args = { installation_id: ticket.installation, confirm_token: ticket.confirm };
    expect(await (confirmConnection as any)._handler(ctx, args)).toEqual({ ok: false, error: "not signed in" });
    ctx.auth.getUserIdentity = async () => ({ subject: `${VICTIM}|session` });
    expect(await (confirmConnection as any)._handler(ctx, args)).toEqual({ ok: true });
    expect(t.github_app_installations).toHaveLength(1);
  });

  test.each([["older than the intent", -24 * 3600_000], ["with no creation time", null]])("an unlinked installation %s is refused", async (_name, age) => {
    const t = tables();
    const ctx = actionCtx(t);
    INSTALLATION_DETAILS.created_at = age === null ? undefined : Date.now() + age;
    expect(errorOf(await back(ctx, await attackersIntent(ctx)))).toBe("install_not_fresh");
    expect(t.github_app_install_arrivals).toHaveLength(0);
  });

  test("an old installation is updated by its own workspace and refused to any other", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    await finish(ctx, ticketOf(await back(ctx, await mintIntent(ctx))));
    INSTALLATION_DETAILS.created_at = Date.now() - 24 * 3600_000;
    const update = { setup_action: "update" };
    expect(errorOf(await back(ctx, await attackersIntent(ctx), update))).toBe("install_not_fresh");
    expect(await finish(ctx, ticketOf(await back(ctx, await mintIntent(ctx), update)))).toEqual({ ok: true });
    expect(t.github_app_installations).toHaveLength(1);
    expect(t.github_app_installations[0]).toMatchObject({ team_id: VICTIM_TEAM });
  });

  test("a person with no linked GitHub account can still install", async () => {
    const t = tables();
    delete (t.users[0] as any).github_id;
    const ctx = actionCtx(t);
    expect(await finish(ctx, ticketOf(await back(ctx, await mintIntent(ctx))))).toEqual({ ok: true });
  });

  test("arrivals past their hour are swept as new ones come", async () => {
    const t = tables();
    t.github_app_install_arrivals.push({ _id: "a_old", installation_id: 1, arrived_at: Date.now() - 2 * 3600_000 });
    await back(actionCtx(t), undefined);
    expect(t.github_app_install_arrivals.map((a) => a.installation_id)).toEqual([INSTALLATION_ID]);
  });
});

describe("install intents are single use, fresh, and still authorised", () => {
  test("a replayed nonce binds once", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    const first = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(successOf(first)).toBe("true");
    const replay = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(replay)).toBe("intent_already_used");
    expect(t.github_app_installations).toHaveLength(1);
  });

  test("two callbacks racing one nonce bind once", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    const params = { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" };
    const [a, b] = await Promise.all([callback(ctx, params), callback(ctx, params)]);
    const outcomes = [a, b].map((r) => successOf(r) ?? errorOf(r)).sort();
    expect(outcomes).toEqual(["intent_already_used", "true"]);
    expect(t.github_app_installations).toHaveLength(1);
  });

  test("an expired intent binds nothing and is dropped", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    t.github_app_install_intents[0].expires_at = Date.now() - 1;
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("intent_expired");
    expect(t.github_app_installations).toHaveLength(0);
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("membership is revalidated when the intent is spent, not only when it is minted", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const nonce = await mintIntent(ctx);
    t.team_memberships.length = 0;          // removed from the team meanwhile
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(errorOf(res)).toBe("not_a_team_member");
    expect(t.github_app_installations).toHaveLength(0);
  });

  test("an intent for a team the caller does not belong to is never minted", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const res = await (createInstallIntent as any)._handler(ctx, {
      nonce_hash: "h", user_id: ATTACKER, scope: "team", team_id: VICTIM_TEAM,
    });
    expect(res.ok).toBe(false);
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("the intent row holds the nonce's hash, never the nonce", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    const nonce = await mintIntent(ctx);
    expect(t.github_app_install_intents[0].nonce_hash).toBe(await sha256Hex(nonce));
    expect(JSON.stringify(t.github_app_install_intents[0])).not.toContain(nonce);
  });
});

describe("a personal install stays the installer's own", () => {
  test("it binds to the person who started it", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub({ me: 22 });
    const nonce = await mintIntent(ctx, { user_id: ATTACKER, scope: "personal", team_id: undefined });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: nonce, code: "c" });
    expect(successOf(res)).toBe("true");
    expect(t.github_app_installations[0]).toMatchObject({ scope_user_id: ATTACKER, installed_by_user_id: ATTACKER });
    expect(t.github_app_installations[0].team_id).toBeUndefined();
  });

  test("it cannot re-point an installation another workspace already holds", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const theirs = await mintIntent(ctx);
    await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: theirs, code: "c" });
    stubGitHub({ me: 22 });
    const mine = await mintIntent(ctx, { user_id: ATTACKER, scope: "personal", team_id: undefined });
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: mine, code: "c" });
    expect(errorOf(res)).toBe("installation_failed");
    expect(t.github_app_installations).toHaveLength(1);
    expect(t.github_app_installations[0].team_id).toBe(VICTIM_TEAM);
  });

  test("a reinstall by the same workspace refreshes the one row", async () => {
    const t = tables();
    const ctx = actionCtx(t);
    stubGitHub();
    const first = await mintIntent(ctx);
    await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "install", state: first, code: "c" });
    const again = await mintIntent(ctx);
    const res = await callback(ctx, { installation_id: String(INSTALLATION_ID), setup_action: "update", state: again, code: "c" });
    expect(successOf(res)).toBe("true");
    expect(t.github_app_installations).toHaveLength(1);
  });
});

describe("getInstallUrl", () => {
  const urlCtx = (t: Record<string, any[]>, me: any) => {
    const inner = actionCtx(t);
    const run = async (ref: any, args: any) => {
      if (getFunctionName(ref) === "oauthConnectors:resolveTeam") return me;
      return inner.runMutation(ref, args);
    };
    return { ...inner, runQuery: run, runMutation: run } as any;
  };

  test("a signed-in member gets a URL carrying only a nonce, and an intent to match", async () => {
    const t = tables();
    const ctx = urlCtx(t, { user_id: VICTIM, team_id: VICTIM_TEAM });
    const res = await (getInstallUrl as any)._handler(ctx, { scope: "team" });
    expect(res.ok).toBe(true);
    const state = new URL(res.url).searchParams.get("state")!;
    expect(state).toMatch(/^[0-9a-f]{48}$/);
    expect(t.github_app_install_intents).toHaveLength(1);
    expect(t.github_app_install_intents[0]).toMatchObject({ user_id: VICTIM, team_id: VICTIM_TEAM, scope: "team" });
    expect(t.github_app_install_intents[0].nonce_hash).toBe(await sha256Hex(state));
  });

  test("a caller who has not linked GitHub is told so before going there", async () => {
    const t = tables();
    delete (t.users[0] as any).github_id;
    const res = await (getInstallUrl as any)._handler(urlCtx(t, { user_id: VICTIM, team_id: VICTIM_TEAM }), { scope: "team" });
    expect(res).toEqual({ ok: false, error: "not_linked" });
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("an anonymous caller gets no URL and mints no intent", async () => {
    const t = tables();
    const res = await (getInstallUrl as any)._handler(urlCtx(t, null), { scope: "team" });
    expect(res.ok).toBe(false);
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("a team install with no team points at the personal path", async () => {
    const t = tables();
    const res = await (getInstallUrl as any)._handler(urlCtx(t, { user_id: VICTIM, team_id: null }), { scope: "team" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/yourself/);
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("a pull request's team is the one the intent binds to, not the viewer's active team", async () => {
    const t = tables();
    t.teams.push({ _id: "t_second", name: "Second" });
    t.team_memberships.push({ _id: "tm_v2", user_id: VICTIM, team_id: "t_second", role: "member", joined_at: 1 });
    const ctx = urlCtx(t, { user_id: VICTIM, team_id: VICTIM_TEAM });
    const res = await (getInstallUrl as any)._handler(ctx, { scope: "team", team_id: "t_second" });
    expect(res.ok).toBe(true);
    expect(t.github_app_install_intents[0]).toMatchObject({ user_id: VICTIM, team_id: "t_second", scope: "team" });
  });

  test("a team the caller is not in mints no intent", async () => {
    const t = tables();
    t.teams.push({ _id: "t_other", name: "Other" });
    const ctx = urlCtx(t, { user_id: VICTIM, team_id: VICTIM_TEAM });
    const res = await (getInstallUrl as any)._handler(ctx, { scope: "team", team_id: "t_other" });
    expect(res.ok).toBe(false);
    expect(t.github_app_install_intents).toHaveLength(0);
  });

  test("each click mints its own nonce", async () => {
    const t = tables();
    const ctx = urlCtx(t, { user_id: VICTIM, team_id: VICTIM_TEAM });
    const a = await (getInstallUrl as any)._handler(ctx, { scope: "team" });
    const b = await (getInstallUrl as any)._handler(ctx, { scope: "team" });
    expect(a.url).not.toBe(b.url);
    expect(t.github_app_install_intents).toHaveLength(2);
  });
});
