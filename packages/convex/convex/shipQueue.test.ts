// Reading a repository's merge queue (lib/shipQueue.ts): who may, and that a failure never reads as an empty queue.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { readMergeQueue } from "./lib/shipQueue";

const state = JSON.stringify({ v: 1, nonce: "n", entries: [{ task: "ct-1", branch: "b", sha: "s", state: "waiting", place: 1, since: 5, state_at: 5 }], groups: [], landed: [], log: [] });
// The two reads it makes: who may read the repository, and the App's cached token.
const ctx = (access: unknown) => ({
  runQuery: async (ref: any) => (getFunctionName(ref) === "githubApp:getCachedToken" ? { token: "t", expires_at: Date.now() + 3_600_000 } : access),
});
const seen: string[] = [];
const answer = (status: number, body: unknown) => (async (url: string) => { seen.push(url); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
const read = (access: unknown, f: typeof fetch, name = "Acme/App") => readMergeQueue(ctx(access), "u" as any, name, f);
const app = { team_id: "t", installation_id: 1 };

describe("readMergeQueue", () => {
  test("reads the queue's ref in one call", async () => {
    seen.length = 0;
    expect(await read(app, answer(200, { commit: { message: `${state}\n` } }))).toMatchObject({ state: "read", queue: { of: 1, entries: [{ task: "ct-1", since: 5, place: 1 }] } });
    expect(seen).toEqual(["https://api.github.com/repos/acme/app/commits/refs/line/queue/main"]);
  });
  test("a viewer without the repository never reaches GitHub", async () => {
    seen.length = 0;
    // No access lasts, so it is told apart from a read that failed this time.
    expect((await read(null, answer(200, {}))).state).toBe("no_access");
    expect((await read({ team_id: "t" }, answer(200, {}))).state).toBe("no_access");
    expect((await read(app, answer(200, {}), "a/b/../c")).state).toBe("no_access");
    expect(seen).toEqual([]);
  });
  test("only GitHub's own word that the ref is absent is no queue", async () => {
    expect((await read(app, answer(422, { message: "No commit found for SHA: refs/line/queue/main" }))).state).toBe("none");
    for (const f of [answer(422, { message: "Validation Failed" }), answer(404, {}), answer(403, {}), answer(500, {}), answer(200, { commit: { message: "{}" } }), answer(200, {}), (async () => { throw new Error("down"); }) as unknown as typeof fetch]) expect((await read(app, f)).state).toBe("unread");
  });
});
