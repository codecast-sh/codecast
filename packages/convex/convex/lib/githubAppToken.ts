// How this backend gets a token from its GitHub App: sign the App's JWT, exchange it for an installation token, and
// keep that in github_installation_tokens (githubApp.getCachedToken and cacheToken).
import { internal } from "../_generated/api";
import { parseOwnerRepo } from "@codecast/shared/contracts";
import { GITHUB_API_BASE } from "./githubInstallCallback";
import { openToken, sealToken } from "./sealed";
import { githubInstallationPlace } from "./sealedPlaces";

export type InstallationToken = { token: string; expires_at: number; permissions?: Record<string, string> };

function base64UrlEncode(str: string): string {
  const base64 = btoa(str);
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function signJWT(header: object, payload: object, privateKeyPem: string): Promise<string> {
  const headerEncoded = base64UrlEncode(JSON.stringify(header));
  const payloadEncoded = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerEncoded}.${payloadEncoded}`;

  const pemContents = privateKeyPem
    .replace(/-----BEGIN RSA PRIVATE KEY-----/, "")
    .replace(/-----END RSA PRIVATE KEY-----/, "")
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s/g, "");

  const binaryDer = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    "pkcs8",
    binaryDer,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );

  const signatureBase64 = base64UrlEncode(
    String.fromCharCode(...new Uint8Array(signature))
  );

  return `${signingInput}.${signatureBase64}`;
}

/** The JWT the App signs its own calls with. */
export async function generateAppJWT(): Promise<string> {
  const appId = process.env.GITHUB_APP_ID;
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;

  if (!appId || !privateKey) {
    throw new Error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be set");
  }

  const decodedPrivateKey = atob(privateKey);

  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: "RS256",
    typ: "JWT",
  };
  const payload = {
    iat: now - 60,
    exp: now + 600,
    iss: appId,
  };

  return signJWT(header, payload, decodedPrivateKey);
}

/**
 * The permissions GitHub reported for a minted token, keeping only the entries
 * we can compare. The map decides what the token may do, so a caller that
 * needs a write (pushing a branch from a cloud host) can refuse before git
 * meets a 403 it cannot explain.
 */
function stringPermissions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The repository name GitHub wants in a scoped mint: `name`, never
 * `owner/name`. An installation belongs to one account, so the owner is
 * already decided by installation_id.
 */
export function mintRepositoryName(repository: string | undefined): string | undefined {
  return parseOwnerRepo(repository)?.split("/")[1];
}

// What a token minted for a machine (a cloud host's git credential) may do. Never statuses or checks: codecast's
// `approval` status is posted only from this backend (changeApprovals.ts), so no host can mark its own change
// approved (ct-100350). Push access is contents: write, which GitHub also lets merge a pull request; only a ruleset
// that requires the approval status from this app stops that (ct-98548).
export const HOST_TOKEN_PERMISSIONS = { contents: "write", workflows: "write", pull_requests: "write" } as const;

/**
 * A token for the App's installation, cached until shortly before it expires.
 *
 * A plain function, never an action: an action that runs another keeps its own slot of the backend's action limit
 * while it waits for the second. This was once three actions deep, and one refused key filled every slot (ct-118182).
 *
 * `repository` narrows the token to one repository and to push access, as `owner/name`. Without it the token carries
 * the installation's whole repository selection, which on an organisation install is every repository the org owns.
 * That is right for the server's own work (issue sync walks many repositories), and wrong for a credential handed to a
 * machine: a cloud host asks for the repository git named, so that is all it gets.
 */
export async function getInstallationToken(
  ctx: { runQuery: (ref: any, args: any) => Promise<any>; runMutation: (ref: any, args: any) => Promise<any> },
  args: { installation_id: number; repository?: string },
): Promise<InstallationToken> {
  // Scoped tokens are cached apart from the installation-wide one: same
  // installation, different authority, so they must never answer for each
  // other.
  const repository = parseOwnerRepo(args.repository) ?? undefined;
  const name = mintRepositoryName(args.repository);
  if (args.repository && !name) throw new Error(`Not an owner/name repository: ${args.repository}`);
  const cachedToken = await ctx.runQuery(internal.githubApp.getCachedToken, {
    installation_id: args.installation_id,
    ...(repository ? { repository } : {}),
  });

  // One that does not open is minted again: the cache only saves a request.
  const place = githubInstallationPlace(args.installation_id, repository);
  const held = cachedToken && cachedToken.expires_at > Date.now() + 5 * 60 * 1000 ? await openToken(cachedToken.token, place).catch(() => null) : null;
  if (held) {
    return {
      token: held,
      expires_at: cachedToken.expires_at,
      ...(cachedToken.permissions ? { permissions: cachedToken.permissions } : {}),
    };
  }

  const jwt = await generateAppJWT();

  // GitHub refuses a scoped mint that asks for more than the installation
  // holds (422), so a read-only App cannot yield a token this path would
  // call a push credential. The first ask carries everything a host needs
  // (a push that touches .github/workflows, and gh opening a PR with the
  // same token); an installation that has not accepted those extras still
  // pushes on contents alone.
  const mint = (permissions?: Record<string, string>) =>
    fetch(`${GITHUB_API_BASE}/app/installations/${args.installation_id}/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(name ? { "Content-Type": "application/json" } : {}),
      },
      ...(name ? { body: JSON.stringify({ repositories: [name], permissions }) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  let response = await mint(name ? HOST_TOKEN_PERMISSIONS : undefined);
  if (name && response.status === 422) response = await mint({ contents: "write" });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get installation token: ${response.status} ${errorText}`);
  }

  const data = await response.json();
  const expiresAt = new Date(data.expires_at).getTime();
  const permissions = stringPermissions(data.permissions);

  const sealed = await sealToken(ctx, data.token, place).catch(() => null); // never cached as it is
  if (sealed) await ctx.runMutation(internal.githubApp.cacheToken, {
    installation_id: args.installation_id,
    ...(repository ? { repository } : {}),
    token: sealed,
    expires_at: expiresAt,
    ...(permissions ? { permissions } : {}),
  });

  return { token: data.token, expires_at: expiresAt, ...(permissions ? { permissions } : {}) };
}
