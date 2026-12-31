// The real `cast` against a stub server: who decides for a team, a routed request, an org proposal and a change to a
// role land in the calling session's own team, "Acme", while its person has "Home" open, and stop when the session's
// workspace cannot be read. Both teams have a @release, so a handle read in the wrong one changes another team's role.
// Run (from packages/cli): bun test src/orgWorkspace.cli.test.ts
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fewAtOnce } from "./test-helpers/fewAtOnce.js";

const ACME = "k57teamacmeaaaaaaaaaaaaaaaaaaaaa";
const HOME = "k57teamhomeaaaaaaaaaaaaaaaaaaaaa";
const SPEC = JSON.stringify({ title: "One more role", summary_md: "Why it helps", mode: "review", changes: [{ change: { kind: "project_meta", project: "pr-1", priority: "p2" }, rationale: "r" }] });
const roleOf = (team: string | undefined) => `role-${team === ACME ? "acme" : team === HOME ? "home" : "personal"}`;

const cast = fewAtOnce(async function cast(argv: string[], workspace: string | null = `team:${ACME}`) {
  const calls: Array<{ path: string; body: any }> = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      const at = new URL(req.url).pathname;
      const body = structuredClone(await req.json().catch(() => ({})));
      calls.push({ path: at, body });
      if (at === "/cli/teams") return Response.json({ teams: [{ _id: ACME, name: "Acme", role: "admin", features: { org: true } }, { _id: HOME, name: "Home", role: "admin", features: { org: true } }], active_team_id: HOME, user_id: "u1" });
      if (at === "/cli/workflows/workspace-facts") return Response.json({ workspace });
      if (at === "/cli/org/tree") return Response.json({ roles: [{ _id: roleOf(body.team_id), handle: "release", short_id: "or-1", name: "Release" }], people: [] });
      if (at === "/cli/team/focus") return Response.json({ assignments: [], unplaced: [], text: "" });
      if (at === "/cli/route") return Response.json({ owner: { kind: "user", user_id: "u1" }, line: 1, why: "named", dry: !!body.dry });
      if (at === "/cli/org/propose") return Response.json({ short_id: "op-1", changes: [] });
      if (at === "/cli/anchor/resolve") return Response.json(null);
      return Response.json({});
    },
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "org-workspace-"));
  try {
    fs.mkdirSync(path.join(home, ".codecast"));
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
    fs.writeFileSync(path.join(home, "spec.json"), SPEC);
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "main.ts"), ...argv], {
      cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 40_000, killSignal: "SIGKILL",
      env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_CWD: home, CODECAST_SESSION_ID: "s1" },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, text: out + err, sent: (route: string) => calls.filter((c) => c.path === route).map((c) => c.body) };
  } finally {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** Each write, the route it changes something through, and what in that call says whose it is. */
const WRITES: Array<{ argv: string[]; route: string; whose: (body: any) => string; own: string }> = [
  { argv: ["team", "focus", "Ann: billing"], route: "/cli/team/focus", whose: (b) => b.team_id, own: ACME },
  { argv: ["team", "focus", "--days", "Ann=mon,tue"], route: "/cli/team/focus", whose: (b) => b.team_id, own: ACME },
  { argv: ["route", "--to", "me", "Warm the domains"], route: "/cli/route", whose: (b) => b.team_id, own: ACME },
  { argv: ["org", "propose", "--spec", "spec.json"], route: "/cli/org/propose", whose: (b) => b.team_id, own: ACME },
  { argv: ["role", "wake", "@release", "hello"], route: "/cli/role/wake", whose: (b) => b.role_id, own: "role-acme" },
  { argv: ["org", "retire", "@release"], route: "/cli/org/retire", whose: (b) => b.role_id, own: "role-acme" },
  { argv: ["anchor", "rm", "--team"], route: "/cli/anchor/resolve", whose: (b) => b.team_id, own: ACME },
];
for (const { argv, route, whose, own } of WRITES) {
  test.concurrent(`cast ${argv.join(" ")} acts in the session's own team, and nowhere when that cannot be read`, async () => {
    const [read, unread] = await Promise.all([cast(argv), cast(argv, null)]);
    expect(read.sent(route).map(whose)).toEqual([own]);
    expect([unread.code, unread.sent(route)]).toEqual([1, []]);
    expect(unread.text).toContain("could not be read. Pass --team <name|id>:");
  }, 60_000);
}

test.concurrent("reads and dry runs still answer when the session's workspace cannot be read", async () => {
  const [areas, dryFocus, dryRoute, shown] = await Promise.all([
    cast(["team", "focus"], null), cast(["team", "focus", "Ann: billing", "--dry-run"], null), cast(["route", "--dry", "Warm the domains"], null), cast(["role", "show", "@release"], null),
  ]);
  expect([areas.sent("/cli/team/focus").length, dryFocus.sent("/cli/team/focus")[0]?.dry_run, dryRoute.sent("/cli/route")[0]?.dry, shown.sent("/cli/brief/get").length]).toEqual([1, true, true, 1]);
}, 60_000);

test.concurrent("--team names another team, and a personal session names one for a team's areas", async () => {
  const [named, personal] = await Promise.all([cast(["team", "focus", "Ann: billing", "--team", "Home"]), cast(["team", "focus", "Ann: billing"], "personal")]);
  expect(named.sent("/cli/team/focus").map((b) => b.team_id)).toEqual([HOME]);
  expect([personal.code, personal.sent("/cli/team/focus")]).toEqual([1, []]);
}, 60_000);
