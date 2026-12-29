// A commit naming a task that lands on its repository's default branch stamps
// the task's landed commit (lib/taskLanded), which the line reads as the fix's
// merge (ct-57458 reached Union's main as a commit, no pull request). A push
// to any other branch stamps nothing, and an older commit never replaces a newer one.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { changeStands } from "./lib/unlandedChange";

setDefaultTimeout(60_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./changes.ts": () => import("./changes"),
  "./changesSchedule.ts": () => import("./changesSchedule"),
  "./githubWebhooks.ts": () => import("./githubWebhooks"),
  "./teamFeatures.ts": () => import("./teamFeatures"),
};

const REPO = "acme/app";
const NOW = Date.parse("2026-10-13T12:00:00Z");

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    const task = await ctx.db.insert("tasks", {
      short_id: "ct-57458", title: "Intro email", status: "in_review", team_id: team, created_by: ana, created_at: NOW, updated_at: NOW,
    } as any);
    return { team, task, ana };
  });
  let n = 0;
  const push = async (branch: string, sha: string, at: number, message = "fix(broker): intro email says which side offers what (ct-57458)") => {
    const payload = {
      ref: `refs/heads/${branch}`, after: sha, pusher: { name: "ana" },
      repository: { full_name: REPO, default_branch: "main" },
      commits: [{ id: sha, message, timestamp: new Date(at).toISOString(), author: { name: "Ana", email: "a@acme.dev", username: "ana" }, modified: ["x.ts"], distinct: true }],
    };
    const event_id = await t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${n++}`, event_type: "push", payload: JSON.stringify(payload), processed: false, created_at: at,
    } as any));
    await t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
  };
  const mergePr = async (base: string, sha: string, pr: { head_ref?: string; title?: string; body?: string; task_ids?: []; github_pr_id?: number; number?: number } = {}, merged = true, at = NOW) => {
    const event_id = await t.run(async (ctx) => {
      await ctx.db.insert("pull_requests", {
        team_id: ids.team, github_pr_id: 9, repository: REPO, number: 4, title: "Intro email", body: "", state: "open", author_github_username: "ana",
        head_ref: "codecast/change-ct-57458", base_ref: base, head_sha: "h1", linked_session_ids: [], task_ids: [ids.task], created_at: NOW, updated_at: NOW, ...pr,
      } as any);
      return ctx.db.insert("github_webhook_events", {
        delivery_id: `d-${n++}`, event_type: "pull_request", processed: false, created_at: NOW,
        payload: JSON.stringify({ action: "closed", repository: { full_name: REPO, default_branch: "main" }, pull_request: { id: pr.github_pr_id ?? 9, merged, merge_commit_sha: sha, merged_at: merged ? new Date(at).toISOString() : null, closed_at: new Date(at).toISOString() } }),
      } as any);
    });
    await t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
  };
  const landed = () => t.run(async (ctx) => (await ctx.db.get(ids.task))?.landed ?? null);
  return { t, ids, push, mergePr, landed };
}

describe("a task's landed commit", () => {
  test("a push to the default branch stamps it; a branch push does not", async () => {
    const s = await setup();
    await s.push("codecast/line-ct-57458", "b1", NOW + 1000);
    expect(await s.landed()).toBeNull();
    await s.push("main", "m1", NOW + 2000);
    expect(await s.landed()).toEqual({ sha: "m1", at: NOW + 2000, url: `https://github.com/${REPO}/commit/m1`, repository: REPO, branch: "main", own_at: NOW + 2000 });
  });

  test("a pull request merged into the default branch stamps it, though its squash names no task; one merged elsewhere does not", async () => {
    const s = await setup();
    await s.mergePr("main", "m3");
    expect(await s.landed()).toMatchObject({ sha: "m3", repository: REPO, branch: "main" });
    const citing = await setup();
    await citing.mergePr("main", "m5", { head_ref: "feat/other", title: "Other work (ct-57458)", body: "After ct-57458.\n\nTask: ct-57458" });
    expect(await citing.landed()).toBeNull();
    const stacked = await setup();
    await stacked.mergePr("codecast/other", "m4");
    expect(await stacked.landed()).toBeNull();
  });

  test("a branch's commit fast-forwarded onto the default branch stamps its task, though its message names none", async () => {
    const s = await setup();
    await s.push("codecast/change-ct-57458", "f1", NOW + 1000, "Say which side offers what");
    expect(await s.landed()).toBeNull();
    await s.push("main", "f1", NOW + 2000, "Say which side offers what");
    expect(await s.landed()).toMatchObject({ sha: "f1", at: NOW + 2000, branch: "main", own_at: NOW + 2000 });
  });

  // Union's landing step writes the line in a paragraph of its own, above the trailers, one per task a batch carries.
  test("a landing's Line task line names whose change it carries, wherever it stands; a mention does not", async () => {
    const landing = (...lines: string[]) => ["Intro email says which side offers what", "- the first line names both sides\n- a held need keeps its own words", ...lines, "Requested-by: Ana\nCodecast-Session: https://codecast.sh/conversation/jx7abc\nLanding-Commit: 100722200b6f"].join("\n\n");
    for (const message of [landing("Line task: ct-57458"), landing("Line task: ct-9\nLine task: ct-57458")]) {
      const s = await setup();
      await s.push("main", "l1", NOW + 1000, message);
      expect(await s.landed()).toMatchObject({ sha: "l1", own_at: NOW + 1000 });
    }
    for (const line of ["Follows ct-57458", "Fix the race (ct-57458)", "Line task: ct-57458 comes next", "See Line task: ct-57458"]) {
      const s = await setup();
      await s.push("main", "l2", NOW + 1000, landing("Line task: ct-9", line));
      expect([line, (await s.landed())?.own_at]).toEqual([line, 0]);
    }
  });

  test("a later commit that only mentions it leaves when its own change landed", async () => {
    const s = await setup();
    await s.push("main", "o1", NOW + 1000, "Say which side offers what\n\nTask: ct-57458");
    await s.push("main", "o2", NOW + 2000, "Clean up after the intro email\n\nFollows ct-57458.");
    expect(await s.landed()).toMatchObject({ sha: "o2", own_at: NOW + 1000 });
    const mentioned = await setup();
    await mentioned.push("main", "o3", NOW + 1000, "Clean up the intro email (ct-57458)\n\nFollows ct-57458, still in review.");
    expect(await mentioned.landed()).toMatchObject({ sha: "o3", own_at: 0 });
  });

  // The run a review was given a session's branch: neither the branch nor its commits need name the task.
  const given = (s: Awaited<ReturnType<typeof setup>>, repository = REPO) => s.t.run(async (ctx) => {
    await ctx.db.insert("workflow_runs", { user_id: s.ids.ana, task_id: s.ids.task, status: "failed", branch: "codecast/session-x", repository, node_statuses: [], created_at: NOW, updated_at: NOW } as any);
  });

  test("a branch its run was given lands it, merged or fast-forwarded, though nothing names the task; another repository's does not", async () => {
    const merged = await setup();
    await given(merged);
    await merged.mergePr("main", "s1", { head_ref: "codecast/session-x", task_ids: [] });
    expect(await merged.landed()).toMatchObject({ sha: "s1", branch: "main" });
    const forwarded = await setup();
    await given(forwarded);
    await forwarded.push("codecast/session-x", "s2", NOW + 1000, "Say which side offers what");
    await forwarded.push("main", "s2", NOW + 2000, "Say which side offers what");
    expect(await forwarded.landed()).toMatchObject({ sha: "s2", own_at: NOW + 2000 });
    const elsewhere = await setup();
    await given(elsewhere, "acme/site");
    await elsewhere.mergePr("main", "s3", { head_ref: "codecast/session-x", task_ids: [] });
    expect(await elsewhere.landed()).toBeNull();
  });

  test("its newest pushed commit rebased by hand lands it, and so does the trailer agents are told to write", async () => {
    const rebased = await setup();
    await rebased.push("codecast/change-ct-57458", "r1", NOW + 1000, "Fix the intro (ct-57458)");
    await rebased.push("main", "r2", NOW + 2000, "Fix the intro (ct-57458)");
    expect(await rebased.landed()).toMatchObject({ sha: "r2", own_at: NOW + 2000 });
    const earlier = await setup();
    await earlier.push("codecast/change-ct-57458", "r3", NOW + 1000, "Fix the intro (ct-57458)");
    await earlier.push("codecast/change-ct-57458", "r4", NOW + 2000, "Fix its second line (ct-57458)");
    await earlier.push("main", "r5", NOW + 3000, "Fix the intro (ct-57458)");
    expect(await earlier.landed()).toMatchObject({ sha: "r5", own_at: 0 });
    const trailer = await setup();
    await trailer.push("main", "r6", NOW + 1000, "Fix the intro\n\nCodecast-Plan: pl-1\nCodecast-Task: ct-57458");
    expect(await trailer.landed()).toMatchObject({ sha: "r6", own_at: NOW + 1000 });
  });

  test("a pull request that only links an approved task stops holding it once merged; the task's own unlanded push still does", async () => {
    for (const [own, status] of [[false, "done"], [true, "in_review"]] as const) {
      const s = await setup();
      if (own) await s.push("codecast/change-ct-57458", "p1", NOW + 1000);
      await s.t.run(async (ctx) => { await ctx.db.patch(s.ids.task, { review_verdict: { verdict: "approve", at: NOW, waits: true } } as any); });
      await s.mergePr("main", "p2", { head_ref: "feat/intro", title: "Fix the intro (ct-57458)" });
      const task: any = await s.t.run(async (ctx) => ctx.db.get(s.ids.task));
      expect([own, task.status, task.landed ?? null]).toEqual([own, status, null]);
    }
  });

  test("a push and a pull request that name another task first are still this task's (ct-117744)", async () => {
    const stands = (s: Awaited<ReturnType<typeof setup>>) => s.t.run(async (ctx) => changeStands(ctx, (await ctx.db.get(s.ids.task))!));
    const other = (s: Awaited<ReturnType<typeof setup>>) => s.t.run(async (ctx) => {
      await ctx.db.insert("tasks", { short_id: "ct-101", title: "First", status: "open", team_id: s.ids.team, created_by: s.ids.ana, created_at: NOW, updated_at: NOW } as any);
    });
    const pushed = await setup();
    await other(pushed);
    await pushed.push("codecast/change-ct-57458", "q1", NOW + 1000, "Say which side offers what\n\nFollows ct-101.");
    expect(await stands(pushed)).toBe("unlanded");
    await pushed.push("main", "q2", NOW + 2000, "Say which side offers what\n\nFollows ct-101, for ct-57458.");
    expect(await stands(pushed)).toBe("landed");
    for (const branch of ["feat/other", "codecast/change-ct-57458"]) {
      const s = await setup();
      await other(s);
      const event_id = await s.t.run(async (ctx) => ctx.db.insert("github_webhook_events", { delivery_id: "o1", event_type: "pull_request", processed: false, created_at: NOW, payload: "{}" } as any));
      await s.t.mutation(internal.githubWebhooks.matchPRToConversation, {
        event_id, repository: REPO, pr_number: 5, head_ref: branch, base_ref: "main", github_pr_id: 11, title: "Intro (ct-101)", body: "With ct-57458.", author_username: "ana", head_sha: "h5", created_at: NOW, updated_at: NOW,
      });
      expect([branch, await stands(s)]).toEqual([branch, "unlanded"]);
    }
  });

  test("a pull request closed unmerged, or merged elsewhere, lets go a task its body cites, never one its title or branch names", async () => {
    for (const [pr, base, merged, status] of [
      [{ head_ref: "feat/other", title: "Other work", body: "After ct-57458." }, "main", false, "done"],
      [{ head_ref: "feat/other", title: "Other work", body: "After ct-57458." }, "stack/base", true, "done"],
      [{ head_ref: "feat/intro", title: "Fix the intro (ct-57458)" }, "main", false, "in_review"],
      [{ head_ref: "codecast/change-ct-57458", title: "Fix the intro" }, "main", false, "in_review"],
    ] as const) {
      const s = await setup();
      await s.t.run(async (ctx) => { await ctx.db.patch(s.ids.task, { review_verdict: { verdict: "approve", at: NOW, waits: true } } as any); });
      await s.mergePr(base, "c2", pr, merged);
      expect([pr, merged, (await s.t.run(async (ctx) => ctx.db.get(s.ids.task)))?.status]).toEqual([pr, merged, status]);
    }
  });

  // Pull requests as GitHub tells them, one delivery at a time and each heard as it happens, over an approved task that waits for its change.
  afterEach(() => void setSystemTime());
  const prs = async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      await ctx.db.patch(s.ids.task, { review_verdict: { verdict: "approve", at: NOW, waits: true } } as any);
      await ctx.db.insert("tasks", { short_id: "ct-101", title: "Other", status: "open", team_id: s.ids.team, created_by: s.ids.ana, created_at: NOW, updated_at: NOW } as any);
    });
    let n = 0;
    const deliver = (action: string, pull_request: object) => s.t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `pr-${n++}`, event_type: "pull_request", action, processed: false, created_at: NOW, payload: JSON.stringify({ action, repository: { full_name: REPO, default_branch: "main" }, pull_request }),
    } as any));
    return {
      open: async (id: number, title: string, body = "", base_ref = "main", head_ref = `feat/${id}`) => {
        setSystemTime(NOW + id * 1000);
        await s.t.mutation(internal.githubWebhooks.matchPRToConversation, {
          event_id: await deliver("opened", {}), repository: REPO, pr_number: id, head_ref, base_ref, github_pr_id: id, title, body, author_username: "ana", head_sha: `h${id}`, created_at: NOW + id * 1000, updated_at: NOW,
        });
      },
      edit: async (id: number, title: string, body: string) => {
        await s.t.mutation(internal.githubWebhooks.processPRMetaEvent, { event_id: await deliver("edited", { id, title, body, head: { ref: `feat/${id}`, sha: `h${id}` }, base: { ref: "main", sha: "b" } }) });
      },
      close: async (id: number, merged: boolean) => {
        const at = new Date(NOW + 60_000 + n * 1000).toISOString();
        setSystemTime(new Date(at));
        await s.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: await deliver("closed", { id, merged, merge_commit_sha: `m${id}`, merged_at: merged ? at : null, closed_at: at }) });
      },
      status: () => s.t.run(async (ctx) => (await ctx.db.get(s.ids.task))?.status),
    };
  };

  test("a pull request that cites a task does not close it over its own abandoned one; the one that replaces it does", async () => {
    for (const merged of [true, false]) for (const base of ["main", "stack/base"]) {
      const p = await prs();
      await p.open(1, "Fix the intro (ct-57458)", "", base);
      await p.close(1, base !== "main");
      await p.open(2, "Other (ct-101)", "Follows ct-57458.");
      await p.close(2, merged);
      expect([base, merged, await p.status()]).toEqual([base, merged, "in_review"]);
      await p.open(3, "Fix the intro again (ct-57458)");
      await p.close(3, true);
      expect([base, merged, await p.status()]).toEqual([base, merged, "done"]);
    }
    // One merged before the abandoned one was opened was an earlier round's.
    const earlier = await prs();
    await earlier.open(1, "Fix the intro (ct-57458)", "Holds ct-101.");
    await earlier.open(2, "Holds it (ct-101)", "After ct-57458.");
    await earlier.close(1, true);
    await earlier.open(200, "Fix it again (ct-57458)");
    await earlier.close(200, false);
    await earlier.close(2, true);
    expect(await earlier.status()).toBe("in_review");
  });

  test("with two pull requests open, the first to land leaves the task held until the second closes", async () => {
    for (const [title, body, head] of [["Web half (ct-57458)", "", "feat/web"], ["Web half", "", "codecast/web-ct-57458"], ["Other (ct-101)", "With ct-57458.", "feat/web"]] as const) for (const merged of [true, false]) {
      const p = await prs();
      await p.open(1, "Backend half (ct-57458)", "", "main", "codecast/change-ct-57458");
      await p.open(2, title, body, "main", head);
      await p.close(1, true);
      expect([title, merged, await p.status()]).toEqual([title, merged, "in_review"]);
      await p.close(2, merged);
      expect([title, merged, await p.status()]).toEqual([title, merged, "done"]);
    }
  });

  test("a pull request edited to stop naming a task lets it go, and one edited to name it holds it", async () => {
    const dropped = await prs();
    await dropped.open(1, "Other (ct-101)", "After ct-57458.");
    await dropped.edit(1, "Other (ct-101)", "");
    expect(await dropped.status()).toBe("done");
    const added = await prs();
    await added.open(1, "Other (ct-101)");
    await added.edit(1, "Other (ct-101)", "After ct-57458.");
    expect(await added.status()).toBe("in_review");
    await added.close(1, true);
    expect(await added.status()).toBe("done");
  });

  // The delivery failed and was sent again days later (githubMissedDeliveries).
  test("a merge heard late does not land what was pushed since, nor replace a newer landing, and the timeline still tells it", async () => {
    const DAY = 86_400_000;
    const approve = (s: Awaited<ReturnType<typeof setup>>) => s.t.run(async (ctx) => { await ctx.db.patch(s.ids.task, { review_verdict: { verdict: "approve", at: NOW + DAY, waits: true } } as any); });
    const task = (s: Awaited<ReturnType<typeof setup>>) => s.t.run(async (ctx) => (await ctx.db.get(s.ids.task))!);
    const second = await setup();
    await second.push("codecast/second-ct-57458", "l1", NOW + DAY);
    await approve(second);
    await second.mergePr("main", "l0", { head_ref: "codecast/first-ct-57458" });
    expect(await task(second)).toMatchObject({ status: "in_review", landed: { sha: "l0", own_at: NOW + 60_000 } });
    // `cast timeline` reads landings on from the newest it has seen, by when we heard.
    expect((await second.landed())!.at).toBeGreaterThan(NOW + DAY);

    const relanded = await setup();
    await relanded.push("main", "l2", NOW + DAY, "Say it again\n\nTask: ct-57458");
    await relanded.mergePr("main", "l0", { head_ref: "codecast/first-ct-57458" });
    expect(await relanded.landed()).toMatchObject({ sha: "l2", at: NOW + DAY, own_at: NOW + DAY });

    // Its own last push was heard later still: the merge carries it.
    const only = await setup();
    await only.push("codecast/first-ct-57458", "h1", NOW + DAY);
    await approve(only);
    await only.mergePr("main", "l0", { head_ref: "codecast/first-ct-57458" });
    expect((await task(only)).status).toBe("done");
  });

  test("two merges of one task heard late leave the newer one on it, whichever is heard first", async () => {
    const DAY = 86_400_000;
    for (const order of [[0, 1], [1, 0]]) {
      const s = await setup();
      for (const [i, day] of order.entries()) {
        setSystemTime(NOW + 3 * DAY + i * 60_000);
        await s.mergePr("main", `m${day}`, { head_ref: `codecast/part-${day}-ct-57458`, github_pr_id: 20 + day, number: 20 + day }, true, NOW + day * DAY);
      }
      const merged = NOW + DAY + 60_000;
      expect(await s.landed()).toMatchObject({ sha: "m1", url: `https://github.com/${REPO}/commit/m1`, at: NOW + 3 * DAY + order.indexOf(1) * 60_000, own_at: merged, landed_at: NOW + DAY });
      // A landing heard as it happens replaces it, and has one time.
      await s.push("main", "m2", NOW + 4 * DAY, "Say it again\n\nTask: ct-57458");
      expect(await s.landed()).toEqual({ sha: "m2", at: NOW + 4 * DAY, url: `https://github.com/${REPO}/commit/m2`, repository: REPO, branch: "main", own_at: NOW + 4 * DAY });
    }
  });

  test("an older landing never replaces a newer one", async () => {
    const s = await setup();
    await s.push("main", "m2", NOW + 5000);
    await s.push("main", "m1", NOW + 3000);
    expect((await s.landed())?.sha).toBe("m2");
  });
});
