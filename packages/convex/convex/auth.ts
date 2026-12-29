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
import { githubUserPlace } from "./lib/sealedPlaces";
import { convexAuth } from "@convex-dev/auth/server";
// The raw builder on purpose: this query reads only the environment, and
// ./functions would put this module, which http.ts and lib/access.ts import,
// on the wrapped builder's import graph.
import { query } from "./_generated/server";
import { createAuthConfig } from "@platform/auth/convex";
import { GITHUB_SIGN_IN_SCOPES, parseGithubScopes } from "@codecast/shared/contracts/githubScopes";
import { internal } from "./_generated/api";
import { advanceCurrentUserViewRevision } from "./principalViewRevisions";
import { settleName } from "./lib/personNaming";
import { deliver } from "./emails/send";
import { passwordReset, verifyEmail } from "./emails/templates";

/** Whether this deployment can run Google sign-in. */
export function googleSignInConfigured(): boolean {
  return !!process.env.AUTH_GOOGLE_ID && !!process.env.AUTH_GOOGLE_SECRET;
}

/** Codecast's auth config. A function so the env gate is testable: it reads
 *  the environment each time it runs (once, at module load, in production). */
export function codecastAuthConfig() {
  return sealingGithubToken(createAuthConfig({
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
            ? passwordReset({ code, email })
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
  }));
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

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth(codecastAuthConfig());

/** The optional sign-in providers this deployment offers, for the sign-in
 *  buttons. Public and unauthenticated: it names configuration, not users. */
export const signInProviders = query({
  args: {},
  handler: async (): Promise<{ google: boolean }> => ({ google: googleSignInConfigured() }),
});
