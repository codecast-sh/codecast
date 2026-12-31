// A notice about a code change names it and opens it (docs/architecture/changes.md CH13): a ship, a waiting card and an
// automatic deploy that failed, each with a record of the change, without one, and for a person who may not read it. And
// the lookup a deploy or a commit page asks: which change a commit on main landed as. Real mutations under convex-test.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { hashToken } from "./apiTokens";
import { onDeployStatus } from "./deploys";
import { carrierFor } from "./lib/changeCarrier";
import { changeOfPullFor } from "./lib/changeNotice";
import { noticeCardWaiting } from "./lineNotices";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const api = anyApi as any;
const TOKEN = "n".repeat(64);
const T0 = 1_790_000_000_000;
const REPO = "acme/app";
const sha = (c: string) => c.repeat(40);

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async ({ db }: any) => {
    const owner = await db.insert("users", { name: "Owner", notification_preferences: { task_status_changes: true } });
    const outsider = await db.insert("users", { name: "Outsider" });
    await db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    const workspace = `user:${owner}`;
    const conv = await db.insert("conversations", { user_id: owner, session_id: "s-1", agent_type: "claude_code", status: "active", started_at: T0, updated_at: T0, message_count: 1 });
    const task = await db.insert("tasks", { user_id: owner, workspace, short_id: "ct-1", title: "Checkout throws", status: "in_review", task_type: "task", priority: "medium", source: "signal", assignee: String(outsider), created_at: T0, updated_at: T0 });
    return { owner, outsider, workspace, conv, task };
  });
  const change = (n: number, more: Record<string, unknown> = {}) => t.run(({ db }: any) => db.insert("code_changes", {
    short_id: `chg-${n}`, user_id: ids.owner, workspace: ids.workspace, title: `Say why ${n}`, title_source: "writer", source: "session", repository: REPO, started_at: 1, created_at: n, updated_at: n, ...more,
  }));
  const run = (more: Record<string, unknown> = {}) => t.run(async ({ db }: any) => {
    const node = (node_id: string, i: number) => ({ node_id, status: "completed", outcome: "success", started_at: T0 + i, completed_at: T0 + i + 1 });
    const id = await db.insert("workflow_runs", { user_id: ids.owner, workspace: ids.workspace, task_id: ids.task, workflow_name: "line", status: "running", node_statuses: ["start", "ground", "decide", "ship", "watch"].map(node), spawner_conversation_id: ids.conv, created_at: T0, updated_at: T0, ...more });
    await db.patch(ids.task, { workflow_run_id: id });
    if (more.change_id) await db.patch(more.change_id, { current_run: id });
    return id;
  });
  const notes = (type: string) => t.run(async ({ db }: any) => (await db.query("notifications").collect()).filter((n: any) => n.type === type)) as Promise<any[]>;
  return { t, ids, change, run, notes };
}
const finish = (t: any, run_id: string) => t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id, current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
const ask = (t: any, run_id: string) => t.mutation(api.workflow_runs.pauseAtGate, {
  api_token: TOKEN, run_id, node_id: "decide", prompt: "Ship this change?", card: { headline: "A headline" },
  choices: [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "D", label: "[D] Drop", target: "drop" }],
});

describe("a run's notices", () => {
  test("a ship names the change and opens it; a person who may not read it hears of the task", async () => {
    const w = await world();
    const landed = { task_id: w.ids.task, branch: "say-why", landed_at: T0 + 9, landed_sha: sha("a") };
    const run = await w.run({ change_id: await w.change(4, landed), review_verdict: { node_id: "review", verdict: "ship", head_sha: sha("a"), at: T0, attempt: 1 } });
    await finish(w.t, run);
    const said = new Map((await w.notes("change_shipped")).map((n) => [String(n.recipient_user_id), n]));
    expect(said.get(String(w.ids.owner))).toMatchObject({ message: "shipped Say why 4 (chg-4)", entity_type: "change", entity_id: "chg-4", link: "/changes/chg-4" });
    const other = said.get(String(w.ids.outsider));
    expect(other).toMatchObject({ entity_type: "task", link: `/workflows/runs/${run}` });
    expect(other.message).not.toContain("chg-4");
  });

  test("a ship with no record says and opens what it always did", async () => {
    const w = await world();
    const run = await w.run();
    await finish(w.t, run);
    for (const n of await w.notes("change_shipped")) expect(n).toMatchObject({ message: "shipped the change for ct-1: Checkout throws", entity_type: "task", link: `/workflows/runs/${run}` });
  });

  test("a waiting card names the change, still opens the card, and is read once the card is settled", async () => {
    const w = await world();
    const { decision_short_id } = await ask(w.t, await w.run({ change_id: await w.change(4, { task_id: w.ids.task }) }));
    expect(await w.notes("card_waiting")).toEqual([expect.objectContaining({ message: "has a change card waiting on your answer: Say why 4 (chg-4)", link: `/decisions/${decision_short_id}`, read: false })]);
    await w.t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "dropped" });
    expect((await w.notes("card_waiting")).every((n) => n.read)).toBe(true);
  });

  test("a card on a run whose task only carries it still reaches the person it waits on, whether or not they may read the change", async () => {
    const w = await world();
    const change = await w.change(4);
    const made = (await w.t.run((ctx: any) => ctx.db.get(change).then((c: any) => carrierFor(ctx, c, T0)))) as any;
    expect(made.ephemeral).toBe(true);
    await ask(w.t, await w.run({ change_id: change, task_id: made._id }));
    expect(await w.notes("card_waiting")).toEqual([expect.objectContaining({ recipient_user_id: w.ids.owner, message: "has a change card waiting on your answer: Say why 4 (chg-4)", read: false })]);
    await w.t.run((ctx: any) => noticeCardWaiting(ctx, made, w.ids.outsider, "sd-9", "A headline", { change_id: change }));
    const theirs = (await w.notes("card_waiting")).filter((n) => n.recipient_user_id === w.ids.outsider);
    expect(theirs).toEqual([expect.objectContaining({ message: `has a change card waiting on your answer: A headline (${made.short_id})`, link: "/decisions/sd-9" })]);
  });

  test("with no record the card leads with its headline", async () => {
    const w = await world();
    await ask(w.t, await w.run());
    expect((await w.notes("card_waiting"))[0].message).toContain("A headline (ct-1)");
  });
});

describe("an automatic deploy that failed", () => {
  const failed = async (w: Awaited<ReturnType<typeof world>>, shas: string[]) => {
    await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("deploys", {
        user_id: w.ids.owner, workspace: w.ids.workspace, short_id: "dp-7", target: "production", status: "failed", trigger: "schedule", started_by: { kind: "person", name: "Owner", user_id: w.ids.owner },
        source: "line", event_ids: [], carries: [], repository: REPO, sha: shas.at(-1), commits: shas.map((s) => ({ sha: s, subject: "x" })), created_at: T0, updated_at: T0,
      });
      await onDeployStatus({ ...ctx, scheduler: { runAfter: async () => {} } }, id);
    });
    return (await w.notes("auto_deploy_failed"))[0];
  };

  test("carrying one change and nothing else names and opens it", async () => {
    const w = await world();
    await w.change(4, { landed_at: 1, landed_sha: sha("b"), landed_shas: [sha("a"), sha("b")] });
    const note = await failed(w, [sha("a"), sha("b")]);
    expect(note).toMatchObject({ entity_type: "change", entity_id: "chg-4", link: "/changes/chg-4" });
    expect(note.message).toStartWith("Say why 4 (chg-4) did not go out: dp-7, the automatic deploy of production");
  });

  test("with several, or with a commit in none, the deploy opens on its changes; with none it opens as it did", async () => {
    const several = await world();
    await several.change(4, { landed_at: 1, landed_sha: sha("a") });
    await several.change(5, { landed_at: 1, landed_sha: sha("b") });
    expect(await failed(several, [sha("a"), sha("b")])).toMatchObject({ entity_type: "deploy", link: "/deploys?deploy=dp-7&show=changes" });
    const mixed = await world();
    await mixed.change(4, { landed_at: 1, landed_sha: sha("a") });
    expect((await failed(mixed, [sha("a"), sha("c")])).link).toBe("/deploys?deploy=dp-7&show=changes");
    expect((await failed(await world(), [sha("a")])).link).toBe("/deploys?deploy=dp-7");
  });
});

test("landedAs answers with the changes the reader may see, by the last commit of each landing", async () => {
  const w = await world();
  await w.change(4, { landed_at: 1, landed_sha: sha("b"), landed_shas: [sha("a"), sha("b")] });
  await w.change(5, { user_id: w.ids.outsider, workspace: `user:${w.ids.outsider}`, landed_at: 1, landed_sha: sha("b") });
  await w.change(6, { landed_at: 1, landed_sha: sha("b"), repository: "acme/other" });
  const as = (user: string) => w.t.withIdentity({ subject: `${user}|s` }).query(api.codeChanges.landedAs, { repository: "Acme/App", shas: [sha("b"), sha("9")] });
  expect((await as(w.ids.owner)).map((c: any) => [c.short_id, c.landed_shas])).toEqual([["chg-4", [sha("a"), sha("b")]]]);
  expect((await as(w.ids.outsider)).map((c: any) => c.short_id)).toEqual(["chg-5"]);
  expect(await w.t.query(api.codeChanges.landedAs, { repository: REPO, shas: [sha("b")] })).toEqual([]);
});

test("the change a pull request belongs to is named to a person who may read it, and to nobody else", async () => {
  const w = await world();
  await w.change(4, { pr_number: 7 });
  const of = (who: string) => w.t.run((ctx: any) => changeOfPullFor(ctx, who as any, REPO, 7).then((x) => x?.short_id ?? null));
  expect(await of(w.ids.owner)).toBe("chg-4");
  expect(await of(w.ids.outsider)).toBeNull();
});
