// The daemon's repo icon report is an ACTION on the server (it stores the PNG as an
// object): calling it as a mutation answers "could not find public function", which
// the reporter takes for an older server and goes quiet for an hour.

import { describe, expect, test } from "bun:test";
import { SyncService } from "./syncService.js";

const ARGS = { repo_key: "github.com/acme/x", hash: "0123456789abcdef", png: "AAAA" };

function service(action: (name: string, args: unknown) => Promise<unknown>) {
  const sync = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
  const calls: string[] = [];
  const refuse = (kind: string) => () => { throw new Error(`reportRepoIcon went out as a ${kind}`); };
  (sync as any).client = {
    action: (name: string, args: unknown) => (calls.push(name), action(name, args)),
    mutation: refuse("mutation"),
    query: refuse("query"),
  };
  return { sync, calls };
}

describe("SyncService.reportRepoIcon", () => {
  test("calls the action with the api token and returns the server's answer", async () => {
    let sent: unknown;
    const s = service(async (_n, args) => ((sent = structuredClone(args)), { stored: true }));
    expect(await s.sync.reportRepoIcon(ARGS)).toEqual({ stored: true });
    expect(s.calls).toEqual(["projects:reportRepoIcon"]);
    expect(sent).toEqual({ api_token: "t", ...ARGS });
    // The key, the hash and the image are all that goes out: no remote of the checkout rides along.
    expect(Object.keys(sent as object).sort()).toEqual(["api_token", "hash", "png", "repo_key"]);
  });

  test("a server that lacks the function rejects with its message, which parks the reporter", async () => {
    const s = service(async () => { throw new Error("Could not find public function for 'projects:reportRepoIcon'"); });
    await expect(s.sync.reportRepoIcon(ARGS)).rejects.toThrow(/could not find public function/i);
  });
});
