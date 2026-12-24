import { afterEach, expect, test } from "bun:test";
import { sessionLinkIO } from "./sessionTrailer.js";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";

// The commit hook's lookup of a session's links keeps its raw fetch (and so its
// timing) and names the session it runs for.

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("/cli/session-links names the session the hook runs for", async () => {
  let seen: Headers | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen = new Headers(init?.headers);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const io = await sessionLinkIO({ auth_token: "t", convex_url: "https://x.convex.cloud" });
  await io.fetch("sess-hook");
  expect(seen?.get(CALLER_SESSION_HEADER)).toBe("sess-hook");
  expect(seen?.get("content-type")).toBe("application/json");
});
