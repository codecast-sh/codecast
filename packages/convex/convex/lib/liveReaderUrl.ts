import { readJsonLive, type DeployLiveReader } from "@codecast/shared/contracts/deployTargets";
import { guardedFetch, internalHostRefusal, RefusedHostError } from "./guardedFetch";

/**
 * Why the server will not fetch a live reader's url, or null when it may. A
 * member declares the url, and the fetch runs from the backend's own network
 * (a self-hosted one sits beside private services), so only http(s) to a public
 * host name or address is read (lib/guardedFetch's literal-host check). The
 * fetch itself also checks the addresses a name resolves to and every redirect.
 */
export function liveReaderUrlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the live reader url is not a url";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "the live reader url must be http or https";
  if (url.username || url.password) return "the live reader url must not carry credentials";
  return internalHostRefusal(raw) ? "the live reader url must name a public host" : null;
}

/** What a json live reader's document names now. Throws, in words fit for the target's row, when it cannot be read. */
export async function readLiveUrl(live: Extract<DeployLiveReader, { kind: "json" }>) {
  const refusal = liveReaderUrlRefusal(live.url);
  if (refusal) throw new Error(refusal);
  // Every redirect hop, and every address a name resolves to, is checked before it is requested.
  let res: Response;
  try {
    res = await guardedFetch(live.url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) }, { maxRedirects: 5 });
  } catch (err) {
    // A refusal names only the host; any other failure says nothing about what answered inside the network.
    throw err instanceof RefusedHostError ? err : new Error(`${live.url} could not be read`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${live.url} redirected more than 5 times`);
  if (!res.ok) throw new Error(`${live.url} answered ${res.status}`);
  return readJsonLive(live, await res.json());
}
