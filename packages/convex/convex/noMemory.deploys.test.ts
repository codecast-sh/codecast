import { beforeEach, describe, expect, test } from "bun:test";
import { view } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { NOW, TEAM, TOKEN, WS, REPO, published, pushMain, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// The deploy targets of a team name the session behind each commit by its title, in the queue and in the deploy that
// carried it. An agent is not told the title of a session without memory (the person is), and a session without memory
// is told no title at all.

async function world() {
  const { t, ctx } = await published();
  t.conversations.push({ _id: "conv_quiet", title: "Quiet fix", user_id: "user_me", team_id: TEAM, no_memory: true });
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 10_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "backend", sha: sha(1), repository: REPO, source: "cast ship mark", at: NOW - 9_000 });
  await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"], conv: "conv_quiet" }, { n: 3, files: ["api/c.ts"], conv: "conv_api_work" }], NOW - 5_000);
  const titles = async (hidden: Record<string, boolean>) => {
    const [backend] = (await (view as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "backend", ...hidden })).targets;
    return { queue: backend.queue.groups.map((g: any) => g.session?.title ?? null).sort() };
  };
  const afterDeploy = async (hidden: Record<string, boolean>) => {
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "backend", sha: sha(3), repository: REPO, source: "m", at: NOW - 1_000 });
    const [backend] = (await (view as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "backend", ...hidden })).targets;
    return backend.history[0].sessions.map((s: any) => s.title ?? null).sort();
  };
  return { titles, afterDeploy };
}

describe("the deploy targets name a session behind a commit only where it may be told of", () => {
  test("the queue: the person is told both, an agent is not told the one without memory, a session without memory is told none", async () => {
    const w = await world();
    expect(await w.titles({})).toEqual({ queue: ["Fix the totals", "Quiet fix"] });
    expect(await w.titles({ agent_read: true })).toEqual({ queue: ["Fix the totals", null] });
    expect(await w.titles({ no_memory: true })).toEqual({ queue: [null, null] });
  });

  test("the deploy that carried them: the same", async () => {
    expect(await (await world()).afterDeploy({})).toEqual(["Fix the totals", "Quiet fix"]);
    expect(await (await world()).afterDeploy({ agent_read: true })).toEqual(["Fix the totals", null]);
    expect(await (await world()).afterDeploy({ no_memory: true })).toEqual([null, null]);
  });
});
