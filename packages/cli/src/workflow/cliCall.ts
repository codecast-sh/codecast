// A run's call to one of codecast's /cli routes.
import { isOlderBackendRefusal } from "../castApi.js";
import { cliFetch } from "../cliHttp.js";
import { serverErrorLine } from "../serverError.js";
import type { RunOptions } from "./runner.js";

// One POST to a /cli route with the run's token; null on any failure so the runner degrades instead of throwing
// mid-graph, and `failed` hears why in the server's own sentence. Through cliFetch, so a write that lost a race on every
// server retry (nothing applied) is sent again with backoff, whatever the route: at fifty runs a station's spawn lost
// to other stations' writes and failed its node on the first 500 (2026-10-23).
export async function cliCall(options: RunOptions, route: string, body: Record<string, any>, failed?: (why: string) => void): Promise<any | null> {
  if (!options.convexSiteUrl || !options.apiToken) return null;
  const post = async (sent: Record<string, any>) => {
    const resp = await cliFetch(`${options.convexSiteUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: options.apiToken, ...sent }),
    });
    const data = await resp.json().catch(() => null) as any;
    return { data, ok: resp.ok && !data?.error, status: resp.status };
  };
  try {
    // A run watches the session it writes to, so its message stays there even when a role has moved on to a newer one
    // (sendSessionMessage `exact`). A server older than the word refuses it, and moves no message: sent again without.
    const exact = route === "/cli/messages/send";
    let reply = await post(exact ? { ...body, exact: true } : body);
    if (exact && !reply.ok && isOlderBackendRefusal(reply.data?.error, "exact")) reply = await post(body);
    const { data } = reply;
    if (reply.ok) return data;
    failed?.(serverErrorLine(String(data?.error ?? data?.code ?? `HTTP ${reply.status}`)));
  } catch (err) {
    failed?.(err instanceof Error ? err.message : String(err));
  }
  return null;
}
