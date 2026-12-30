// The real `cast` against a stub server: a live flow's switches, the commands
// that change a team's flow library and the Slack verbs act on the calling session's own team, "Acme", while its
// person has "Home" open.
// Run (from packages/cli): bun test src/flowSlackWorkspace.cli.test.ts
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fewAtOnce } from "./test-helpers/fewAtOnce.js";

const ACME = "k57teamacmeaaaaaaaaaaaaaaaaaaaaa";
const HOME = "k57teamhomeaaaaaaaaaaaaaaaaaaaaa";
const PROBE = `digraph probe {\n  graph [goal="A probe"]\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  work [label="Work", prompt="Do it"]\n  start -> work -> exit\n}\n`;
const flowId = (team: string | undefined) => `flow${team === ACME ? "acme" : team === HOME ? "home" : "none"}`.padEnd(32, "a");

const cast = fewAtOnce(async function cast(argv: string[], opts: { workspace?: string | null; featuresIn?: string; mapped?: string; origin?: string } = {}) {
  const { workspace = `team:${ACME}`, featuresIn = ACME } = opts;
  const calls: Array<{ path: string; body: any }> = [];
  const features = (id: string) => ({ line: id === featuresIn, chat: id === featuresIn });
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      const at = new URL(req.url).pathname;
      calls.push({ path: at, body: structuredClone(await req.json().catch(() => ({}))) });
      if (at === "/cli/teams") return Response.json({ teams: [{ _id: ACME, name: "Acme", features: features(ACME) }, { _id: HOME, name: "Home", features: features(HOME) }], active_team_id: HOME, user_id: "u1" });
      if (at === "/cli/workflows/workspace-facts") return Response.json({ workspace });
      if (at === "/cli/teams/projects") return Response.json({ projects: [], mappings: opts.mapped ? [{ path_prefix: fs.realpathSync(path.join(home, "repo")), team_id: opts.mapped }] : [] });
      // Each team's library holds a flow of the same name, under an id that says whose it is.
      if (at === "/cli/workflows/pool") return Response.json({ flows: [{ _id: flowId(calls.at(-1)!.body.team_id), slug: "probe", name: "probe", origin: null, source: PROBE, nodes: [{ id: "start" }, { id: "work", prompt: "Do it" }, { id: "exit" }] }], default_flow: null, retired_flows: [] });
      if (at === "/cli/flows/versions") return Response.json(calls.at(-1)!.body.flow === "probe" ? { error: "No flow probe" } : { slug: "probe", runs_from: "repo", version: 2, restored: 1 });
      if (at === "/cli/flows/retire") return Response.json({ team: "T", changed: ["probe"], unchanged: [], retired_flows: [] });
      if (at === "/cli/chat/slack/status") return Response.json({ installation: null, links: [] });
      if (at === "/cli/flow/live/hold") return Response.json({ hold: { until: Date.now() + 5_400_000, why: "a test" } });
      if (at === "/cli/workflows/upsert") return Response.json({ updated: false });
      return Response.json({});
    },
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flow-slack-workspace-"));
  try {
    fs.mkdirSync(path.join(home, ".codecast"));
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "probe.cast"), PROBE);
    if (opts.origin) {
      const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
      git("init", "-b", "main"); git("remote", "add", "origin", opts.origin); git("add", "."); git("commit", "-m", "first"); git("update-ref", "refs/remotes/origin/main", "HEAD");
    }
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "main.ts"), ...argv], {
      cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 40_000, killSignal: "SIGKILL",
      env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_CWD: repo, CODECAST_SESSION_ID: "s1" },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, calls, text: out + err, sent: (route: string) => calls.filter((c) => c.path === route).map((c) => c.body) };
  } finally {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const TEAM_VERBS: Array<{ argv: string[]; route: string }> = [
  { argv: ["flow", "hold", "90m", "a test"], route: "/cli/flow/live/hold" },
  { argv: ["flow", "unhold"], route: "/cli/flow/live/unhold" },
  { argv: ["flow", "bar", "--off"], route: "/cli/flow/live/bar" },
  { argv: ["flow", "on"], route: "/cli/flow/live/on" },
  { argv: ["flow", "off"], route: "/cli/flow/live/off" },
  { argv: ["flow", "retire", "probe"], route: "/cli/flows/retire" },
  { argv: ["flow", "restore", "probe"], route: "/cli/flows/retire" },
  { argv: ["chat", "slack", "pause", "k17chataaaaaaaaaaaaaaaaaaaaaaaaa"], route: "/cli/chat/slack/status" },
];

for (const { argv, route } of TEAM_VERBS) {
  const name = `cast ${argv.slice(0, argv[0] === "chat" ? 3 : 2).join(" ")}`;
  test.concurrent(`${name} acts on the session's own team, not the one its person has open`, async () => {
    const r = await cast(argv);
    expect(r.sent(route).map((b) => b.team_id)).toEqual([ACME]);
  }, 60_000);

  test.concurrent(`${name} does nothing when the session's workspace cannot be read, and offers only teams`, async () => {
    const r = await cast(argv, { workspace: null });
    expect([r.code, r.sent(route)]).toEqual([1, []]);
    expect(r.text).toContain(`could not be read. Pass --team <name|id>:\n  Acme  ${ACME}\n  Home  ${HOME}`);
    expect(r.text).not.toContain("personal  your own workspace");
  }, 60_000);
}

test.concurrent("--team still names another team for a live flow's switch", async () => {
  const r = await cast(["flow", "off", "--team", "Home"]);
  expect(r.sent("/cli/flow/live/off").map((b) => b.team_id)).toEqual([HOME]);
}, 60_000);

test.concurrent("cast flow publish checks Flows on the team it publishes to", async () => {
  const on = await cast(["flow", "publish", "probe.cast"]);
  expect(on.text).not.toContain("not enabled");
  expect(on.sent("/cli/workflows/upsert").map((b) => b.publish)).toEqual([{ workspace: "team", team_id: ACME }]);
  // On only in the team its person has open: the session's own team has no pool to join.
  const off = await cast(["flow", "publish", "probe.cast"], { featuresIn: HOME });
  expect([off.code, off.sent("/cli/workflows/upsert")]).toEqual([1, []]);
  expect(off.text).toContain("Flows is not enabled for this team");
}, 90_000);

// A teammate's flow is no slug of the caller's own, so it is found in a team's library first.
const LIBRARY_VERBS = [["flow", "pin", "probe", "--repo"], ["flow", "restore", "probe", "v1"]];
for (const argv of LIBRARY_VERBS) {
  const name = `cast ${argv.join(" ")}`;
  const changed = (r: Awaited<ReturnType<typeof cast>>) => r.sent("/cli/flows/versions").map((b) => b.flow).filter((f) => f !== "probe");
  test.concurrent(`${name} changes the flow in the session's own team`, async () => {
    expect(changed(await cast(argv))).toEqual([flowId(ACME)]);
  }, 60_000);

  test.concurrent(`${name} changes nothing when the session's workspace cannot be read`, async () => {
    const r = await cast(argv, { workspace: null });
    expect([r.code, changed(r)]).toEqual([1, []]);
    expect(r.text).toContain("could not be read. Pass --team");
  }, 60_000);
}

test.concurrent("a folder mapped to a team keeps deciding whose library it changes", async () => {
  const [retired, pinned] = await Promise.all([cast(["flow", "retire", "probe"], { mapped: HOME }), cast(["flow", "pin", "probe", "--repo"], { mapped: HOME })]);
  expect(retired.sent("/cli/flows/retire").map((b) => b.team_id)).toEqual([HOME]);
  expect(pinned.sent("/cli/flows/versions").at(-1)!.flow).toBe(flowId(HOME));
}, 60_000);

test.concurrent("the Slack lists read the session's own team, and the open one where the session has none", async () => {
  const lists = [["ls"], ["channels"], ["people"]];
  const teams = async (workspace: string | null, featuresIn: string) => (await Promise.all(lists.map((l) => cast(["chat", "slack", ...l], { workspace, featuresIn })))).map((r) => [...new Set(r.calls.filter((c) => c.path.startsWith("/cli/chat/slack/")).map((c) => c.body.team_id))]);
  expect(await teams(`team:${ACME}`, ACME)).toEqual([[ACME], [ACME], [ACME]]);
  expect(await teams("personal", HOME)).toEqual([[HOME], [HOME], [HOME]]);
  expect(await teams(null, HOME)).toEqual([[HOME], [HOME], [HOME]]);
}, 90_000);

test.concurrent("a personal session names a team to change a live flow or a Slack channel", async () => {
  for (const argv of [["flow", "off"], ["chat", "slack", "pause", "k17chataaaaaaaaaaaaaaaaaaaaaaaaa"]]) {
    const r = await cast(argv, { workspace: "personal", featuresIn: HOME });
    expect(r.code).toBe(1);
    expect(r.text).toContain("This command writes to a team, and none is named");
  }
}, 60_000);

test.concurrent("cast flow pipeline --publish publishes for the session's own team, or a mapped folder's, and otherwise not at all", async () => {
  const origin = "https://github.com/acme/probe.git";
  const published = (r: Awaited<ReturnType<typeof cast>>) => r.sent("/cli/pipelines/publish").map((b) => b.team_id);
  const argv = ["flow", "pipeline", "--publish"];
  const [own, named, mapped, personal, unread] = await Promise.all([
    cast(argv, { origin }), cast([...argv, "--team", "Home"], { origin }), cast(argv, { origin, mapped: HOME }),
    cast(argv, { origin, workspace: "personal" }), cast(argv, { origin, workspace: null }),
  ]);
  expect([own, named, mapped, personal, unread].map(published)).toEqual([[ACME], [HOME], [HOME], [], []]);
  expect([personal.code, unread.code]).toEqual([1, 1]);
  expect(personal.text).toContain("This command writes to a team, and none is named");
  expect(unread.text).toContain("could not be read. Pass --team");
}, 90_000);
