// Paths http.ts registers for handlers it loads lazily (lib/lazyHttp.ts). They
// live here, with no imports, so registering a route does not load the module
// that answers it. Each handler's module re-exports its own path.
export const CAST_MODEL_PROXY_PATH = "/cli/cast/anthropic";
export const CAST_ENV_PATH = "/cli/cast/env-machine";
export const GOOGLE_CALLBACK_PATH = "/api/webhooks/google-oauth/callback";
export const CONNECTOR_CALLBACK_PATH = "/api/webhooks/oauth-connector/callback";
export const SHARED_CALL_VIDEO_PATH = "/cli/share/call/video";
export const SHARED_CALL_AUDIO_PATH = "/cli/share/call/audio";
export const VAULT_BODY_UPLOAD_PATH = "/cli/vault/upload";
export const INGEST_PREFIXES = ["/api/ingest/", "/cli/ingest/"];
export const REPLAY_SIGN_PREFIXES = ["/cli/ingest/replay-sign/", "/api/ingest/replay-sign/"] as const;
export const REPLAY_CHUNK_PATH = "/cli/replays/chunk";
export const STRIPE_WEBHOOK_PATH = "/api/webhooks/stripe";
