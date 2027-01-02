import { beforeEach, describe, expect, test } from "bun:test";
import { recordDeployMarker } from "./deploys";
import { publish, recordLiveRead } from "./deployTargets";
import { liveReaderUrlRefusal } from "./lib/liveReaderUrl";
import { NOW, REPO, TARGETS, TEAM, TOKEN, WS, ctxFor, published, pushMain, seed, sha, viewOf, takeNow } from "./deployTargets.testkit";

// A target's json live reader (docs/architecture/deploys.md DP11): what it reads is what runs now. Synthetic data only.
beforeEach(takeNow);

describe("recording what a json live reader reads (recordLiveRead)", () => {
  test("a json reader records a deploy when the document names a new commit, once", async () => {
    const { t, ctx } = await published();
    const cli = t.deploy_targets.find((r) => r.name === "cli");
    expect(await (recordLiveRead as any)._handler(ctx, { target_id: cli._id, sha: sha(4), version: "1.2.0" })).toBe("dp-1");
    expect(await (recordLiveRead as any)._handler(ctx, { target_id: cli._id, sha: sha(4), version: "1.2.0" })).toBeNull();
    expect(t.deploys[0]).toMatchObject({ target: "cli", sha: sha(4), version: "1.2.0", source: "live reader" });
  });

  test("a json reader that names an earlier deploy's commit again records it as what runs now", async () => {
    const { t, ctx } = await published();
    const cli = t.deploy_targets.find((r) => r.name === "cli");
    await pushMain(t, ctx, [{ n: 1, files: ["cli/a.ts"] }, { n: 2, files: ["cli/b.ts"] }], NOW - 10_000);
    const read = (n: number) => (recordLiveRead as any)._handler(ctx, { target_id: cli._id, sha: sha(n) });
    const now = async () => { const [v] = await viewOf(ctx, "cli"); return [v.live.short_id, v.live.sha, v.queue.commits]; };
    await read(2);
    await read(1);
    expect(await now()).toEqual(["dp-2", sha(1), 1]);
    expect(await read(2)).toBe("dp-3");
    expect(await now()).toEqual(["dp-3", sha(2), 0]);
  });

  test("while a deploy is still rolling, a machine that answers with the release before it records nothing and puts no commit back", async () => {
    const { t, ctx } = await published();
    const cli = t.deploy_targets.find((r) => r.name === "cli");
    await pushMain(t, ctx, [{ n: 1, files: ["cli/a.ts"] }, { n: 2, files: ["cli/b.ts"] }], NOW - 600_000);
    const live = (n: number, at: number) => recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(n), repository: REPO, source: "codecast", at });
    await live(1, NOW - 500_000);
    await live(2, NOW - 7_000);
    const read = (n: number) => (recordLiveRead as any)._handler(ctx, { target_id: cli._id, sha: sha(n) });
    const now = async () => { const [v] = await viewOf(ctx, "cli"); return [v.live.short_id, v.live.sha, v.queue.commits]; };
    await read(2);
    expect(await read(1)).toBeNull();
    expect(await now()).toEqual(["dp-2", sha(2), 0]);
    // Still named once the rollout is long over: somebody put the earlier release back.
    t.deploys[1].live_at = NOW - 360_000;
    expect(await read(1)).toBe("dp-3");
    expect(await now()).toEqual(["dp-3", sha(1), 1]);
  });
});

describe("a json live reader's url (pollLiveReaders)", () => {
  test("only https to a public host is fetched", () => {
    for (const url of [
      "file:///etc/passwd",
      "ftp://dl.acme.dev/latest.json",
      "not a url",
      "http://localhost:3210/latest.json",
      "http://127.0.0.1/latest.json",
      "http://2130706433/latest.json",
      "http://0.0.0.0/",
      "http://10.1.2.3/latest.json",
      "http://172.16.0.9/x",
      "http://192.168.1.1/x",
      "http://100.64.0.1/x",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/x",
      "http://[fd00::1]/x",
      "http://[fe80::1]/x",
      "http://[::ffff:10.0.0.1]/x",
      "http://convex-backend:3210/x",
      "http://db.internal/x",
      "http://printer.local/x",
      "https://user:pw@dl.acme.dev/latest.json",
      "http://dl.acme.dev/latest.json",
    ]) expect([url, liveReaderUrlRefusal(url) !== null]).toEqual([url, true]);
  });

  test("publish refuses a json reader aimed inside the network, and stores nothing", async () => {
    const t = await seed();
    const inside = { ...TARGETS[2], live: { ...TARGETS[2].live, url: "http://169.254.169.254/latest/meta-data/" } };
    await expect((publish as any)._handler(ctxFor(t), { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [inside] })).rejects.toThrow("must name a public host");
    expect(t.deploy_targets).toEqual([]);
  });

  test("a public release document is still read", () => {
    for (const url of [
      "https://dl.acme.dev/latest.json",
      "https://dl.acme.dev:8443/latest.json",
      "https://8.8.8.8/latest.json",
      "https://172.32.0.1/x",
      "https://[2606:4700::1111]/x",
    ]) expect([url, liveReaderUrlRefusal(url)]).toEqual([url, null]);
  });
});
