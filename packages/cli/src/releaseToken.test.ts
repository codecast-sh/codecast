import { apiPost } from "./castApi";
import { expect, test } from "bun:test";
import { printReleaseToken } from "./releaseToken";

const run = async (post: () => Promise<any>, isTTY = false) => {
  const out: string[] = [], err: string[] = [];
  let posts = 0;
  const code = await printReleaseToken("dp-2", async (path, body) => { posts++; expect([path, body]).toEqual(["/cli/deploys/release-token", { deploy: "dp-2" }]); return post(); }, { isTTY, write: (t) => out.push(t) }, (t) => err.push(t));
  return { code, out: out.join(""), err: err.join("\n"), posts };
};

test("a terminal is refused before anything is asked", async () => {
  expect(await run(async () => ({ token: "ghs_x", expires_at: 1 }), true)).toMatchObject({ code: 1, out: "", posts: 0 });
});
test("a refusal, no answer and an answer without a token print nothing to the pipe, and only the refusal exits 3", async () => {
  expect(await run(async () => ({ refused: "dp-2 is not being sent" }))).toMatchObject({ code: 3, out: "", err: "No release token: dp-2 is not being sent" });
  expect(await run(async () => { throw new Error("no such route"); })).toMatchObject({ code: 1, out: "", err: "No release token: no such route" });
  expect(await run(async () => null)).toMatchObject({ code: 1, out: "" });
});
test("a token goes to the pipe alone", async () => {
  const r = await run(async () => ({ token: "ghs_x", expires_at: 5 }));
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(r.out)).toEqual({ token: "ghs_x", expires_at: 5 });
});

test("HTTP authentication and device refusals stop release, while an outage permits fallback", async () => {
  for (const status of [401, 403, 503]) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "denied" }, { status }) });
    try {
      const deps = { getCliEndpoint: () => ({ siteUrl: server.url.origin, apiToken: "fixture" }), detectCurrentSessionId: () => null };
      const result = await run(() => apiPost(deps, "/cli/deploys/release-token", { deploy: "dp-2" }, { exitOnError: false, retries: 0 }));
      expect(result).toMatchObject({ code: status === 503 ? 1 : 3, out: "" });
    } finally {
      server.stop(true);
    }
  }
});
