import { afterAll, describe, expect, test } from "bun:test";
import { SyncService } from "./syncService.js";

// ct-114576: `git remote get-url origin` returns the URL a checkout was cloned
// with, userinfo included. What the daemon sends about a session is read by
// everyone it is shared with, so every call leaving SyncService carries the
// address without userinfo.

const PART = "q".repeat(24);
const DIRTY = `https://dev:${PART}@github.com/acme/app.git`;
const CLEAN = "https://github.com/acme/app.git";

describe("SyncService sends remotes without userinfo", () => {
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push(JSON.parse(await req.text()));
      return Response.json({ status: "success", value: { updated: true, published: true, checkouts: [] }, logLines: [] });
    },
  });
  afterAll(() => server.stop(true));
  const svc = () => new SyncService({ convexUrl: `http://localhost:${server.port}`, userId: "u", authToken: "t" } as any);
  const lastArgs = () => bodies[bodies.length - 1].args[0];

  test("git state, repo mirror and git activity reports", async () => {
    const s = svc();
    await s.updateGitState({ conversation_id: "c", git_remote_url: DIRTY, git_branch: "main" });
    expect(lastArgs()).toMatchObject({ git_remote_url: CLEAN, git_branch: "main" });
    await s.ingestLocalRepo({ root: "/w/app", repository: "acme/app", remote_url: DIRTY, rows: [] });
    expect(lastArgs().remote_url).toBe(CLEAN);
    await s.recordGitActivity({ root: "/w/app", repository: "acme/app", remote_url: DIRTY, events: [] });
    expect(lastArgs().remote_url).toBe(CLEAN);
  });

  test("lookups by remote and scp-style addresses", async () => {
    const s = svc();
    await s.findLocalCheckouts(DIRTY);
    expect(lastArgs().git_remote_url).toBe(CLEAN);
    await s.updateGitState({ conversation_id: "c", git_remote_url: "git@github.com:acme/app.git" });
    expect(lastArgs().git_remote_url).toBe("git@github.com:acme/app.git");
  });

  test("no request body carries the userinfo", () => {
    expect(JSON.stringify(bodies)).not.toContain(PART);
  });
});
