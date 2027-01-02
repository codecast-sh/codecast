import { describe, expect, test } from "bun:test";
import { classifyFailure, lookAt, lookOnce, lookQuery, retryAfter, PAGE, PROBLEM_TEXT } from "./watchedPr.js";
import { T0, answer, comment, fakeGh, iso, lineComment, pullRequest, rate, review } from "./watchedPr.testkit.js";

const deps = (run: any) => ({ run, now: () => T0 });
const target = (n: number, since = 0) => ({ repository: "acme/widgets", number: n, since });
const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ data: { rateLimit: { remaining: 4000, resetAt: iso(40) }, ...(data as object) } }), stderr: "" });

describe("the request", () => {
  test("many pull requests are one request, and gh gets the query on stdin and nothing in its arguments", async () => {
    process.env.GH_TOKEN = "fake-token-for-the-test";
    const gh = fakeGh(answer([pullRequest(), pullRequest(), pullRequest()]));
    await lookAt([target(1), target(2), target(3)], deps(gh.run));
    delete process.env.GH_TOKEN;
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].args).toEqual(["api", "graphql", "--input", "-"]);
    const sent = JSON.parse(gh.calls[0].stdin);
    expect(sent.query).toContain("p2: repository");
    expect(sent.variables).toMatchObject({ o0: "acme", r1: "widgets", n2: 3 });
    expect(gh.calls[0].stdin).not.toContain("fake-token-for-the-test");
  });

  test("the owner and name are variables, never spliced into the query", () => {
    const { query, variables } = lookQuery([{ repository: "a\" b/c", number: 1, since: 0 }]);
    expect(query).not.toContain("a\"");
    expect(variables.o0).toBe("a\" b");
  });
});

describe("what it reads", () => {
  test("the pull request, its checks and every kind of note", async () => {
    const pr = pullRequest({
      reviewDecision: "CHANGES_REQUESTED", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY",
      comments: { pageInfo: { hasPreviousPage: false }, nodes: [comment(1, -30, { lastEditedAt: iso(-20) })] },
      reviews: { pageInfo: { hasPreviousPage: false }, nodes: [
        review(5, -10, { state: "CHANGES_REQUESTED", body: "no", comments: { pageInfo: { hasNextPage: false }, nodes: [lineComment(6, -10, { replyTo: { databaseId: 4 } })] } }),
        review(7, -5, { state: "PENDING" }),
      ] },
    });
    const { looks } = await lookAt([target(1)], deps(fakeGh(answer([pr])).run));
    const look = looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    expect(look.read).toMatchObject({ title: "Add the thing", state: "open", mergeable: false, mergeable_state: "dirty", review_decision: "changes_requested", author_login: "cy", author_id: "13", head_sha: "abc123" });
    expect(look.read.checks).toEqual([expect.objectContaining({ name: "build", status: "completed", conclusion: "success", external_id: "99" })]);
    expect(look.notes.map((n) => [n.kind, n.github_id])).toEqual([["comment", 1], ["review", 5], ["line", 6]]);
    expect(look.notes[0]).toMatchObject({ edited_at: T0 - 20 * 60_000, author_login: "ada", author_id: "11", author_type: "User", author_association: "MEMBER" });
    expect(look.notes[1]).toMatchObject({ review_state: "changes_requested", body: "no" });
    expect(look.notes[2]).toMatchObject({ file_path: "src/a.ts", line_number: 7, in_reply_to_id: 4 });
    expect(look.notes.some((n) => n.github_id === 7)).toBe(false);
  });

  test("a line comment is as old as the review that published it, a long text is cut, and the look says whose gh it is", async () => {
    const pr = pullRequest({ reviews: { pageInfo: { hasPreviousPage: false }, nodes: [
      review(5, -10, { comments: { pageInfo: { hasNextPage: false }, nodes: [lineComment(6, -90, { publishedAt: iso(-10), body: "x".repeat(70_000) })] } }),
    ] } });
    const raw = answer([pr]);
    const parsed = JSON.parse(raw.stdout);
    parsed.data.viewer = { login: "nia", databaseId: 77 };
    const look = (await lookAt([target(1)], deps(fakeGh({ ...raw, stdout: JSON.stringify(parsed) }).run))).looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    const line = look.notes.find((n) => n.kind === "line")!;
    expect(line.created_at).toBe(T0 - 10 * 60_000);
    expect(line.body).toHaveLength(2000);
    expect(look.read).toMatchObject({ reader_login: "nia", reader_id: "77" });
  });

  test("a merged pull request, a bot author and a status that is still pending", async () => {
    const pr = pullRequest({
      state: "MERGED", merged: true,
      comments: { pageInfo: { hasPreviousPage: false }, nodes: [comment(2, -1, { author: { login: "ci-bot", __typename: "Bot", databaseId: 5 } })] },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: "StatusContext", context: "lint", state: "PENDING", targetUrl: null, createdAt: iso(-1) }] } } } }] },
    });
    const look = (await lookAt([target(1)], deps(fakeGh(answer([pr])).run))).looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    expect(look.read.state).toBe("merged");
    expect(look.notes[0].author_type).toBe("Bot");
    expect(look.read.checks).toEqual([expect.objectContaining({ name: "lint", status: "in_progress" })]);
  });
});

describe("the checks of a pull request", () => {
  const run = (i: number, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name: `job ${i}`, status, conclusion, detailsUrl: null, startedAt: iso(-5), completedAt: iso(-3), databaseId: i });
  const withRollup = (nodes: unknown[], state: string, hasNextPage = false) => pullRequest({ commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { pageInfo: { hasNextPage }, nodes } } } }] } });
  const checksOf = async (pr: ReturnType<typeof pullRequest>) => {
    const look = (await lookAt([target(1)], deps(fakeGh(answer([pr])).run))).looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    return look.read.checks!;
  };

  test("reads a hundred, and the failing one at place 90 is kept, first, when only forty are stored", async () => {
    const nodes = Array.from({ length: 100 }, (_, i) => run(i, "COMPLETED", i === 90 ? "FAILURE" : "SUCCESS"));
    nodes[70] = run(70, "IN_PROGRESS", null);
    expect(lookQuery([target(1)]).query).toMatch(/contexts\(first: 100\)/);
    const checks = await checksOf(withRollup(nodes, "FAILURE"));
    expect(checks).toHaveLength(PAGE.checks);
    expect(checks[0]).toMatchObject({ name: "job 90", conclusion: "failure" });
    expect(checks[1]).toMatchObject({ name: "job 70", status: "in_progress" });
  });

  test("with more checks than one page, a whole that GitHub says is failing or pending is never green", async () => {
    const green = Array.from({ length: 100 }, (_, i) => run(i, "COMPLETED", "SUCCESS"));
    expect(await checksOf(withRollup(green, "FAILURE", true))).toEqual(expect.arrayContaining([expect.objectContaining({ name: "other checks", status: "completed", conclusion: "failure" })]));
    expect(await checksOf(withRollup(green, "PENDING", true))).toEqual(expect.arrayContaining([expect.objectContaining({ name: "other checks", status: "in_progress" })]));
    expect((await checksOf(withRollup(green, "SUCCESS", true))).some((c) => c.name === "other checks")).toBe(false);
    // When the list itself says so, nothing is added.
    const failing = [run(1, "COMPLETED", "FAILURE")];
    expect((await checksOf(withRollup(failing, "FAILURE"))).map((c) => c.name)).toEqual(["job 1"]);
  });

  test("a look a minute later reads the same: neither the stand-in nor a queued check is stamped with the time of the look", async () => {
    const queued = { ...run(1, "QUEUED", null), startedAt: null, completedAt: null };
    for (const pr of [withRollup([run(2, "COMPLETED", "SUCCESS")], "FAILURE", true), withRollup([queued], "PENDING")]) {
      const at = async (now: number) => (await lookAt([target(1)], { ...deps(fakeGh(answer([pr])).run), now: () => now })).looks.get(0);
      expect(await at(T0 + 60_000)).toEqual(await at(T0));
    }
  });

  test("with every check read, a cancelled one is not turned into a failure by GitHub's own word for the whole", async () => {
    const checks = await checksOf(withRollup([run(1, "COMPLETED", "SUCCESS"), run(2, "COMPLETED", "CANCELLED")], "FAILURE"));
    expect(checks.map((c) => c.name).sort()).toEqual(["job 1", "job 2"]);
  });
});

describe("paging", () => {
  const page = (ids: number[], minutes: number[], more: boolean) => ({
    pageInfo: { hasPreviousPage: more, startCursor: more ? "cursor" : null },
    nodes: ids.map((id, i) => comment(id, minutes[i])),
  });

  test("more new comments than a page are read back until the page reaches what the server holds", async () => {
    const first = pullRequest({ comments: page([3, 4], [-10, -9], true) });
    const gh = fakeGh(
      answer([first]),
      reply({ p0: { pullRequest: { comments: page([1, 2], [-30, -20], true) } } }),
      reply({ p0: { pullRequest: { comments: page([0], [-100], false) } } }),
    );
    const look = (await lookAt([target(1, T0 - 60 * 60_000)], deps(gh.run))).looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    // The second page still ends after `since`, so a third is read: it reaches back past it, and the paging stops.
    expect(gh.calls).toHaveLength(3);
    expect(JSON.parse(gh.calls[1].stdin).variables.c0).toBe("cursor");
    expect(look.notes.map((n) => n.github_id)).toEqual([0, 1, 2, 3, 4]);
    expect(look.truncated).toBe(false);
  });

  test("when the extra pages run out the report says it is truncated", async () => {
    const gh = fakeGh(
      answer([pullRequest({ comments: page([10], [-400], true) })]),
      reply({ p0: { pullRequest: { comments: page([9], [-500], true) } } }),
    );
    const look = (await lookAt([target(1, T0 - 24 * 60 * 60_000)], deps(gh.run))).looks.get(0)!;
    if (!look.ok) throw new Error("expected a look");
    expect(gh.calls).toHaveLength(1 + PAGE.extraPages);
    expect(look.truncated).toBe(true);
  });

  test("a quiet pull request needs no second request", async () => {
    const gh = fakeGh(answer([pullRequest({ comments: page([1], [-500], true) })]));
    await lookAt([target(1, T0 - 10 * 60_000)], deps(gh.run));
    expect(gh.calls).toHaveLength(1);
  });

  test("line comments past the first thirty of a review mark it truncated", async () => {
    const pr = pullRequest({ reviews: { pageInfo: { hasPreviousPage: false }, nodes: [review(5, -1, { comments: { pageInfo: { hasNextPage: true }, nodes: [] } })] } });
    const look = (await lookAt([target(1)], deps(fakeGh(answer([pr])).run))).looks.get(0)!;
    expect(look.ok && look.truncated).toBe(true);
  });
});

describe("when gh cannot", () => {
  const failed = (stderr: string, code = 1) => ({ code, stdout: "", stderr });

  test("it says which of the four it is", () => {
    expect(classifyFailure(failed("To get started with GitHub CLI, please run:  gh auth login"))).toBe("signed_out");
    expect(classifyFailure(failed("gh: command not found", 127))).toBe("signed_out");
    expect(classifyFailure(failed("HTTP 401: Bad credentials"))).toBe("signed_out");
    expect(classifyFailure(failed("HTTP 403: Resource protected by organization SAML enforcement"))).toBe("no_access");
    expect(classifyFailure(failed("HTTP 403: API rate limit exceeded"))).toBe("rate_limited");
    expect(classifyFailure(failed("HTTP 404: Not Found"))).toBe("not_found");
    expect(classifyFailure(failed("dial tcp: i/o timeout"))).toBeNull();
  });

  test("a repository GitHub cannot resolve is no access (a private one answers as a missing one), a pull request it cannot resolve is not found", async () => {
    const repo = { type: "NOT_FOUND", message: "Could not resolve to a Repository with the name 'acme/private'.", path: ["p1"] };
    const pull = { type: "NOT_FOUND", message: "Could not resolve to a PullRequest with the number of 9.", path: ["p1", "pullRequest"] };
    expect(classifyFailure(failed(""), [repo])).toBe("no_access");
    expect(classifyFailure(failed(""), [pull])).toBe("not_found");
    const gh = fakeGh({ code: 1, stdout: JSON.stringify({ data: { rateLimit: rate, p0: { pullRequest: pullRequest() }, p1: null }, errors: [repo] }), stderr: "" });
    expect((await lookAt([target(1), target(2)], deps(gh.run))).looks.get(1)).toEqual({ ok: false, problem: "no_access" });
    // With no error to read, an empty repository is one it cannot open, and a repository with no such pull request is gone.
    const bare = { code: 0, stdout: JSON.stringify({ data: { rateLimit: rate, p0: null, p1: { pullRequest: null } } }), stderr: "" };
    const { looks } = await lookAt([target(1), target(2)], deps(fakeGh(bare).run));
    expect(looks.get(0)).toEqual({ ok: false, problem: "no_access" });
    expect(looks.get(1)).toEqual({ ok: false, problem: "not_found" });
  });

  test("what the person reads for no access covers a mistyped name too", () => {
    expect(PROBLEM_TEXT.no_access).toMatch(/name/);
    expect(PROBLEM_TEXT.no_access).toMatch(/account/);
  });

  test("one pull request that is gone does not stop the others", async () => {
    const gh = fakeGh(answer([pullRequest(), null], [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest", path: ["p1", "pullRequest"] }]));
    const { looks } = await lookAt([target(1), target(2)], deps(gh.run));
    expect(looks.get(0)?.ok).toBe(true);
    expect(looks.get(1)).toEqual({ ok: false, problem: "not_found" });
  });

  test("a signed out gh puts the problem on every pull request", async () => {
    const { looks } = await lookAt([target(1), target(2)], deps(fakeGh(failed("gh auth login")).run));
    expect([...looks.values()]).toEqual([{ ok: false, problem: "signed_out" }, { ok: false, problem: "signed_out" }]);
  });

  test("a rate limit answer is waited out until GitHub's own time", async () => {
    const out = await lookAt([target(1)], deps(fakeGh(failed("HTTP 403: API rate limit exceeded")).run));
    expect(out.rateLimited).toBe(T0 + 15 * 60_000);
    expect(retryAfter(failed("retry-after: 90"), T0)).toBe(T0 + 90_000);
    expect(retryAfter(failed(""), T0, iso(20))).toBe(T0 + 20 * 60_000);
  });

  test("a nearly spent budget stops the machine before GitHub does", async () => {
    const low = answer([pullRequest()]);
    low.stdout = low.stdout.replace('"remaining":4900', '"remaining":10');
    const out = await lookAt([target(1)], deps(fakeGh(low).run));
    expect(out.rateLimited).toBeGreaterThan(T0);
    expect(out.looks.size).toBe(0);
  });

  test("a blip is neither: no look, no problem", async () => {
    const { looks, rateLimited } = await lookAt([target(1)], deps(fakeGh(failed("i/o timeout")).run));
    expect(looks.size).toBe(0);
    expect(rateLimited).toBeUndefined();
  });

  test("lookOnce names the problem for the command", async () => {
    expect(await lookOnce("acme/widgets", 1, deps(fakeGh(failed("gh auth login")).run))).toEqual({ problem: "signed_out" });
    expect(await lookOnce("acme/widgets", 1, deps(fakeGh(failed("API rate limit exceeded")).run))).toEqual({ problem: "rate_limited" });
  });
});
