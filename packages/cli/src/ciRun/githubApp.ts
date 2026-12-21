// A GitHub App installation token for one CI job, minted from the app's private key (which never reaches a job): an
// RS256 JWT the key signs, traded at GitHub for an hour-long token. Never a person's token. The token reaches only the
// repositories and permissions it is asked for: by default the run's own repository, as GitHub's GITHUB_TOKEN does, so
// a job never holds every repository the app is installed on.
import { createSign } from "node:crypto";

/** A JWT the app's key signs (nine minutes long, backdated a minute for clock skew), which GitHub trades for a token. */
export function appJwt(appId: number, privateKeyPem: string, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: appId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKeyPem, "base64url")}`;
}

/** What one token may reach: repository names (no owner) in the installation, and optionally fewer permissions than the app holds. */
export type AppTokenScope = { repositories: string[]; permissions?: Record<string, string> };

export async function mintAppToken(
  app: { id: number; installation: number },
  privateKeyPem: string,
  scope: AppTokenScope,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(`https://api.github.com/app/installations/${app.installation}/access_tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${appJwt(app.id, privateKeyPem)}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    body: JSON.stringify(scope),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`minting the GitHub App's installation token: GitHub answered ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}
