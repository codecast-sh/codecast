// The site address a server's token goes to: derived only from `<name>.convex.cloud`, else stored,
// else none, and a token is attached only where its sign-in was recorded for.

import { describe, expect, test } from "bun:test";
import { storedFromBearer } from "../bearerToken.js";
import { serversHarness, ME } from "../test-helpers/serversHarness.js";
import { credsFor, routedSync } from "./boot.js";
import { chooseServer, type ChooseInput } from "./choose.js";
import { releaseLaneClaims, startServerLanes, holdLaneClaim } from "./lanes.js";
import { derivedSiteOf, siteOfServer } from "./site.js";
import { storedToken, type ReadStore } from "./store.js";

const h = serversHarness("servers-site-");
const cloudfront = (token: string) => ({ url: "https://acme.cloudfront.net", auth_token: storedFromBearer(token), token_origin: "https://acme.cloudfront.net", user_id: "u-a" });

describe("the site a deployment's address names", () => {
  test("only a hostname that ends in .convex.cloud has one", () => {
    expect(derivedSiteOf("https://happy-animal-123.convex.cloud")).toBe("https://happy-animal-123.convex.site");
    expect(derivedSiteOf("https://Happy-Animal-123.convex.cloud:8443/")).toBe("https://happy-animal-123.convex.site:8443");
    for (const url of ["https://acme.cloudfront.net", "https://convex.cloud.acme.io", "https://acme.cloud", "https://convex.cloud", "http://acme.convex.cloud", "https://acme.convex.cloud.evil.example", "https://evil.example/x.convex.cloud", "https://a.convex.cloud@evil.example", "not a url", ""]) {
      expect(derivedSiteOf(url), url).toBeUndefined();
    }
  });

  test("a stored site address wins, and is one a token may go to: https, or http on this machine", () => {
    expect(siteOfServer({ url: "https://acme.cloudfront.net", site_url: "https://http.acme.example" })).toBe("https://http.acme.example");
    expect(siteOfServer({ url: "https://acme.cloudfront.net" })).toBeUndefined();
    expect(siteOfServer({ url: "https://acme.convex.cloud", site_url: "http://acme.example" })).toBeUndefined();
    expect(siteOfServer({ url: "http://localhost:3210", site_url: "http://localhost:3211" })).toBe("http://localhost:3211");
  });
});

describe("a token is attached only where its sign-in was recorded for", () => {
  const entry = { url: "https://acme.cloudfront.net", auth_token: storedFromBearer("acme-bearer"), token_origin: "https://acme.cloudfront.net", site_url: "https://http.acme.example", token_site: "https://http.acme.example" };

  test("a site address edited after the sign-in, or added to a sign-in that had none, receives no token", () => {
    expect(storedToken(entry)).toBe("acme-bearer");
    expect(storedToken({ ...entry, site_url: "https://elsewhere.example" })).toBeUndefined();
    expect(storedToken({ ...entry, token_site: undefined })).toBeUndefined();
  });
});

describe("what a lane sends to a server whose address has no site", () => {
  test("a heartbeat, a command answer and a lease release go nowhere, and the log says why", async () => {
    h.boot({ servers: { acme: cloudfront("acme-bearer") }, rules: [{ path_prefix: "/a", server: "acme" }] });
    const routed = routedSync()!;
    routed.ledger.pin("sess-a", "conv-a", "acme");
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    h.seen.length = 0;
    const stop = startServerLanes({
      routed, machine: async () => ({ device_id: "d", boot_id: "b" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token } as any),
      execute: async () => {}, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => h.logs.push(l),
    });
    holdLaneClaim({} as any, "lease-1");
    await new Promise((r) => setTimeout(r, 50));
    await releaseLaneClaims(routed, { deviceId: "d", bootId: "b" });
    stop();
    expect(h.seen.filter((s) => s.text.includes("acme-bearer")).map((s) => s.origin)).toEqual([]);
    expect(h.logs.join("\n")).toContain("server acme (https://acme.cloudfront.net) has no site address");
  });

  test("a conversation on such a server is fetched from nowhere: the call names the fix", async () => {
    h.boot({ servers: { acme: cloudfront("acme-bearer") }, rules: [{ path_prefix: "/a", server: "acme" }] });
    routedSync()!.ledger.pin("sess-a", "conv-a", "acme");
    await expect(credsFor("conv-a", { siteUrl: "https://me.site", apiToken: ME.token })).rejects.toThrow(/server acme .* has no site address.*--site-url/);
  });

  test("a stored site address is used for the heartbeat, and the conversation's own calls", async () => {
    const acme = { ...cloudfront("acme-bearer"), site_url: "https://http.acme.example", token_site: "https://http.acme.example" };
    h.boot({ servers: { acme }, rules: [{ path_prefix: "/a", server: "acme" }] });
    const routed = routedSync()!;
    routed.ledger.pin("sess-a", "conv-a", "acme");
    expect(await credsFor("conv-a", { siteUrl: "https://me.site", apiToken: ME.token })).toEqual({ siteUrl: "https://http.acme.example", apiToken: "acme-bearer" });
    (routed as any).service = () => ({ getSubscriptionClient: () => ({ onUpdate: () => () => {} }) });
    h.seen.length = 0;
    const stop = startServerLanes({
      routed, machine: async () => ({ device_id: "d", boot_id: "b" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token } as any),
      execute: async () => {}, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => h.logs.push(l),
    });
    await new Promise((r) => setTimeout(r, 50));
    stop();
    expect(h.seen.map((s) => `${s.origin}${s.path}`)).toContain("https://http.acme.example/cli/heartbeat");
  });
});

describe("a command run against such a server", () => {
  const store = (url: string, site_url?: string): ReadStore => ({ servers: { acme: { url, auth_token: "enc", ...(site_url ? { site_url } : {}) } }, rules: [{ path_prefix: "/srv/a", server: "acme" }], problems: [] });
  const input = (s: ReadStore): ChooseInput => ({ argv: ["bun", "cast", "feed"], env: {}, cwd: "/srv/a", store: s, defaultUrl: "https://me.example", policyLocked: false, tokenOf: () => "bearer-acme" });

  test("an address with no site, or a site the commands would not derive, is refused with the reason", () => {
    const none = chooseServer(input(store("https://acme.cloudfront.net")));
    expect(none).toMatchObject({ kind: "error" });
    expect((none as { message: string }).message).toContain("has no site address");
    const other = chooseServer(input(store("https://acme.cloudfront.net", "https://http.acme.example")));
    expect((other as { message: string }).message).toContain("https://http.acme.example");
    // `.cloud` in an earlier label: the commands' own replace would reach another host than the stored one.
    expect(chooseServer(input(store("https://my.cloud.convex.cloud"))).kind).toBe("error");
    expect(chooseServer(input(store("https://acme.convex.cloud"))).kind).toBe("select");
  });
});
