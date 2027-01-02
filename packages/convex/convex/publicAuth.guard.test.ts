// EVERY PUBLIC FUNCTION AND ROUTE ASKS WHO IS CALLING, OR IS LISTED HERE WITH WHY IT NEED NOT.
//
// Anyone who can reach the deployment can call any public query, mutation, action or route by name, signed in or not.
// Nothing in front of them checks, so one that forgets to ask is open to the whole internet. This guard reads the
// loaded modules for the full list and follows each one's source to a place that asks (publicAuth.scan.testkit.ts).
// The ones that reach none must be below, under the reason they are safe to answer to a stranger.
//
// A new one fails here. Usually that means it should ask: getAuthUserId for the app, verifyApiToken for the CLI, or be
// an internal function. List it only when a stranger may have the answer, or when it proves its caller another way
// (a share token, a signature, a one-use code), and say which. An entry that no longer applies fails too.
//
// What a listed one returns is still its own to limit: being here says that a stranger may call it.
import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AuthScan, idOf, publicFunctions, type PublicFunction } from "./publicAuth.scan.testkit";
import { ROOT } from "./emailLeaks.tree.testkit";
import { allModules } from "./testModules.testkit";
import http from "./http";

/** Public functions that never ask, by the reason they may answer a stranger. */
const OPEN_FUNCTIONS: Record<string, string[]> = {
  "signing in and out: the caller has no account yet": [
    "auth.isAuthenticated", "auth.signIn", "auth.signInProviders", "auth.signOut",
  ],
  "what this server has switched on, with no one's data": [
    "assistant/incidents.thinkingAvailable", "billing.billingAvailable", "googleOAuth.connectAvailable", "health.check",
    "mcpAuth.oauthStatus", "systemConfig.getMinDesktopVersion", "systemConfig.getServerInfo", "usageCalibration.get",
    "whisk.connectAvailable",
  ],
  "a published page, by its address: the page's own gate decides": [
    "artifacts.deliverPendingComments", "artifacts.getShared", "artifacts.recordView", "liveArtifacts.sharedElements",
  ],
  "a share link: the token in it is the permission, and turning the share off ends it": [
    "codeChanges.getShared", "conversations.getSharedConversationMeta", "docs.getShared", "messages.getSharedMessage", "messages.getSharedMessageMeta",
    "plans.getShared", "publicShare.getSharedCall", "publicShare.getSharedCard", "publicShare.getSharedDecision",
    "publicShare.getSharedInitiative", "publicShare.getSharedProject", "publicShare.getSharedRun", "publicShare.getSharedStack",
    "publicShare.getSharedTask", "publicShare.getSharedTrigger",
  ],
  "a guest without an account: the link's token, then the guest's own secret": [
    "callGuests.acceptGuestNotice", "callGuests.describeGuestLink", "callGuests.getGuestState", "callGuests.guestHeartbeat",
    "callGuests.leaveCall", "callGuests.mintGuestToken", "callGuests.requestJoin", "callRecordings.guestStopRecording",
    "sessionGuests.guestState", "sessionGuests.joinAsGuest", "sessionGuests.suggest", "sessionGuests.withdraw",
  ],
  "what a person or a session chose to make public": [
    "conversations.listPublicConversations", "messages.findMessageByContentPublic", "users.getPublicActivityHeatmap",
    "users.getPublicActivityPunchcard", "users.getPublicPinnedSessions", "users.getPublicProfile", "users.getUserActivity",
  ],
  "a one-use secret in the call is the proof": [
    "calls.ringLive", "passkeys.presenceFinish", "teams.getTeamByInviteCode",
  ],
  "the preview of a public web page, cached": ["linkPreviews.get"],
  "a name an older client still calls: it answers nothing": [
    "emails/send.notifyPasswordChanged",
    "priorities.cliMilestone", "priorities.cliSetStepTier", "priorities.passReadTo",
  ],
};

// What sealing a credential runs: it reads the workspace's wrapped data key, or stores the first one (lib/sealed.ts).
const SEALS = ["dataKeys.current", "dataKeys.keep"];

/**
 * Routes that prove their caller by themselves, as `<file> <path as written>`: what proves it, and the internal
 * functions that then run on the strength of it. A route that starts running another one is read again.
 */
const OPEN_ROUTES: Record<string, { proof: string; runs?: string[] }> = {
  "http.ts GOOGLE_CALLBACK_PATH": {
    proof: "the state this server signed for the person who started the connection; the row waits for them to confirm it", runs: ["googleOAuth.storeConnection", ...SEALS],
  },
  "http.ts CONNECTOR_CALLBACK_PATH": {
    proof: "the state this server signed for the person who started the connection", runs: ["oauthConnectors.storeConnection", ...SEALS],
  },
  'http.ts "/cli/exchange-token"': {
    proof: "the one-use setup token it trades in; binds a hosted machine to the token it just made", runs: ["castMachines.bindDevice"],
  },
  'http.ts CAST_MODEL_PROXY_PATH + "/"': {
    proof: "the machine's own model key, looked up by its hash", runs: ["castMachines.machineForProxyKey"],
  },
  "http.ts CAST_ENV_PATH": {
    proof: "the api_token, checked by castCloudEnv.callerMachine",
  },
  'http.ts "/cli/auth-request"': {
    proof: "nothing yet: it stores the hash of a code a person approves while signed in; counted per address", runs: ["cliAuth.register"],
  },
  'http.ts "/cli/claim-auth"': {
    proof: "the unguessable code the asking machine made, once a person approved it", runs: ["cliAuth.claim"],
  },
  "http.ts ENROLL_PATH": {
    proof: "an enrollment token an admin made, looked up by its hash", runs: ["managedDevices.enroll"],
  },
  "http.ts TEAM_SESSIONS_PATH": {
    proof: "a team read key, looked up by its hash", runs: ["teamReadKeys.keyForHash", "teamReadKeys.recordUse", "teamReadKeys.sessionsForKey"],
  },
  'http.ts "/api/github-app/callback"': {
    proof: "a one-use install intent, and then GitHub's word that its person owns the account, or a one-time ticket that person finishes signed in",
    runs: ["githubApp.consumeInstallIntent", "githubApp.fetchInstallationDetails", "githubApp.readInstallIntent", "githubApp.readTicketIntent", "githubApp.reserveInstallation", "githubApp.storeInstallation"],
  },
  'http.ts "/api/webhooks/github-app"': {
    proof: "GitHub's signature over the body", runs: [
      "githubApp.applyInstallationRepositoriesEvent", "githubApp.forgetCachedTokens", "githubApp.removeInstallation",
      "githubApp.suspendInstallation", "githubApp.unsuspendInstallation",
    ],
  },
  'http.ts "/api/webhooks/sentry"': {
    proof: "the source's signature over the body", runs: ["sources.sentry.takeWebhook"],
  },
  "http.ts STRIPE_WEBHOOK_PATH": {
    proof: "Stripe's signature over the body", runs: ["billing.applyStripeEvent", "billing.walletSubscription", "teamBilling.applyTeamSubscription"],
  },
  "http.ts RECALL_STATUS_PATH": {
    proof: "Recall's signature over the body", runs: ["meetingBots.applyStatus"],
  },
  "http.ts RECALL_REALTIME_PATH": {
    proof: "Recall's signature or the bot's own token", runs: ["meetingBots.applyChatLine", "meetingBots.applyTranscriptLine", "meetingBots.beat", "meetingBotsPresence.applyParticipantJoin"],
  },
  'http.ts "/calls/scribe"': {
    proof: "the call server's shared secret", runs: ["callScribe.checkTurn", "callScribe.save", "callScribe.sync"],
  },
  'http.ts "/calls/face"': {
    proof: "the call server's shared secret", runs: ["callFace.ask", "callFace.brief", "callFace.said"],
  },
  'http.ts "/api/webhooks/linear"': {
    proof: "Linear's signature over the body", runs: ["linearWebhooks.storeWebhookEvent", "oauthConnectors.getFreshAccessToken"],
  },
  'http.ts "/api/webhooks/slack"': {
    proof: "Slack's signature over the body", runs: ["slack.wakeFromSlackEvent", "slackSync.ingestEvent"],
  },
  "http.ts `/cli/cap/${verb}`": {
    proof: "nothing to protect: it says the command is not live",
  },
  'http.ts "/cli/brief/get"': {
    proof: "the public read before it, which checks the api_token and hands back the brief to mark", runs: ["orgRoles.markBriefRead"],
  },
  'lib/vaultRoutes.ts "/cli/vault/redaction-digests"': {
    proof: "the api_token, checked before the values are read; only salted digests leave", runs: ["secrets.redactionPart"],
  },
  'lib/vaultRoutes.ts "/cli/vault/redaction-values"': {
    proof: "the api_token, checked before the values are read", runs: ["secrets.redactionPart"],
  },
  'http.ts "/cli/artifacts/publish"': {
    proof: "the api_token, checked by artifacts.verify; each page and upload is then matched to that person", runs: [
      "artifacts.applyManage", "artifacts.byUserPath", "artifacts.publishGate", "artifacts.resolveEvidence", "artifacts.resolveSessionRef",
      "artifacts.settleUploads", "artifacts.slugTaken", "artifacts.uploadsOwned", "artifacts.upsertFromPublish", "managedDevices.publishRefusal",
      "pageData.newPageClosed", "pageData.replaceQueries", "pageData.validateDeclaration",
    ],
  },
  'http.ts "/cli/artifacts/upload"': {
    proof: "the api_token, checked by artifacts.verify", runs: ["artifacts.recordUpload", "managedDevices.publishRefusal"],
  },
  'http.ts "/cli/artifacts/unlock"': {
    proof: "the page's password, with counted tries", runs: ["artifacts.bySlug"],
  },
  'http.ts "/cli/artifacts/email-unlock"': {
    proof: "nothing but an address: the email gate records who looks, it does not keep anyone out", runs: ["artifacts.bySlug", "artifacts.recordViewerEmail"],
  },
  'http.ts "/cli/artifacts/manage"': {
    proof: "the page's owner key", runs: [
      "artifacts.appendVersion", "artifacts.applyManage", "artifacts.assetsForVersion", "artifacts.bySlug", "artifacts.historyBySlug", "artifacts.ownerPanel",
      "pageData.restoreSet", "pageData.setAt",
    ],
  },
  'http.ts "/cli/artifacts/rollback"': {
    proof: "the api_token, checked by artifacts.resolveTargetForCLI", runs: [
      "artifacts.appendVersion", "artifacts.assetsForVersion", "artifacts.bySlug", "artifacts.historyBySlug", "pageData.restoreSet",
      "pageData.setAt",
    ],
  },
  'http.ts "/cli/artifacts/edit"': {
    proof: "the page's edit key or owner key", runs: ["artifacts.appendVersion", "artifacts.assetsForVersion", "artifacts.editTarget"],
  },
  'http.ts "/cli/artifacts/identity"': {
    proof: "the commenter's own token", runs: ["artifacts.commenterContext"],
  },
  'http.ts "/cli/player.js"': {
    proof: "a static script",
  },
  'http.ts "/cli/data.js"': {
    proof: "a static script",
  },
  'http.ts "/cli/motion.js"': {
    proof: "a static script",
  },
  "http.ts VAULT_BODY_UPLOAD_PATH": {
    proof: "a one-use upload ticket made for a signed-in person", runs: ["artifacts.recordUpload", "vaultMirror.consumeUploadTicket"],
  },
  'http.ts "/cli/a/"': {
    proof: "the page's own gate: open, or its password, email or team ticket", runs: [
      "artifacts.assetByPath", "artifacts.bySlug", "artifacts.historyBySlug", "artifacts.metaExtras", "artifacts.pageBacksLiveCard",
      "artifacts.pageDataRefusal", "artifacts.pageInstallAllowed", "artifacts.teamGateAdmits", "pageData.claimRefresh", "pageData.forServe",
    ],
  },
  "http.ts SHARED_CALL_VIDEO_PATH": {
    proof: "the call's share token", runs: ["publicShare.sharedCallVideoObject"],
  },
  "http.ts SHARED_CALL_AUDIO_PATH": {
    proof: "the call's share token", runs: ["publicShare.sharedCallAudioSource"],
  },
  "http.ts prefix": {
    // ingest.applyBatch trusts its caller too. The scan leaves it out because a deploy marker can cancel a run, and that far down a person is asked for.
    proof: "by prefix: a public repository's own pages, or a source's ingest key, looked up by its hash", runs: [
      "githubApi.getBlob", "githubApi.getReadme", "githubApi.getTree", "githubApi.lastCommitsForPaths", "ingest.countDropped",
      "ingest.sourceForKey", "replays.recordChunk", "replays.recordStyle", "repoSessions.publicBlameSessions", "repoSessions.publicCommitSessions",
      "repoSessions.publicPulse", "repoSessions.publicSessions", "repos.getCacheRow", "repos.publicRead", "repos.repoVisibility",
    ],
  },
  "http.ts CODECAST_KEYS_PATH": {
    proof: "nothing to protect: the public half of the signing keys",
  },
  "http.ts REPLAY_PLAYER_MANIFEST_PATH": {
    proof: "a signed capability for one replay, which lapses", runs: ["replays.playerManifestRow"],
  },
  "http.ts REPLAY_FRAME_ADMIT_PATH": {
    proof: "a signed capability for one replay, which lapses", runs: ["replays.playerManifestRow"],
  },
  'http.ts "/cli/email/unsubscribe"': {
    proof: "the token in the email's own link", runs: ["emails.digest.unsubscribeByToken"],
  },
  'http.ts MCP_ROUTES["/mcp"]': {
    proof: "an access token this server issued, which names the person and the grant", runs: ["mcpAuth.noteRead", "mcpTools.pageForRead", "mcpTools.run"],
  },
  'http.ts MCP_ROUTES["/oauth/register"]': {
    proof: "nothing yet: a client only names itself, and a signed-in person approves it later; counted per address", runs: ["mcpAuth.registerClient"],
  },
  'http.ts MCP_ROUTES["/oauth/token"]': {
    proof: "a one-use code with its PKCE verifier, or a refresh token, both looked up by hash", runs: ["mcpAuth.exchangeCode", "mcpAuth.refreshGrant"],
  },
  'http.ts MCP_ROUTES["/.well-known/oauth-protected-resource"]': {
    proof: "the public description of the sign-in",
  },
  'http.ts MCP_ROUTES["/.well-known/oauth-protected-resource/mcp"]': {
    proof: "the public description of the sign-in",
  },
  'http.ts MCP_ROUTES["/.well-known/oauth-authorization-server"]': {
    proof: "the public description of the sign-in",
  },
  'imsgCli.ts "/cli/imsg/access"': {
    proof: "the api_token, checked by personalCli.checkCaller",
  },
  'lib/deployPauseRoutes.ts "/cli/deploys/release-token"': {
    proof: "releaseToken.holder: the API token's own machine must hold the running cli-finalize deploy, asked before and again after the token is made",
    runs: ["githubApp.getInstallationForRepoInTeam"],
  },
  'lib/httpLazyGroups.ts "/api/webhooks/kaneo"': {
    proof: "the source's own webhook secret over the body", runs: ["kaneoWebhooks.heldBySource", "kaneoWebhooks.webhookTarget", "tokenConnectors.getTokenCredential", "tokenConnectors.tokenConnectionFor"],
  },
  'lib/httpLazyGroups.ts "/api/webhooks/jira"': {
    proof: "the source's own webhook secret over the body",
    runs: ["issuePush.forgetSent", "issuePush.noteSent", "kaneoWebhooks.nextHeldJira", "kaneoWebhooks.webhookTarget", "tokenConnectors.getTokenCredential", "tokenConnectors.tokenConnectionFor"],
  },
  "lib/httpLazyGroups.ts GITHUB_CONNECT_CALLBACK_PATH": {
    proof: "the state this server signed for the person who started the connection", runs: ["dataKeys.current", "dataKeys.keep", "githubApi.storeGithubGrant"],
  },
  "lib/httpLazyGroups.ts SIGN_IN_KEYS_PATH": {
    proof: "nothing to protect: the public half of the sign-in keys",
  },
  "lib/personalRoutes.ts WHISK_EVENTS_PATH": {
    proof: "Whisk's signature over the body", runs: ["whiskEvents.receiveMail"],
  },
  "lib/pushRelayRoutes.ts PUSH_RELAY_SEND_PATH": {
    proof: "the api_token, checked by pushReceipts.pushRelayCaller", runs: ["pushReceipts.recordRelayTickets"],
  },
  "lib/pushRelayRoutes.ts PUSH_RELAY_LIVE_ACTIVITY_PATH": {
    proof: "the api_token, checked by pushReceipts.pushRelayCaller", runs: ["apnsProviderToken.get", "apnsProviderToken.retain", "pushReceipts.recordLiveActivityRelaySend"],
  },
  "lib/pushRelayRoutes.ts PUSH_RELAY_RECEIPTS_PATH": {
    proof: "the api_token, checked by pushReceipts.pushRelayCaller", runs: ["pushReceipts.ownedRelayTickets"],
  },
  "mailCli.ts `/cli/mail/${verb}`": {
    proof: "the api_token, checked by personalCli.checkCaller, before the caller's own connection is read", runs: ["whisk.markConnectionRefused", "whisk.sealedConnectionFor"],
  },
};

const scan = new AuthScan();
/** Every deployed source file (a test or a testkit has a second dot). */
const files = (readdirSync(ROOT, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts") && !f.startsWith("_generated") && f.split("/").at(-1)!.split(".").length === 2)
  .sort();

describe("public functions", () => {
  let all: PublicFunction[] = [];
  beforeAll(async () => {
    all = await publicFunctions(allModules);
  }, 60_000);

  test("one that never asks who is calling is listed with why", () => {
    expect(all.length).toBeGreaterThan(1500);
    expect(scan.open(all).sort()).toEqual(Object.values(OPEN_FUNCTIONS).flat().sort());
  }, 60_000);
});

describe("routes", () => {
  test("one that proves its caller by itself is listed with how, and with what it then runs", () => {
    const listed = Object.fromEntries(Object.entries(OPEN_ROUTES).map(([k, r]) => [k, [...(r.runs ?? [])].sort()]));
    expect(scan.openRoutes(files)).toEqual(listed);
  }, 60_000);

  test("every route on the router is one the scan read", () => {
    const patterns = files.flatMap((f) => scan.routeSites(f)).map((s) => s.pattern).filter((p) => p !== null);
    const unread = [...new Set(http.getRoutes().filter(([, method]) => method !== "OPTIONS").map(([path]) => path))]
      .filter((path) => !patterns.some((p) => new RegExp(`^${p}\\*?$`).test(path)));
    expect(unread).toEqual([]);
  });
});

describe("the scan", () => {
  const probe = (code: string, extra: Record<string, string> = {}) => {
    const at = (f: string) => join(ROOT, f);
    const virtual = new Map([[at("probe.ts"), code], ...Object.entries(extra).map(([f, c]) => [at(f), c] as [string, string])]);
    return new AuthScan(virtual);
  };
  const open = (code: string, extra?: Record<string, string>) =>
    probe(code, extra).open([{ file: "probe.ts", name: "f", kind: "query" }]).length === 1;

  test("finds a function that reads a row for anyone", () => {
    expect(open(`export const f = query({ args: {}, handler: async (ctx, a) => ctx.db.get(a.id) });`)).toBe(true);
  });

  test("wrapping a mutation does not count as checking its caller", () => {
    for (const setup of [
      'import { mutation } from "./functions";',
      'import { liveSignInMutation } from "./lib/auth"; const mutation = liveSignInMutation(rawMutation);',
    ]) {
      const scan = probe(setup + "export const f = mutation({ handler: (ctx, a) => ctx.db.get(a.id) });");
      expect(scan.open([{ file: "probe.ts", name: "f", kind: "mutation" }])).toHaveLength(1);
    }
  });

  test("accepts one that asks, itself or through a helper in another file", () => {
    expect(open(`export const f = query({ handler: async (ctx) => { const me = await getAuthUserId(ctx); return me; } });`)).toBe(false);
    expect(open(
      `import { who } from "./probeHelper"; export const f = query({ handler: async (ctx) => load(ctx) }); const load = (ctx) => who(ctx);`,
      { "probeHelper.ts": `export const who = (ctx) => verifyApiToken(ctx, "t");` },
    )).toBe(false);
  });

  test("a helper that is only typed, or work put off to later, is not asking", () => {
    expect(open(`export const f = query({ handler: async (ctx, a: ReturnType<typeof getAuthUserId>) => ctx.db.get(a.id) });`)).toBe(true);
    expect(open(`export const f = mutation({ handler: async (ctx) => { await ctx.scheduler.runAfter(0, internal.users.getCurrentUser, {}); } });`)).toBe(true);
  });

  test("a function whose source it cannot find counts as open", () => {
    expect(open(`export const other = 1;`)).toBe(true);
  });

  test("finds a route that runs an internal function on nobody's word, and passes one that hands over to a public one", () => {
    const routes = (body: string) => probe(`http.route({ path: "/x", method: "POST", handler: httpAction(async (ctx) => { ${body} }) });`).openRoutes(["probe.ts"]);
    expect(routes(`await ctx.runMutation(internal.githubApp.removeInstallation, {});`)).toEqual({ 'probe.ts "/x"': ["githubApp.removeInstallation"] });
    expect(routes(`return new Response(process.env.X);`)).toEqual({ 'probe.ts "/x"': [] });
    expect(routes(`return ctx.runQuery(api.users.getCurrentUser, {});`)).toEqual({});
  });

  test("follows a handler a lazy group takes out of the modules it loads, one or several at a time", () => {
    const handlers = {
      "probeA.ts": `export const a = httpAction(async (ctx) => { await ctx.runMutation(internal.githubApp.removeInstallation, {}); });`,
      "probeB.ts": `export const b = httpAction(async (ctx) => ctx.runQuery(api.users.getCurrentUser, {}));`,
    };
    const group = (names: string, loads: string) => probe(`export const load = async () => { const ${names} = await ${loads}; return (router) => {
      router.route({ path: "/a", method: "POST", handler: one }); router.route({ path: "/b", method: "POST", handler: b }); }; };`, handlers).openRoutes(["probe.ts"]);
    expect(group(`[{ a: one }, { b }]`, `Promise.all([import("./probeA"), import("./probeB")])`)).toEqual({ 'probe.ts "/a"': ["githubApp.removeInstallation"] });
    expect(group(`{ a: one }`, `import("./probeA")`)).toEqual({ 'probe.ts "/a"': ["githubApp.removeInstallation"], 'probe.ts "/b"': [] });
  });
});
