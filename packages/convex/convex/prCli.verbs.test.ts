// The verbs that change a pull request on GitHub share one shape: resolve the
// caller and the pull request, pick a token, make one call, answer in GitHub's
// words when it refuses. The web page and `cast pr` both call these.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { autoMerge, close, draft, edit, merge, mergeAccess, reopen, reviewers, review, updateBranch } from "./prCli";

/** `barred`: why the change behind the pull request may not land (changeMerges.ts). */
function harness(actor: any, answer: any = {}, installed = true, barred: string | null = null) {
  const calls: Array<{ name: string; args: any }> = [];
  const asked: Array<{ name: string; args: any }> = [];
  const ctx = {
    async runQuery(ref: any, args: any) {
      const name = getFunctionName(ref);
      if (name === "changeMerges:mayMerge") { asked.push({ name, args }); return barred; }
      if (name === "prShepherd:getPR") return { _id: actor.pr.id, team_id: "team_1", repository: actor.pr.repository };
      if (name === "githubApp:getInstallationForRepoInTeam") return installed ? { installation_id: 7 } : null;
      if (name === "githubApp:getCachedToken") return { token: "app_tok", expires_at: Date.now() + 3_600_000 };
      return actor;
    },
    async runMutation(ref: any, args: any) {
      const name = getFunctionName(ref);
      if (!name.startsWith("changeMerges:")) return expect(name).toBe("pull_requests:setGithubAppAccess");
      asked.push({ name, args });
      return name === "changeMerges:askMerge" ? { refused: barred, mark: barred ? null : { run_id: "run_1", at: 5 } } : null;
    },
    async runAction(ref: any, args: any) {
      const name = getFunctionName(ref);
      calls.push({ name, args });
      if (name.includes("pullRequestMergeability") && typeof answer !== "function") {
        return { id: "PR_node", merge_state: "CLEAN", can_bypass: false, head_sha: "abc" };
      }
      if (typeof answer === "function") return answer(name, args);
      return answer;
    },
  } as any;
  return { ctx, calls, asked };
}

const openPr = { id: "pr_1", repository: "codecast-sh/codecast", number: 12, state: "open", head_ref: "feature" };
const withToken = { user_id: "u1", github_token: "user_tok", github_username: "ashot", pr: openPr };
const withoutToken = { user_id: "u1", github_token: null, github_username: null, pr: openPr };

describe("pull request verbs", () => {
  test("reopen refuses an open pull request before touching GitHub", async () => {
    const { ctx, calls } = harness(withToken);
    const out = await (reopen as any)._handler(ctx, { number: 12 });
    expect(out.error).toMatch(/is open, not closed/);
    expect(calls).toEqual([]);
  });

  test("reopen acts as the person when they hold a token", async () => {
    const { ctx, calls } = harness({ ...withToken, pr: { ...openPr, state: "closed" } }, { state: "open" });
    const out = await (reopen as any)._handler(ctx, { number: 12 });
    expect(out).toMatchObject({ repository: "codecast-sh/codecast", number: 12, state: "open", as: "ashot" });
    expect(calls[0].name).toContain("reopenPullRequest");
    expect(calls[0].args.github_access_token).toBe("user_tok");
  });

  test("draft falls back to the app's token when the person has none", async () => {
    const { ctx, calls } = harness(withoutToken, { draft: true });
    const out = await (draft as any)._handler(ctx, { number: 12, draft: true });
    expect(out).toMatchObject({ draft: true, as: "the codecast app" });
    const call = calls.find((c) => c.name.includes("setPullRequestDraft"))!;
    expect(call.args).toMatchObject({ draft: true, github_access_token: "app_tok" });
  });

  test("reviewers passes both lists through", async () => {
    const { ctx, calls } = harness(withToken, { requested_reviewers: ["sam"] });
    const out = await (reviewers as any)._handler(ctx, { number: 12, add: ["sam"], remove: ["ada"] });
    expect(out.requested_reviewers).toEqual(["sam"]);
    expect(calls[0].args).toMatchObject({ add: ["sam"], remove: ["ada"] });
  });

  test("edit works on a closed pull request too", async () => {
    const { ctx } = harness({ ...withToken, pr: { ...openPr, state: "closed" } }, { title: "New", body: "" });
    const out = await (edit as any)._handler(ctx, { number: 12, title: "New" });
    expect(out.title).toBe("New");
  });

  test("GitHub's refusal comes back in its own words", async () => {
    const { ctx } = harness(withToken, () => { throw new Error("Uncaught Error: Pull Request is not mergeable\n    at handler"); });
    const out = await (merge as any)._handler(ctx, { number: 12 });
    expect(out).toEqual({ error: "Pull Request is not mergeable" });
  });

  test("merge, auto-merge and update branch carry the head the person looked at", async () => {
    const { ctx, calls } = harness(withToken, { merged: true, auto_merge: true });
    await (merge as any)._handler(ctx, { number: 12, method: "rebase", expected_head_sha: "abc" });
    await (autoMerge as any)._handler(ctx, { number: 12, enabled: true, expected_head_sha: "abc" });
    await (autoMerge as any)._handler(ctx, { number: 12, enabled: false, expected_head_sha: "abc" });
    await (updateBranch as any)._handler(ctx, { number: 12, expected_head_sha: "abc" });
    expect(calls.map((c) => c.name.split(":")[1])).toEqual(["pullRequestMergeability", "mergePullRequest", "setAutoMerge", "setAutoMerge", "updatePullRequestBranch"]);
    expect(calls[1].args).toMatchObject({ method: "rebase", expected_head_sha: "abc" });
    expect(calls[1].args.bypass_node_id).toBeUndefined();
    expect(calls[2].args).toMatchObject({ enabled: true, expected_head_sha: "abc" });
    // Turning auto-merge off needs no guard: it can only make the branch safer.
    expect(calls[3].args.expected_head_sha).toBeUndefined();
    expect(calls[4].args).toMatchObject({ expected_head_sha: "abc", github_access_token: "user_tok" });
  });

  test("a change that may not land is neither merged nor set to merge itself, in the words that say why", async () => {
    const { ctx, calls } = harness(withToken, { merged: true, auto_merge: true }, true, "chg-4 was dropped");
    expect(await (merge as any)._handler(ctx, { number: 12 })).toEqual({ error: "not merged: chg-4 was dropped" });
    expect(await (autoMerge as any)._handler(ctx, { number: 12, enabled: true })).toEqual({ error: "auto-merge stays off: chg-4 was dropped" });
    expect(calls.map((c) => c.name.split(":")[1])).toEqual(["pullRequestMergeability"]);
    // Turning it off is never held up.
    expect(await (autoMerge as any)._handler(ctx, { number: 12, enabled: false })).toMatchObject({ auto_merge: true });
  });

  test("the head that was asked about is the head that merges, and a merge that fails takes its mark back", async () => {
    const at = { repository: "codecast-sh/codecast", pr_number: 12, head_sha: "abc", pressed: true };
    const good = harness(withToken, { merged: true });
    await (merge as any)._handler(good.ctx, { number: 12 });
    expect(good.asked).toEqual([{ name: "changeMerges:askMerge", args: at }]);
    expect(good.calls.at(-1)!.args.expected_head_sha).toBe("abc");
    const bad = harness(withToken, (name: string) => {
      if (name.includes("pullRequestMergeability")) return { id: "PR_node", merge_state: "CLEAN", can_bypass: false, head_sha: "abc" };
      throw new Error("Head branch was modified");
    });
    expect(await (merge as any)._handler(bad.ctx, { number: 12 })).toEqual({ error: "Head branch was modified" });
    expect(bad.asked).toEqual([{ name: "changeMerges:askMerge", args: at }, { name: "changeMerges:takeMergeBack", args: { run_id: "run_1", at: 5 } }]);
  });

  test("a token's merge is no person's own press: it is held to what people answered on the card", async () => {
    const { ctx, asked } = harness(withToken, { merged: true });
    await (merge as any)._handler(ctx, { number: 12, api_token: "tok" });
    expect(asked[0]!.args.pressed).toBe(false);
  });

  describe("a merge branch protection holds", () => {
    const held = (canBypass: boolean, state = "BLOCKED") => (name: string) =>
      name.includes("pullRequestMergeability")
        ? { id: "PR_node", merge_state: state, can_bypass: canBypass, head_sha: "abc" }
        : { merged: true, sha: "m1", branch_deleted: false };

    test("is refused without the ask, even for someone who may bypass, and names --admin", async () => {
      const { ctx, calls } = harness(withToken, held(true));
      const out = await (merge as any)._handler(ctx, { number: 12 });
      expect(out.error).toMatch(/Branch protection holds codecast-sh\/codecast#12: required reviews or checks/);
      expect(out.error).toMatch(/ashot may bypass it: cast pr merge --admin/);
      expect(calls.some((c) => c.name.includes("mergePullRequest"))).toBe(false);
    });

    test("is refused with the ask when GitHub does not let this identity bypass", async () => {
      const { ctx, calls } = harness(withoutToken, held(false, "BEHIND"));
      const out = await (merge as any)._handler(ctx, { number: 12, bypass: true });
      expect(out.error).toMatch(/up to date with the base first\. It cannot be bypassed as the codecast app/);
      expect(calls.some((c) => c.name.includes("mergePullRequest"))).toBe(false);
    });

    test("bypasses as the person when they ask and GitHub allows it", async () => {
      const { ctx, calls } = harness(withToken, held(true));
      const out = await (merge as any)._handler(ctx, { number: 12, bypass: true, expected_head_sha: "abc" });
      expect(out).toMatchObject({ merged: true, bypassed: true, as: "ashot" });
      const call = calls.find((c) => c.name.includes("mergePullRequest"))!;
      expect(call.args).toMatchObject({ bypass_node_id: "PR_node", github_access_token: "user_tok", expected_head_sha: "abc" });
    });

    test("never bypasses as the app, even where GitHub lets the app", async () => {
      const { ctx, calls } = harness(withoutToken, held(true));
      const out = await (merge as any)._handler(ctx, { number: 12, bypass: true, expected_head_sha: "abc" });
      expect(out.error).toMatch(/It cannot be bypassed as the codecast app/);
      expect(calls.some((c) => c.name.includes("mergePullRequest"))).toBe(false);
      expect(await (mergeAccess as any)._handler(ctx, { number: 12 })).toMatchObject({ held: true, can_bypass: false, as: "the codecast app" });
    });

    test("the app merges only on a state known to be free, and only the head it was read on", async () => {
      for (const state of ["UNKNOWN", "DIRTY", "DRAFT"]) {
        const { ctx, calls } = harness(withoutToken, held(true, state));
        expect((await (merge as any)._handler(ctx, { number: 12 })).error).toMatch(state === "UNKNOWN" ? /try again in a moment/ : /cannot merge now/);
        expect(calls.some((c) => c.name.includes("mergePullRequest"))).toBe(false);
      }
      for (const state of ["CLEAN", "UNSTABLE", "HAS_HOOKS"]) {
        const { ctx, calls } = harness(withoutToken, held(false, state));
        expect(await (merge as any)._handler(ctx, { number: 12 })).toMatchObject({ merged: true, as: "the codecast app" });
        expect(calls.find((c) => c.name.includes("mergePullRequest"))!.args.expected_head_sha).toBe("abc");
      }
      // A person's own merge still goes to GitHub, which answers for them.
      const own = harness(withToken, held(false, "UNKNOWN"));
      expect(await (merge as any)._handler(own.ctx, { number: 12 })).toMatchObject({ merged: true, as: "ashot" });
    });

    test("mergeAccess reports the hold and the right to bypass", async () => {
      const { ctx } = harness(withToken, held(true));
      const out = await (mergeAccess as any)._handler(ctx, { number: 12 });
      expect(out).toMatchObject({ merge_state: "BLOCKED", held: true, can_bypass: true, as: "ashot" });
    });
  });

  test("merge refuses a pull request that is not open before touching GitHub", async () => {
    const { ctx, calls } = harness({ ...withToken, pr: { ...openPr, state: "merged" } });
    expect((await (merge as any)._handler(ctx, { number: 12 })).error).toMatch(/is merged, not open/);
    expect((await (updateBranch as any)._handler(ctx, { number: 12 })).error).toMatch(/is merged, not open/);
    expect(calls).toEqual([]);
  });

  test("a review must go out as the person, never as the app", async () => {
    const { ctx, calls } = harness(withoutToken);
    const out = await (review as any)._handler(ctx, { number: 12, event: "APPROVE" });
    expect(out.error).toMatch(/own GitHub account/);
    expect(calls).toEqual([]);
  });

  test("close answers the caller's identity and no pull request matches without one", async () => {
    const { ctx } = harness(null);
    const out = await (close as any)._handler(ctx, { number: 99 });
    expect(out.error).toMatch(/No pull request matched/);
  });

  test("with no token and no installation, a profile-only person is told to allow repo access", async () => {
    const { ctx } = harness({ ...withoutToken, github_gap: "connect" }, {}, false);
    const out = await (merge as any)._handler(ctx, { number: 12 });
    expect(out.error).toBe("No GitHub token to act with, and the repository has no codecast installation. Allow repo access in Settings > Accounts.");
    expect(out.github_gap).toBe("connect");
  });

  test("with no token and no GitHub link, the person is told to connect GitHub", async () => {
    const { ctx } = harness({ ...withoutToken, github_gap: "link" }, {}, false);
    const out = await (merge as any)._handler(ctx, { number: 12 });
    expect(out.error).toBe("No GitHub token to act with, and the repository has no codecast installation. Connect GitHub in Settings > Accounts.");
    expect(out.github_gap).toBe("link");
  });
});
