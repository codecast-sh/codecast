import { dohResolver, type FetchLike } from "./guardedFetch";

/** A fake fetch whose DNS-over-HTTPS questions answer one public address, so a test of an outside service sees only the
 *  service's own calls. */
export function withPublicDns(fetchImpl: (url: string, init: RequestInit) => Promise<Response>): FetchLike {
  return async (url, init) => {
    const asked = new URL(url);
    if (asked.pathname !== "/dns-query" && asked.host !== "dns.google") return fetchImpl(url, init);
    const Answer = asked.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34", TTL: 300 }] : [{ type: 28, data: "2606:2800:220:1::1", TTL: 300 }];
    return Response.json({ Status: 0, Answer });
  };
}

/** Answer these host names from the resolver's cache, for a suite whose fakes stand for a service at them. */
export async function knowPublicHosts(...hosts: string[]): Promise<void> {
  const resolve = dohResolver(withPublicDns(async () => new Response(null, { status: 500 })));
  for (const host of hosts) await resolve(host);
}
