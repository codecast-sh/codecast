// Paths http.ts registers for handlers it loads lazily (lib/lazyHttp.ts). They
// live here, with no imports, so registering a route does not load the module
// that answers it.
//
// Most sit under /cli/ or /api/webhooks/ because those prefixes already reach
// the HTTP-actions port through the proxy in front of prod (Caddyfile); a new
// top-level path would need an infra change on every deployment.

/** Pi on a cast machine reaches the model through here (castMachineProxy.ts). */
export const CAST_MODEL_PROXY_PATH = "/cli/cast/anthropic";
export const CAST_ENV_PATH = "/cli/cast/env-machine";
export const GOOGLE_CALLBACK_PATH = "/api/webhooks/google-oauth/callback";
/** The GitHub connect callback: sits under the sign-in callback, and the OAuth app registers it too (lib/githubConnect.ts). */
export const GITHUB_CONNECT_CALLBACK_PATH = "/api/auth/callback/github/connect";
export const CONNECTOR_CALLBACK_PATH = "/api/webhooks/oauth-connector/callback";
/** Where a shared call's video redirect lives (callRecordings.ts). */
export const SHARED_CALL_VIDEO_PATH = "/cli/share/call/video";
/** Where a shared call's audio is served (lib/sharedCallMedia.ts). */
export const SHARED_CALL_AUDIO_PATH = "/cli/share/call/audio";
/** The issuer of the sign-in tokens the key service signs, and its public keys (lib/signInTokens.ts). */
export const signInIssuer = (site: string) => `${site}/sign-in`;
export const SIGN_IN_KEYS_PATH = "/.well-known/sign-in-keys.json";
export const VAULT_BODY_UPLOAD_PATH = "/cli/vault/upload";
export const INGEST_PREFIXES = ["/api/ingest/", "/cli/ingest/"];
/** The path the replay SDK posts sign requests to, on either prefix the proxy forwards. */
export const REPLAY_SIGN_PREFIXES = ["/cli/ingest/replay-sign/", "/api/ingest/replay-sign/"] as const;
/** The path the web player and the CLI read one replay chunk through. */
export const REPLAY_CHUNK_PATH = "/cli/replays/chunk";
/** Where Stripe posts events: `<convex site>/api/webhooks/stripe`. */
export const STRIPE_WEBHOOK_PATH = "/api/webhooks/stripe";
