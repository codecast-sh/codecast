// Every place a sealed credential lives, besides Vault values
// (secretCrypto.secretPlace): what it is sealed for (lib/sealed.ts), built
// only from what is known before its row is written. connectionKeyRotation
// walks the same places.
import type { Place } from "./sealed";

type Holder = { team_id?: unknown; scope_user_id?: unknown };
export type ConnectionField = "access_token_enc" | "refresh_token_enc" | "endpoint_enc";

/** An app connection: one row per provider and workspace. */
export const connectionPlace = (provider: string, of: Holder, field: ConnectionField): Place => ({
  scope: of.team_id ? `team:${String(of.team_id)}` : `user:${String(of.scope_user_id)}`, table: "app_installations", row: provider, field,
});

/** A connected Google account: one row per person and address. */
export const googlePlace = (userId: unknown, email: string, field: "access_token_enc" | "refresh_token_enc"): Place => ({ scope: `user:${String(userId)}`, table: "google_installations", row: email, field });

/** An issue source's webhook secret. */
export const webhookSecretPlace = (sourceId: string): Place => ({ scope: `source:${sourceId}`, table: "issue_sync_sources", row: sourceId, field: "webhook_secret_enc" });

/** A mod's secret, by its name. */
export const modSecretPlace = (modId: string, name: string): Place => ({ scope: `mod:${modId}`, table: "mod_secrets", row: name, field: "value_enc" });

/** A Slack workspace's app token, and a person's own token there. */
export const slackBotPlace = (workspaceId: string): Place => ({ scope: `slack:${workspaceId}`, table: "slack_installations", row: workspaceId, field: "bot_token" });
export const slackUserPlace = (workspaceId: string, slackUserId: string): Place => ({ scope: `slack:${workspaceId}`, table: "slack_user_tokens", row: slackUserId, field: "token" });

/** The GitHub App's cached token for an installation, or for one repository of it. */
export const githubInstallationPlace = (installationId: number, repository?: string): Place => ({ scope: `github:${installationId}`, table: "github_installation_tokens", row: repository ?? "*", field: "token" });

/** A person's GitHub token: by their GitHub id, which a first sign-in knows before the user row exists. */
export const githubUserPlace = (githubId: string): Place => ({ scope: `github-user:${githubId}`, table: "users", row: githubId, field: "github_access_token" });
