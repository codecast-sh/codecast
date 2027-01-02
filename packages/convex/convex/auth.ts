// Codecast's Convex Auth setup. The providers, the redirect allowlist and the
// email dedup callback all live in @platform/auth/convex — they were extracted
// from this file — so what stays here is only what is codecast's: the GitHub
// scopes and profile fields, the iOS bundle id the native Apple token is issued
// for, the relay mutation the desktop app redeems, the OTP email templates, the
// deep link schemes, and the two product hooks (view revision, welcome email).
//
// Google sign-in is offered only on a deployment that has its OAuth client
// (AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET, which @auth/core reads); without them
// the provider is never registered and signInProviders says so, so the web
// button stays hidden.
import { sealToken } from "./lib/sealed";
import { KeyServiceError } from "./lib/keyService";
import { admitRefreshToken, forgetEndedSessions, withSecret } from "./lib/refreshSecrets";
import { finishTokens, signInKeySet, type StoredTokens } from "./lib/signInTokens";
import { ACCOUNT_CREATED, EMAIL_VERIFIED, PASSWORD_CHANGED, SIGN_IN_UNAVAILABLE } from "@codecast/shared/contracts/signIn";
import { actionGeneric, httpActionGeneric, internalActionGeneric, internalMutationGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { githubUserPlace } from "./lib/sealedPlaces";
import { convexAuth, getAuthSessionId, type ConvexAuthConfig } from "@convex-dev/auth/server";
// The raw builder on purpose: this query reads only the environment, and
// ./functions would put this module, which http.ts and lib/access.ts import,
// on the wrapped builder's import graph.
import { query } from "./_generated/server";
import { createAuthConfig, OTP_MAX_AGE_SECONDS } from "@platform/auth/convex";
import { passwordResetPath } from "@codecast/shared/contracts/passwordResetLink";
import { GITHUB_SIGN_IN_SCOPES, parseGithubScopes } from "@codecast/shared/contracts/githubScopes";
import { internal } from "./_generated/api";
import { advanceCurrentUserViewRevision } from "./principalViewRevisions";
import { endUnprovenAccess } from "./lib/accountAccess";
import { settleName } from "./lib/personNaming";
import { deliver } from "./emails/send";
import { passwordReset, verifyEmail } from "./emails/templates";
import { siteUrl } from "./lib/siteUrl";

/** Whether this deployment can run Google sign-in. */
export function googleSignInConfigured(): boolean {
  return !!process.env.AUTH_GOOGLE_ID && !!process.env.AUTH_GOOGLE_SECRET;
}

/** Codecast's auth config. A function so the env gate is testable: it reads
 *  the environment each time it runs (once, at module load, in production). */
export function codecastAuthConfig() {
  return withResetNotice(sealingGithubToken(createAuthConfig({
    redirect: {
      deepLinkSchemes: ["codecast://", "exp+codecast://"],
    },
    // Basic profile only (openid email profile). Mail and calendar access is
    // a separate, incremental connect (googleOAuth.ts), never part of sign-in.
    ...(googleSignInConfigured() ? { google: {} } : {}),
    // Basic profile only, like Google above. `repo read:org` come from the
    // separate connect step (lib/githubConnect.ts) when a feature needs them.
    github: {
      scope: GITHUB_SIGN_IN_SCOPES.join(" "),
      profile(profile: any, tokens: any) {
        return {
          id: String(profile.id),
          email: profile.email,
          name: profile.name ?? profile.login,
          image: profile.avatar_url,
          github_id: String(profile.id),
          github_username: profile.login,
          github_avatar_url: profile.avatar_url,
          github_access_token: tokens.access_token,
          // What GitHub says it granted, stored with the token it belongs to.
          github_scopes: parseGithubScopes(tokens.scope ?? GITHUB_SIGN_IN_SCOPES.join(" ")),
        };
      },
    },
    // The web redirect flow. Its Services ID credentials come from the
    // deployment env (AUTH_APPLE_ID / AUTH_APPLE_SECRET).
    apple: {},
    // The token the iOS app gets from Apple's own system sheet is issued for
    // the app bundle id, NOT the web Services ID.
    appleNative: { audience: "com.ashotp.codecast" },
    desktopRelay: { claimForDesktop: internal.cliAuth.claimForDesktop },
    password: {
      async sendOtp({ email, code, kind }) {
        await deliver(
          email,
          kind === "password-reset"
            ? passwordReset({
                email,
                resetUrl: siteUrl().replace(/\/+$/, "") + passwordResetPath({ email, code }),
                expiryMinutes: OTP_MAX_AGE_SECONDS / 60,
              })
            : verifyEmail({ code, email }),
          kind,
        );
      },
    },
    // Convex Auth owns the raw mutation ctx in these callbacks, so they cannot
    // use our wrapped mutation builder. Keep the sole exception explicit.
    async onUserCreated(ctx, { userId, email, name }) {
      await advanceCurrentUserViewRevision(ctx.db as any, userId as any);
      // First time this person exists — greet them. Scheduled so a Resend
      // hiccup can never fail the sign-up transaction.
      if (email) {
        await ctx.scheduler.runAfter(0, internal.emails.send.sendWelcome, { email, name });
      }
    },
    async onUserUpdated(ctx, { userId, patch }) {
      // An address proven for the first time: what the account handed out before that ends (lib/accountAccess.ts).
      // The sign-in that proves it makes its session after this.
      if ("emailVerificationTime" in patch) {
        await endUnprovenAccess(ctx, await ctx.db.get(userId));
      }
      // A sign-in only fills fields that are empty. A person who holds a token
      // from before scopes were recorded keeps it (and its wide grant), so the
      // basic scopes of this sign-in must not be written beside it.
      if ("github_scopes" in patch && !("github_access_token" in patch)) {
        await ctx.db.patch(userId, { github_scopes: undefined });
      }
      // A sign-in fills an empty name with what the provider says, which can be an address of a person who hides it.
      await settleName(ctx, userId);
      await advanceCurrentUserViewRevision(ctx.db as any, userId as any);
    },
  })));
}

/**
 * The password provider with a security notice after every completed reset.
 * Convex Auth has no hook for one, so this wraps the provider's `authorize`,
 * which returns the person only once the new password is stored. The library
 * reads a provider's settings from its `options`.
 */
function withResetNotice(config: ConvexAuthConfig): ConvexAuthConfig {
  const password = (config.providers as any[]).find((p) => p.options?.id === "password").options;
  const authorize = password.authorize;
  password.authorize = async (params: Record<string, unknown>, ctx: any) => {
    const signedIn = await authorize(params, ctx);
    if (params.flow === "reset-verification" && signedIn) {
      // The password has already changed, so a failed notice must not read as a failed reset.
      await ctx.runMutation(internal.emails.send.passwordWasReset, { user_id: signedIn.userId })
        .catch((err: unknown) => console.error("password reset notice was not scheduled", err));
    }
    return signedIn;
  };
  return config;
}

/**
 * The same config with GitHub's profile sealing the token before it leaves the
 * callback. Around the finished provider, whose profile Convex Auth awaits:
 * createAuthConfig spreads what our mapping returns and takes no promise.
 */
function sealingGithubToken<C extends { providers: any[] }>(config: C): C {
  const provider = config.providers.find((p) => (p.options?.id ?? p.id) === "github");
  const github = provider.options ?? provider;
  const profileOf = github.profile;
  github.profile = async (...args: unknown[]) => {
    const { github_access_token, github_scopes, ...row } = await profileOf(...args);
    // With the key service away the token is left out and the person still
    // signs in: a feature that needs it offers the connect step.
    const token = github_access_token && (await sealToken(null, github_access_token, githubUserPlace(row.github_id)).catch(() => null));
    return token ? { ...row, github_access_token: token, github_scopes } : row;
  };
  return config;
}

/** Drops the library's count of failed sign-ins for one account. */
async function forgetFailedSignIns(ctx: any, accountId: string, provider: string): Promise<void> {
  const account = await ctx.db.query("authAccounts").withIndex("providerAndAccountId", (q: any) => q.eq("provider", provider).eq("providerAccountId", accountId)).unique();
  if (!account) return;
  for (const row of await ctx.db.query("authRateLimits").withIndex("identifier", (q: any) => q.eq("identifier", account._id)).collect()) await ctx.db.delete(row._id);
}

const authConfig = codecastAuthConfig();
const library = convexAuth(authConfig);
export const { auth, signOut, isAuthenticated } = library;
const libraryStore = (library.store as any)._handler;
const librarySignIn = (library.signIn as any)._handler;

/**
 * The library's own mutation, with what makes its refresh tokens a secret
 * (lib/refreshSecrets.ts) around it. The library calls it by name, always from
 * an action, so tokens go back with the person and session they are for and
 * the action signs them (lib/signInTokens.ts).
 */
export const store = internalMutationGeneric({
  // The library's validator is not exported. Only our own code reaches this.
  args: { args: v.any() },
  handler: async (ctx: any, { args }): Promise<any> => {
    if (args.type === "refreshSession" && !(await admitRefreshToken(ctx, args.refreshToken))) {
      console.warn("[auth] a refresh token that was not handed out, or no longer counts, was refused");
      return null;
    }
    // The sessions this call may end.
    const sessions: Id<"authSessions">[] = [];
    const current = await getAuthSessionId(ctx);
    if (current) sessions.push(current as Id<"authSessions">);
    if (args.type === "refreshSession") sessions.push(args.refreshToken.split("|")[1]);
    if (args.type === "invalidateSessions") {
      for (const s of await ctx.db.query("authSessions").withIndex("userId", (q: any) => q.eq("userId", args.userId)).collect()) sessions.push(s._id);
    }
    const result = await libraryStore(ctx, { args });
    // These two refuse before the password is hashed: hash it anyway, so how long the answer takes says nothing of the account.
    if (args.type === "retrieveAccountWithCredentials" && args.account.secret !== undefined && (result === "InvalidAccountId" || result === "TooManyFailedAttempts")) {
      await (authConfig.providers as any[]).find((p) => p.options?.id === "password").options.crypto.hashSecret(args.account.secret);
    }
    // Only a completed reset changes a password. The failed tries before it were against the old one.
    if (args.type === "modifyAccount") await forgetFailedSignIns(ctx, args.account.id, args.provider);
    await forgetEndedSessions(ctx, sessions);
    const tokens: StoredTokens | null | undefined = args.type === "refreshSession" ? result : result?.tokens;
    if (!tokens?.refreshToken) return result;
    const session = await ctx.db.get(tokens.refreshToken.split("|")[1]);
    const made: StoredTokens = { token: tokens.token, refreshToken: await withSecret(ctx, tokens.refreshToken), subject: `${session.userId}|${session._id}`,
      ...(session.made_by ? { tool: session.made_by.kind, ends_at: session.expirationTime } : {}),
    };
    return args.type === "refreshSession" ? made : { ...result, tokens: made };
  },
});

const SIGN_IN_REFUSALS = ["InvalidAccountId", "InvalidSecret", "TooManyFailedAttempts"];

/** The library's sign-in, answering alike for an address with an account and one without, so nobody can ask who has one. */
async function signInAlike(ctx: any, args: any): Promise<any> {
  const flow = args.provider === "password" ? args.params?.flow : undefined;
  if (flow === "reset") {
    // Answered before the address is looked up or mail is sent: neither the answer nor its timing depends on them.
    await ctx.scheduler.runAfter(0, internal.auth.startReset, { email: String(args.params.email ?? "") });
    return { tokens: null };
  }
  try {
    return await librarySignIn(ctx, args);
  } catch (error) {
    if (flow === "signIn" && SIGN_IN_REFUSALS.includes((error as Error | null)?.message ?? "")) throw new ConvexError("Invalid credentials");
    throw error;
  }
}

/** Mails the reset link, when the address has an account. Mail that fails is an error of this job, where it is seen. */
export const startReset = internalActionGeneric({
  args: { email: v.string() },
  handler: async (ctx, { email }): Promise<null> => {
    try {
      await librarySignIn(ctx, { provider: "password", params: { email, flow: "reset" } });
    } catch (error) {
      if ((error as Error | null)?.message !== "InvalidAccountId") throw error;
    }
    return null;
  },
});

/** Signing in and refreshing: the library's action, with the token signed at the end. */
export const signIn = actionGeneric({
  args: {
    provider: v.optional(v.string()),
    params: v.optional(v.any()),
    verifier: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    calledBy: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<any> => {
    const refreshing = args.provider === undefined && !!args.refreshToken;
    // Only a request accepted by the provider can spend a signature.
    const result = await signInAlike(ctx, args);
    try {
      return result.tokens ? { ...result, tokens: await finishTokens(result.tokens as StoredTokens) } : result;
    } catch (error) {
      if (!(error instanceof KeyServiceError)) throw error;
      // The client reads `tokens` off this answer. Off null that is a TypeError,
      // which every client since November 2026 takes for a lost connection: it
      // keeps both tokens and asks again later (patches/convex-auth-refresh-keep.mjs).
      // Any other answer, or an error of ours, would sign the person out.
      if (refreshing) return null;
      // At this point the provider has committed the change and spent any code.
      if (args.provider === "password") {
        switch (args.params?.flow) {
          case "reset-verification": throw new ConvexError(PASSWORD_CHANGED);
          case "email-verification": throw new ConvexError(EMAIL_VERIFIED);
          case "signUp": throw new ConvexError(ACCOUNT_CREATED);
        }
      }
      throw new ConvexError(SIGN_IN_UNAVAILABLE);
    }
  },
}) as unknown as typeof library.signIn;

/** The public keys of the sign-in tokens the key service signs. */
export const signInKeys = httpActionGeneric(async () =>
  new Response(signInKeySet(), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=15, stale-while-revalidate=15, stale-if-error=86400" } }));

/** The optional sign-in providers this deployment offers, for the sign-in
 *  buttons. Public and unauthenticated: it names configuration, not users. */
export const signInProviders = query({
  args: {},
  handler: async (): Promise<{ google: boolean }> => ({ google: googleSignInConfigured() }),
});
