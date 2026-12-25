// A run's call to one of codecast's /cli routes.
import { cliFetch } from "../cliHttp.js";
import { serverErrorLine } from "../serverError.js";
import type { RunOptions } from "./runner.js";

// One POST to a /cli route with the run's token; null on any failure so the runner degrades instead of throwing
// mid-graph, and `failed` hears why in the server's own sentence. Through cliFetch, so a write that lost a race on every
// server retry (nothing applied) is sent again with backoff, whatever the route: at fifty runs a station's spawn lost
// to other stations' writes and failed its node on the first 500 (2026-10-23).
export async function cliCall(options: RunOptions, route: string, body: Record<string, any>, failed?: (why: string) => void): Promise<any | null> {
  if (!options.convexSiteUrl || !options.apiToken) return null;
  try {
    const resp = await cliFetch(`${options.convexSiteUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: options.apiToken, ...body }),
    });
    const data = await resp.json().catch(() => null) as any;
    if (resp.ok && !data?.error) return data;
    failed?.(serverErrorLine(String(data?.error ?? data?.code ?? `HTTP ${resp.status}`)));
  } catch (err) {
    failed?.(err instanceof Error ? err.message : String(err));
  }
  return null;
}
