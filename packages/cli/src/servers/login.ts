// Signing this machine in to an extra server: a setup token exchanged for a
// long-lived one (the way `cast login` does for the default server), or the
// browser flow `cast auth` runs. Either way the token goes to that server's
// origin only and is stored in its own servers.json entry, encrypted for this
// machine; config.json and the default server's token are never touched.
//
// The network and the browser are parameters, so tests drive both without a
// server or a socket.

import { noSiteMessage, siteOfServer } from "./site.js";

export type Credentials = { auth_token: string; user_id?: string; team_id?: string };

export type LoginIo = {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; statusText: string; json: () => Promise<any> }>;
  deviceId: () => string | undefined;
  /** The browser flow: returns the minted token and user, or null when it failed or timed out. */
  browser: (opts: { webUrl: string; siteUrl: string }) => Promise<{ apiToken: string; userId?: string } | null>;
};

export class LoginError extends Error {}

type ServerFields = { name: string; url: string; web_url?: string; site_url?: string };

/** The site a sign-in goes to: the server's own, never a guess. */
function siteOf(server: ServerFields): string {
  const site = siteOfServer(server);
  if (!site) throw new LoginError(noSiteMessage(server.name, server.url));
  return site;
}

/** Exchange a setup token (from the server's web app, settings/cli) for this machine's own token. */
export async function loginWithSetupToken(server: ServerFields, setupToken: string, io: LoginIo): Promise<Credentials> {
  const token = setupToken.trim();
  if (!token) throw new LoginError("the setup token is empty");
  const res = await io.fetch(`${siteOf(server)}/cli/exchange-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, device_id: io.deviceId() }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) throw new LoginError(`server ${server.name} (${server.url}) did not accept the setup token: it is invalid or expired.${server.web_url ? ` Generate a new one at ${server.web_url}/settings/cli` : ""}`);
    throw new LoginError(`server ${server.name} (${server.url}) refused the sign-in: ${body?.error || res.statusText}`);
  }
  const result = await res.json();
  if (typeof result?.auth_token !== "string" || !result.auth_token) throw new LoginError(`server ${server.name} (${server.url}) answered without a token`);
  return { auth_token: result.auth_token, user_id: result.user_id, team_id: result.team_id };
}

/** Sign in through the server's web app in a browser. Needs the server's web address. */
export async function loginWithBrowser(server: ServerFields, io: LoginIo): Promise<Credentials> {
  if (!server.web_url) throw new LoginError(`server ${server.name} has no web address to sign in through. Add one with: cast server add ${server.name} ${server.url} --web-url <url>, or sign in with a setup token: cast server login ${server.name} -`);
  const result = await io.browser({ webUrl: server.web_url, siteUrl: siteOf(server) });
  if (!result?.apiToken) throw new LoginError(`signing in to server ${server.name} (${server.url}) failed or timed out`);
  return { auth_token: result.apiToken, user_id: result.userId };
}
