// A teammate's machine runs the team's published flow (sd-6638). Union's onefix
// runs on the bot's Mac mini and on Cam's machine ran each account's own copy
// of the flow, pushed from that machine, while the line's hosts ran the version
// the team keeps in its library: from Dec 11 their "Still happening?" station
// read a stale brief. Through the real mutations under convex-test: the
// publisher saves onefix to the team's library, and a teammate's `cast
// workflow run --task --detach` pushes its own copy, then starts the run.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
const PUBLISHER = "p".repeat(64);
const MATE = "m".repeat(64);
const T0 = 1_790_000_000_000;

const source = 'digraph onefix {\n  graph [kind="line"]\n  recheck [prompt="@onefix/recheck.md"]\n}\n';
const nodes = (brief: string) => [
  { id: "start", label: "start", shape: "Mdiamond", type: "start" },
  { id: "recheck", label: "Still happening?", shape: "box", type: "session", prompt: brief },
  { id: "done", label: "done", shape: "Msquare", type: "exit" },
];
const edges = [{ from: "start", to: "recheck" }, { from: "recheck", to: "done" }];
/** onefix pushed from a checkout (the CLI's /cli/workflows/upsert body). */
const push = (token: string, root: string, hash: string, brief: string, extra: Record<string, any> = {}) => ({
  api_token: token, name: "onefix", slug: "onefix", label: "", source, nodes: nodes(brief), edges,
  origin: { device_id: root, root, file: "outreach/line/onefix.cast", files: [{ node: "recheck", prompt: "outreach/line/onefix/recheck.md" }], graph_hash: hash, nodes: [{ id: "recheck", h: hash.slice(0, 8) }] },
  ...extra,
});
const PUBLISHED = "Read the problem's findings again and say whether it still happens.";
const STALE = "@onefix/recheck.md";

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = async (name: string, token: string) => {
      const u = await ctx.db.insert("users", { name } as any);
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: T0, last_used_at: T0 } as any);
      return u;
    };
    const publisher = await user("Founder", PUBLISHER);
    const mate = await user("Bot", MATE);
    const team = await ctx.db.insert("teams", { name: "Union", created_at: T0, invite_code: "union" } as any);
    await ctx.db.insert("team_memberships", { user_id: publisher, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: mate, team_id: team, role: "member", joined_at: 2 } as any);
    const task = (n: number, workspace: string) => ctx.db.insert("tasks", {
      short_id: `ct-${n}`, title: `Problem ${n}`, status: "open", task_type: "task", priority: "medium", source: "human",
      user_id: publisher, ...(workspace.startsWith("team:") ? { team_id: team } : {}), workspace, created_at: T0, updated_at: T0,
    } as any);
    for (const n of [1, 2, 3, 4, 5, 6]) await task(n, `team:${team}`);
    await ctx.db.insert("tasks", {
      short_id: "ct-9", title: "The bot's own", status: "open", task_type: "task", priority: "medium", source: "human",
      user_id: mate, workspace: `user:${mate}`, created_at: T0, updated_at: T0,
    } as any);
    return { publisher, mate, team };
  });
  const upsert = (body: Record<string, any>) => t.mutation(api.workflows.upsert, body);
  /** The publisher saves onefix to the team's library (`cast flow publish` then `cast flow save`). */
  const publish = (hash: string, brief: string) =>
    upsert(push(PUBLISHER, "/hosts/main", hash, brief, { publish: { workspace: "team", team_id: ids.team }, save: true, library: true }));
  /** `cast workflow run --task <task> [--detach]` on a machine: its push, then the run it creates naming the version the push left. */
  const start = async (token: string, task: string, opts: { detach?: boolean; brief?: string } = {}) => {
    const pushed = await upsert(push(token, token === MATE ? "/Users/bot/src/union-mobile" : "/hosts/main", token === MATE ? "stalestalestale0" : "published0000000", opts.brief ?? STALE));
    const created = await t.mutation(api.workflow_runs.createFromCli, {
      api_token: token, workflow_name: "onefix", workflow_id: pushed.id, task_id: task, project_path: "/checkout/outreach",
      ...(pushed.version_id ? { workflow_version_id: pushed.version_id } : {}),
      ...(opts.detach === false ? {} : { detach: true, run_on_device: token === MATE ? "mini" : "line-1" }),
    });
    const run: any = await t.run((ctx: any) => ctx.db.get(created.run_id));
    const daemon = await t.mutation(api.workflow_runs.getForDaemon, { api_token: token, run_id: created.run_id });
    return { run, daemon, pushed };
  };
  const rows = () => t.run(async (ctx: any) => (await ctx.db.query("workflows").collect()) as any[]);
  const ownRow = async (user: unknown) => (await rows()).find((w) => String(w.user_id) === String(user));
  const pin = (token: string, flow: string, to: "library" | "repo") => t.mutation(api.flowVersions.fromCli, { api_token: token, op: "pin", flow, to });
  const brief = (daemon: any) => (daemon.workflow.library?.versions?.[0]?.snapshot.nodes ?? daemon.workflow.nodes).find((n: any) => n.id === "recheck")?.prompt;
  return { t, ...ids, publish, start, ownRow, pin, brief };
}

describe("a teammate's machine runs the team's library flow", () => {
  test("its daemon run reads the version the team keeps, never the copy that machine pushed", async () => {
    const { publisher, mate, publish, start, ownRow, brief } = await setup();
    await publish("published0000000", PUBLISHED);
    const library = await ownRow(publisher);
    expect(library.runs_from).toBe("library");

    const { run, daemon, pushed } = await start(MATE, "ct-1");
    // The push still lands in the bot's own row; the run does not start on it.
    expect(String(pushed.id)).toBe(String((await ownRow(mate))._id));
    expect(String(run.workflow_id)).toBe(String(library._id));
    expect(String(run.user_id)).toBe(String(mate));
    expect(run.flow_versions.map((x: any) => String(x.version_id))).toEqual([String(library.version_id)]);
    expect(run.graph_version_id).toBeUndefined();
    // What the bot's daemon materializes: the library's text and the station files where the publisher's checkout held them.
    expect(brief(daemon)).toBe(PUBLISHED);
    expect(daemon.workflow.library.versions[0].snapshot.files).toEqual([{ node: "recheck", prompt: "outreach/line/onefix/recheck.md" }]);
  });

  test("the next save reaches the teammate's next run, as it reaches the publisher's own", async () => {
    const { publish, start, brief } = await setup();
    await publish("published0000000", PUBLISHED);
    const first = await start(MATE, "ct-1");
    await publish("published1111111", "Say whether it still happens, with the finding that shows it.");
    const second = await start(MATE, "ct-2");
    const own = await start(PUBLISHER, "ct-3");
    expect(brief(first.daemon)).toBe(PUBLISHED);
    expect(brief(second.daemon)).toBe("Say whether it still happens, with the finding that shows it.");
    expect(second.run.flow_versions).toEqual(own.run.flow_versions);
  });

  test("a copy pinned to its checkout keeps its file, as does a run in the calling process and a run outside the team", async () => {
    const { mate, publish, start, ownRow, pin, brief } = await setup();
    await publish("published0000000", PUBLISHED);

    // In the calling process the CLI runs the graph it chose, so the run stays on the copy it pushed.
    const inProcess = await start(MATE, "ct-1", { detach: false });
    expect(String(inProcess.run.workflow_id)).toBe(String((await ownRow(mate))._id));
    expect(inProcess.run.flow_versions).toBeUndefined();

    // The bot's own task, in its personal workspace: the team's library is not its flow.
    const personal = await start(MATE, "ct-9");
    expect(String(personal.run.workflow_id)).toBe(String((await ownRow(mate))._id));
    expect(brief(personal.daemon)).toBe(STALE);

    // `cast flow pin onefix --repo` on the bot's account: that machine says it runs its own file.
    expect((await pin(MATE, "onefix", "repo")).runs_from).toBe("repo");
    const pinned = await start(MATE, "ct-2");
    expect(String(pinned.run.workflow_id)).toBe(String((await ownRow(mate))._id));
    expect(pinned.run.flow_versions).toBeUndefined();
    expect(brief(pinned.daemon)).toBe(STALE);
  });

  test("a team flow that is published but not in the library leaves the teammate's run on its own copy", async () => {
    const { publisher, mate, publish, start, ownRow, pin, brief } = await setup();
    await publish("published0000000", PUBLISHED);
    expect((await pin(PUBLISHER, "onefix", "repo")).runs_from).toBe("repo");
    expect((await ownRow(publisher)).workspace).toMatch(/^team:/);
    const { run, daemon } = await start(MATE, "ct-1");
    expect(String(run.workflow_id)).toBe(String((await ownRow(mate))._id));
    expect(brief(daemon)).toBe(STALE);
  });
});
