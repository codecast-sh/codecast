// Finding a change before making one, its task, and a person's Drop (docs/architecture/changes.md CH6 to CH8).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";

const resolve = (w: World, args: { source: "session" | "branch" | "pr" | "checkout" | "named" } & Record<string, unknown>, who: string = w.ann) =>
  w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(who), repository: REPO, ...args } as any);
const refused = (p: Promise<unknown>) => p.then(() => "went through", (e) => (e.data?.message ?? String(e)) as string);
const land = (w: World, id: string) => w.run((db) => db.patch(id, { landed_at: 5, landed_sha: "a".repeat(40) }));
const drop = (w: World, change: string, who: string = w.ann, note?: string) => w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(who), change, ...(note ? { note } : {}) });
/** A run of it that is over: from here on it has its branch. */
const started = (w: World, change_id: string) => w.flowRun(w.ann, { change_id, status: "failed" });
const count = (w: World) => w.run(async (db) => (await db.query("code_changes").collect()).length);

describe("finding before making", () => {
  test("a session's edits make a change, and its next start finds it, under the title it was made with", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const first = await resolve(w, { source: "session", conversation_id: s, writers: [{ session: s, paths: ["src/a.ts", "src/b.ts"] }] });
    expect(first).toMatchObject({ short_id: "chg-1", made: true, landed: false, workspace: w.teamKey, task_id: null, branch: null });
    const row = await w.row(first.change_id);
    expect(row).toMatchObject({ title: "Edits to a.ts and 1 more", title_source: "files", repository: REPO, writer_conversation_id: s });
    expect(row.started_at).toBeUndefined();
    const again = await resolve(w, { source: "session", conversation_id: s, writers: [{ session: s, paths: ["src/b.ts", "src/c.ts"] }] });
    expect(again).toMatchObject({ change_id: first.change_id, made: false });
    expect((await w.row(first.change_id)).title).toBe("Edits to a.ts and 1 more");
    const [writer] = await w.run((db) => db.query("code_change_writers").collect());
    expect(writer).toMatchObject({ paths: ["src/a.ts", "src/b.ts", "src/c.ts"], path_count: 3, workspace: w.teamKey });
  });

  test("a title and a summary the next start brings are the caller's word for it", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const base = { source: "session" as const, conversation_id: s, writers: [{ session: s, paths: ["a.ts"] }] };
    const { change_id } = await resolve(w, base);
    await resolve(w, { ...base, title: "Say it plainly", summary: "Why it stopped." });
    expect(await w.row(change_id)).toMatchObject({ title: "Say it plainly", title_source: "writer", summary: "Why it stopped." });
  });

  test("once it has landed, the session's next edits are another change of the same task", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), task = await w.task(w.ann);
    const named = { source: "session" as const, conversation_id: s, task_id: await w.ref(task), task_named: true };
    const first = await resolve(w, named);
    await land(w, first.change_id);
    const second = await resolve(w, named);
    expect(second.made).toBe(true);
    const listed = async () => (await w.as(w.bob).query(api.codeChanges.forTask, { task: await w.ref(task) })).map((c) => c.short_id);
    expect(await listed()).toEqual([]); // reserved: in no list yet
    for (const id of [first, second]) await w.run((db) => db.patch(id.change_id, { started_at: 5 }));
    expect(await listed()).toEqual(["chg-2", "chg-1"]);
  });

  test("a session that goes on to another task does not take over a change of the first, and with no task it has to pick", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), a = await w.task(w.ann), b = await w.task(w.ann);
    const start = async (task?: any) => resolve(w, { source: "session", conversation_id: s, ...(task ? { task_id: await w.ref(task) } : {}) });
    const first = await start(a);
    expect(first.task_id).toBe(a);
    expect((await start(b)).change_id).not.toBe(first.change_id);
    expect((await start(a)).change_id).toBe(first.change_id);
    expect(await refused(start())).toContain("This session has 2 open changes: chg-2, chg-1. Name one with --change");
  });

  test("the same files in a change that is shipping are refused by name, and other files start another", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const first = await resolve(w, { source: "session", conversation_id: s, writers: [{ session: s, paths: ["src/a.ts"] }] });
    await w.flowRun(w.ann, { change_id: first.change_id });
    expect(await refused(resolve(w, { source: "session", conversation_id: s, writers: [{ session: s, paths: ["src/a.ts", "src/z.ts"] }] }))).toContain("chg-1 is already shipping src/a.ts");
    expect(await resolve(w, { source: "session", conversation_id: s, writers: [{ session: s, paths: ["src/z.ts"] }] })).toMatchObject({ made: true, short_id: "chg-2" });
  });

  test("a start or a live change that does not say all its files is refused, since they may be the same", async () => {
    const w = await makeWorld();
    const shipping = async (paths?: string[]) => {
      const s = await w.session(w.ann);
      const { change_id } = await resolve(w, { source: "session", conversation_id: s, ...(paths ? { writers: [{ session: s, paths }] } : {}) });
      await w.flowRun(w.ann, { change_id });
      return (more?: string[]) => refused(resolve(w, { source: "session", conversation_id: s, ...(more ? { writers: [{ session: s, paths: more }] } : {}) }));
    };
    const unsaid = await shipping();
    expect(await unsaid()).toContain("chg-1 is already shipping this session's edits, and not all of its files are known");
    expect(await unsaid(["z.ts"])).toContain("not all of its files are known");
    expect(await (await shipping(["u.ts"]))()).toContain("not all of its files are known");
    // A list cut at what a row stores: the file past the cut is in none of what can be compared.
    expect(await (await shipping(Array.from({ length: 201 }, (_, i) => `f${i}.ts`)))(["f200.ts"])).toContain("not all of its files are known");
    expect(await count(w)).toBe(3);
  });

  test("the repository's real default branch is no change's key either", async () => {
    const w = await makeWorld();
    const a = await w.session(w.ann), b = await w.session(w.bob);
    const develop = { source: "branch" as const, branch: "develop" };
    const checkout = (user_id: any, team_id: any, default_branch: string) => w.run((db) => db.insert("repo_sources", { user_id, team_id, repository: REPO, root: "/work/app", default_branch, enabled: true, last_synced_at: 1, created_at: 1, updated_at: 1 }));
    // Known from what the caller's checkout says, or from one a teammate publishes. Another team's word counts for nothing here.
    expect(await refused(resolve(w, { ...develop, conversation_id: a, default_branch: "develop" }))).toContain("develop is the default branch");
    await checkout(w.eve, w.other, "feature");
    expect((await resolve(w, { source: "branch", branch: "feature", conversation_id: a })).branch).toBe("feature");
    await checkout(w.ann, w.team, "develop");
    for (const [who, s] of [[w.ann, a], [w.bob, b]] as const) expect(await refused(resolve(w, { ...develop, conversation_id: s }, who))).toContain("develop is the default branch");
    expect((await resolve(w, { source: "named", title: "x", project_path: "/work/app", branch: "develop" })).branch).toBeNull();
  });

  test("a branch finds its open change, whoever asks, and once that landed the name is free", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), other = await w.session(w.bob);
    const start = (branch: string, who = w.ann, conversation_id = s) => resolve(w, { source: "branch", branch, conversation_id }, who);
    const first = await start("fix-login");
    // Made and not started, and then started: found the same.
    expect((await start("refs/heads/fix-login", w.bob, other)).change_id).toBe(first.change_id);
    await started(w, first.change_id);
    expect((await start("fix-login", w.bob, other)).change_id).toBe(first.change_id);
    for (const branch of ["main", "master", "HEAD"]) expect(await refused(start(branch))).toContain("default branch");
    await land(w, first.change_id);
    expect(await start("fix-login")).toMatchObject({ made: true, branch: "fix-login" });
  });

  test("a branch another workspace's change has is refused without saying whose, and a change made by name is refused a taken one", async () => {
    const w = await makeWorld();
    const { change_id } = await resolve(w, { source: "branch", branch: "one", conversation_id: await w.session(w.ann, { is_private: true, team_visibility: undefined }) });
    await started(w, change_id);
    expect((await w.row(change_id)).workspace).toBe(`user:${w.ann}`);
    const said = await refused(resolve(w, { source: "branch", branch: "one", conversation_id: await w.session(w.bob) }, w.bob));
    expect(said).toBe("The branch one is taken by another change. Ship from another branch: git switch -c <new-name>");
    const byHand = () => refused(resolve(w, { source: "named", title: "x", project_path: "/work/app", branch: "one" }));
    expect(await byHand()).toContain("The branch one is taken by chg-1");
    await land(w, change_id);
    expect(await byHand()).toBe("went through");
  });

  test("a pull request finds the change on its head branch, and one that has ended starts nothing", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const onBranch = await resolve(w, { source: "branch", branch: "feature-7", conversation_id: s });
    const pr = await w.pull(7);
    const byNumber = (n: number) => resolve(w, { source: "pr", pr_number: n, conversation_id: s });
    expect(await byNumber(7)).toMatchObject({ change_id: onBranch.change_id, made: false });
    // Its title was taken when it was made.
    expect((await w.row(onBranch.change_id)).title).toBe("feature-7");
    await w.run((db) => db.patch(pr, { state: "merged" }));
    expect(await refused(byNumber(7))).toBe("Pull request #7 is merged");
    await w.pull(9, { state: "closed" });
    expect(await refused(byNumber(9))).toBe("Pull request #9 is closed");
    // Made from the pull request itself, it has its words and its number.
    await w.pull(10);
    expect(await w.row((await byNumber(10)).change_id)).toMatchObject({ pr_number: 10, branch: "feature-10", title: "Pull 10", title_source: "pull_request", summary: "What it does for people.", started_at: expect.any(Number) });
  });

  test("a fork's branch of the same name is another branch", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const mine = await resolve(w, { source: "branch", branch: "feature-8", conversation_id: s });
    await w.pull(8, { head_repository: "someone/app" });
    const fork = await resolve(w, { source: "pr", pr_number: 8, conversation_id: s });
    expect(fork).toMatchObject({ made: true, branch: "someone:feature-8" });
    expect(fork.change_id).not.toBe(mine.change_id);
  });

  test("a shared checkout finds its open pass by device and folder, whichever session of the workspace ships it, and a private session's pass is its own", async () => {
    const w = await makeWorld();
    const mine = await w.session(w.ann), also = await w.session(w.ann), secret = await w.session(w.ann, { is_private: true, team_visibility: undefined });
    const pass = { source: "checkout" as const, checkout_key: "dev-1:/work/app", project_path: "/work/app", conversation_id: mine, writers: [{ session: mine, paths: ["a", "b"] }, { session: also, paths: ["c"], commit_subject: "Fix c" }] };
    const first = await resolve(w, pass);
    expect(first).toMatchObject({ workspace: w.teamKey, made: true });
    expect((await w.row(first.change_id)).title).toBe("3 changes from app");
    expect((await resolve(w, { ...pass, conversation_id: also })).change_id).toBe(first.change_id);
    expect((await resolve(w, { ...pass, checkout_key: "dev-2:/work/app" })).change_id).not.toBe(first.change_id);
    expect(await resolve(w, { ...pass, conversation_id: secret })).toMatchObject({ workspace: `user:${w.ann}`, made: true });
    // Each session that wrote part of it finds it from its own page.
    await w.run((db) => db.patch(first.change_id, { started_at: 1 }));
    expect((await w.as(w.bob).query(api.codeChanges.forConversation, { conversation_id: also })).map((c) => c._id)).toEqual([first.change_id as any]);
  });

  test("a task alone takes its one open change, and refuses to pick among several", async () => {
    const w = await makeWorld();
    const base = { project_path: "/work/app", task_id: await w.ref(await w.task(w.ann)), task_named: true, source: "named" as const };
    const one = await resolve(w, { ...base, title: "First" });
    expect((await resolve(w, base)).change_id).toBe(one.change_id);
    const two = await resolve(w, { ...base, title: "Second" });
    expect(two.made).toBe(true);
    expect(await refused(resolve(w, base))).toContain("has 2 open changes: chg-2, chg-1");
    await land(w, one.change_id);
    expect((await resolve(w, base)).change_id).toBe(two.change_id);
  });

  test("a branch keeps the head its first start says, and only a whole commit id is one", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const head = async (branch: string, head_sha: string) => (await w.row((await resolve(w, { source: "branch", branch, conversation_id: s, head_sha, title: branch })).change_id)).head_sha;
    expect(await head("one", "a".repeat(40))).toBe("a".repeat(40));
    expect(await head("two", "main")).toBeUndefined();
  });

  test("two at once on one branch, one pull request and one session's edits each make one change", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), b = await w.session(w.bob), edits = await w.session(w.ann);
    await w.pull(3);
    const got = await Promise.all([
      resolve(w, { source: "branch", branch: "race", conversation_id: s }), resolve(w, { source: "branch", branch: "race", conversation_id: b }, w.bob),
      resolve(w, { source: "pr", pr_number: 3, conversation_id: s }), resolve(w, { source: "pr", pr_number: 3, conversation_id: b }, w.bob),
      resolve(w, { source: "session", conversation_id: edits }), resolve(w, { source: "session", conversation_id: edits }),
    ]);
    for (const i of [0, 2, 4]) expect(got[i]!.change_id).toBe(got[i + 1]!.change_id);
    expect(await count(w)).toBe(3);
  });
});

describe("a change that is over", () => {
  test("naming a landed one is answered, and gives it no new code", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const { change_id } = await resolve(w, { source: "session", conversation_id: s });
    await land(w, change_id);
    expect(await resolve(w, { source: "named", change: "chg-1", conversation_id: s })).toMatchObject({ change_id, landed: true, made: false });
    expect(await refused(resolve(w, { source: "session", change: "chg-1", conversation_id: s }))).toContain("chg-1 has landed. Start another change");
    expect(await refused(resolve(w, { source: "named", change: "chg-1", conversation_id: s, writers: [{ session: s, paths: ["a"] }] }))).toContain("has landed");
    expect(await refused(drop(w, "chg-1"))).toBe("chg-1 has landed. Revert it instead");
  });

  test("a dropped one takes its approvals back, and is never found again by its session or its name", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const edits = await resolve(w, { source: "session", conversation_id: s });
    const approval = await w.run((db) => db.insert("change_approvals", { change_id: edits.change_id, repository: REPO, judged_key: "k", user_id: w.ann, source: "ship_press", files: [], created_at: 1 } as any));
    expect(await drop(w, "chg-1", w.ann, "Not needed")).toEqual({ short_id: "chg-1", dropped: true, pull_request: null });
    expect(await drop(w, "chg-1")).toMatchObject({ dropped: false });
    expect(await w.row(edits.change_id)).toMatchObject({ closed_by: w.ann, closed_note: "Not needed", closed_at: expect.any(Number) });
    expect((await w.row(approval)).revoked_at).toBeGreaterThan(0);
    expect(await refused(resolve(w, { source: "named", change: "chg-1", conversation_id: s }))).toContain("was dropped");
    expect((await resolve(w, { source: "session", conversation_id: s })).made).toBe(true);
  });

  test("a dropped one keeps its branch for good, in every workspace, and names its open pull request to close", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    await w.pull(7);
    const pr = { source: "pr" as const, pr_number: 7 }, branch = { source: "branch" as const, branch: "feature-7" };
    const first = await resolve(w, { ...pr, conversation_id: s });
    expect(await drop(w, first.short_id)).toMatchObject({ dropped: true, pull_request: { repository: REPO, number: 7 } });
    for (const by of [pr, branch]) expect(await refused(resolve(w, { ...by, conversation_id: s }))).toBe("feature-7 was chg-1's, which was dropped, so nothing ships from it again. Start from a new branch: git switch -c <new-name>");
    expect(await refused(resolve(w, { ...branch, conversation_id: await w.session(w.eve, { team_id: w.other }) }, w.eve))).toContain("feature-7 was another change's, which was dropped");
    expect(await count(w)).toBe(1);
  });

  test("a Drop stops its live run, and all of it is refused to someone who may not stop that run", async () => {
    const w = await makeWorld();
    const { change_id } = await resolve(w, { source: "session", conversation_id: await w.session(w.ann) });
    const run = await w.flowRun(w.ann, { change_id });
    expect(await refused(drop(w, "chg-1", w.bob))).toContain("not your run");
    expect((await w.row(change_id)).closed_at).toBeUndefined();
    await drop(w, "chg-1");
    expect(await w.row(run)).toMatchObject({ status: "failed", fail_reason: "Cancelled by user (Ann)" });
  });

  test("one whose files a wider change carried to main landed with that one's commit", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const one = await resolve(w, { source: "session", conversation_id: s });
    const wide = await resolve(w, { source: "checkout", checkout_key: "d:/work/app", project_path: "/work/app", conversation_id: s });
    const replaced = () => w.t.mutation(api.codeChanges.replacedFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", by: "chg-2" });
    expect(await replaced()).toEqual({ short_id: "chg-1", landed: false }); // the wider one has not landed
    await land(w, wide.change_id);
    // A teammate reads both and may say nothing of either; and a change that is no checkout's pass carries no other.
    const say = (who: string, change: string, by: string) => refused(w.t.mutation(api.codeChanges.replacedFromCli, { api_token: w.tokenOf(who), change, by }));
    expect(await say(w.bob, "chg-1", "chg-2")).toBe("chg-2 is not a change of your own checkout");
    expect(await say(w.ann, "chg-2", "chg-1")).toBe("chg-1 is not a change of your own checkout");
    expect((await w.row(one.change_id)).landed_at).toBeUndefined();
    expect(await replaced()).toEqual({ short_id: "chg-1", landed: true });
    expect(await w.row(one.change_id)).toMatchObject({ landed_at: 5, landed_sha: "a".repeat(40) });
    expect((await replaced()).landed).toBe(false);
  });
});

describe("a change and its task", () => {
  const link = (w: World, task: string | null) => w.t.mutation(api.codeChanges.linkFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", task });

  test("one task holds two open changes, and one change has one task, which a person may change at any time", async () => {
    const w = await makeWorld();
    const task = await w.task(w.ann), other = await w.task(w.ann), ref = await w.ref(task);
    const start = async (who: string) => resolve(w, { source: "session", conversation_id: await w.session(who), task_id: ref, task_named: true }, who);
    const one = await start(w.ann);
    // The task's one open change is still only reserved, so a teammate's start is another.
    const two = await start(w.bob);
    expect(two.change_id).not.toBe(one.change_id);
    expect([one.task_id, two.task_id]).toEqual([task, task]);
    await w.flowRun(w.ann, { change_id: one.change_id });
    expect(await link(w, await w.ref(other))).toMatchObject({ task_id: other });
    expect((await link(w, null)).task_id).toBeUndefined();
  });

  test("a task of another workspace is refused when linked and when only inherited, and when named is where the change is made", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const own = await w.task(w.ann, { workspace: `user:${w.ann}`, team_id: undefined }), ref = await w.ref(own);
    expect(await refused(resolve(w, { source: "session", conversation_id: s, task_id: ref }))).toBe(`${ref} is read by you alone, and this change would be read by everyone in Acme. Say which you mean: --task ${ref} makes the change where the task is, --task none leaves the task out, and --change chg-N takes a change there is`);
    expect(await count(w)).toBe(0);
    expect(await resolve(w, { source: "session", conversation_id: s })).toMatchObject({ workspace: w.teamKey, task_id: null });
    // Once it has its change, the session's next start is asked nothing.
    expect(await resolve(w, { source: "session", conversation_id: s, task_id: ref })).toMatchObject({ short_id: "chg-1", made: false, task_id: null });
    // A bound task its caller may not read is not spoken of.
    expect(await resolve(w, { source: "session", conversation_id: await w.session(w.bob), task_id: ref }, w.bob)).toMatchObject({ workspace: w.teamKey, task_id: null });
    expect(await refused(link(w, ref))).toContain("another workspace");
    const fresh = await w.session(w.ann);
    expect(await resolve(w, { source: "session", conversation_id: fresh, task_id: ref, task_named: true })).toMatchObject({ workspace: `user:${w.ann}`, task_id: own, made: true });
    // Someone else's task reads as not there.
    expect(await refused(resolve(w, { source: "session", conversation_id: await w.session(w.bob), task_id: ref, task_named: true }, w.bob))).toContain("not found");
  });

  test("a carrier is no change's task", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const { change_id } = await resolve(w, { source: "session", conversation_id: s });
    const carrier = await w.ref(await w.task(w.ann, { carrier_of: change_id }));
    expect(await refused(link(w, carrier))).toContain("only carries a run");
    expect(await resolve(w, { source: "session", conversation_id: s, task_id: carrier })).toMatchObject({ change_id, task_id: null });
  });
});

describe("the switch", () => {
  test("off, nothing is made, by name or otherwise, and what is there is still found", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const had = await resolve(w, { source: "branch", branch: "had", conversation_id: s });
    await w.run(async (db) => { for (const c of await db.query("system_config").collect()) await db.patch(c._id, { value: "off" }); });
    expect(await resolve(w, { source: "branch", branch: "had", conversation_id: s })).toMatchObject({ change_id: had.change_id, made: false });
    const fresh = await w.session(w.ann);
    for (const start of [{ source: "session" as const, conversation_id: fresh }, { source: "named" as const, title: "By hand", project_path: "/work/app" }]) expect(await refused(resolve(w, start))).toBe("Changes are not being recorded yet");
  });

  test("a person who left the session's team, or says nothing of where they are, or names a session not theirs, is refused", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    expect(await refused(resolve(w, { source: "branch", branch: "x" }))).toContain("Say where the change is");
    expect(await refused(resolve(w, { source: "session", conversation_id: await w.session(w.bob) }))).toBe("Session not found");
    await w.run(async (db) => { for (const m of await db.query("team_memberships").collect()) if (m.user_id === w.ann) await db.delete(m._id); });
    expect(await refused(resolve(w, { source: "session", conversation_id: s }))).toContain("You are not in the workspace");
  });
});
