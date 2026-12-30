// Every place a sealed credential lives, besides Vault values
// (secretCrypto.secretPlace): what it is sealed for (lib/sealed.ts), built
// only from what is known before its row is written. connectionKeyRotation
// walks the same places.
import { githubTokenFor as grantedToken, type GithubTokenHolder, type GithubNeed } from "@codecast/shared/contracts/githubScopes";
import type { Doc } from "../_generated/dataModel";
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

// Internal actions and scheduled jobs take strings, sometimes long after the
// row is gone. Carry the expected place from the row alongside the ciphertext.
// A bare sealed value at a sender means a selector forgot the place.
export const isSealed = (stored: string) => /^[ke]1\.[A-Za-z0-9_-]+\./.test(stored);
export const SELECTED = "selected:";

function select(stored: string, place: Place): string {
  // Never accept an action argument in place of a stored token.
  return isSealed(stored) || stored.startsWith(SELECTED) ? SELECTED + JSON.stringify([place, stored]) : stored;
}

export function githubTokenFor(user: (GithubTokenHolder & { github_id?: string; _id?: unknown }) | null | undefined, need: GithubNeed | "read:user") {
  const token = grantedToken(user, need);
  return token && user ? selectedGithubToken(user, token) : null;
}

export const slackBotToken = (row: Doc<"slack_installations">) => select(row.bot_token, slackBotPlace(row.workspace_id));
export const slackPersonToken = (row: Doc<"slack_user_tokens">) => select(row.token, slackUserPlace(row.workspace_id, row.slack_user_id));
export const slackInstall = (row: Doc<"slack_installations">) => ({ ...row, bot_token: slackBotToken(row) });

export const selectedGithubToken = (user: { github_id?: string; _id?: unknown }, token: string) =>
  select(token, githubUserPlace(String(user.github_id ?? user._id)));
