// Who gets a CLI release's GitHub token: the machine sending that release, while it sends it. The refusals first.
// Synthetic data; GitHub is a stand-in that keeps what it was asked.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { presentToken } from "@platform/auth/convex";
import { convexTest } from "convex-test";
import { hashToken } from "./apiTokens";
import { giveReleaseToken } from "./releaseToken";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const LINUX = "bbbb2222c0ffee02", OTHER = "cccc3333c0ffee03", MAC = "aaaa1111c0ffee01";
const MINUTE = 60_000;
const real = { fetch: globalThis.fetch, id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
type Asked = { method: string; path: string; body: any; auth: string };
let asked: Asked[] = [];
let answer: () => { status: number; permissions?: Record<string, string> };
let beforeAnswer: () => Promise<void>;

beforeAll(() => {
  process.env.GITHUB_APP_ID = "77";
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64");
  globalThis.fetch = (async (url: any, init: any) => {
    const path = String(url).replace("https://api.github.com", "");
    asked.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : null, auth: new Headers(init.headers).get("authorization")!.replace(/^\w+ /, "") });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    await beforeAnswer();
    const { status, permissions } = answer();
    return Response.json({ token: `ghs_invented${asked.length}`, expires_at: new Date(Date.now() + 60 * MINUTE).toISOString(), permissions }, { status });
  }) as any;
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  for (const [name, value] of [["GITHUB_APP_ID", real.id], ["GITHUB_APP_PRIVATE_KEY", real.key]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});
beforeEach(() => {
  asked = [];
  answer = () => ({ status: 201, permissions: { contents: asked.at(-1)!.body.permissions.contents, metadata: "read" } });
  beforeAnswer = async () => {};
});

/** A release half way: the Mac's cut (dp-1) waits for the Linux half (dp-2), which `LINUX` is sending. */
async function release() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const put = (table: string, row: object) => ctx.db.insert(table as any, row as any) as Promise<any>;
    const user = await put("users", { name: "Ana" }), mate = await put("users", { name: "Ben" }), stranger = await put("users", { name: "Cy" });
    const team = await put("teams", { name: "Invented", invite_code: "INVENTED", created_at: 1 });
    for (const [user_id, role] of [[user, "admin"], [mate, "member"]]) await put("team_memberships", { user_id, team_id: team, role, joined_at: 1 });
    const login = async (name: string, user_id: unknown, device_id?: string) => put("api_tokens", { user_id, token_hash: await hashToken(name), name, created_at: now, last_used_at: now, ...(device_id ? { device_id } : {}) });
    const token = await login("linux", user, LINUX);
    await login("other", user, OTHER); await login("mac", user, MAC); await login("unbound", user); await login("mate", mate, LINUX); await login("stranger", stranger, LINUX);
    await put("github_app_installations", { team_id: team, installation_id: 5, account_login: "codecast-sh", account_type: "Organization", account_id: 9, repository_selection: "all", installed_by_user_id: user, installed_at: 1, updated_at: 1, repositories: [{ id: 1, name: "codecast", full_name: "codecast-sh/codecast", private: false }] });
    const command = await put("daemon_commands", { user_id: user, command: "line_deploy", args: "{}", created_at: now, target_device_id: LINUX });
    const row = { workspace: `team:${team}`, team_id: team, repository: "codecast-sh/codecast", trigger: "outside", source: "cast", event_ids: [], carries: [], created_at: now, updated_at: now, status: "running", entered: "send" };
    const cut = await put("deploys", { ...row, short_id: "dp-1", target: "cli", device_id: MAC, sent_at: now, finalize_deploy: "dp-2", send_deadline: now + 60 * MINUTE });
    const job = await put("deploys", { ...row, short_id: "dp-2", target: "cli-finalize", device_id: LINUX, send_command: command, send_phase: "preparing", finalize_parent: cut, finalize_deadline: now + 55 * MINUTE,
      finalize_inputs: { workflow_ref: "a".repeat(40), version: "1.2.3", source_commit: "b".repeat(40), artifact_manifest: "{}", uploaded_after: "today", ci_verdict: "{}", dry_run: false } });
    await put("deploys", { ...row, short_id: "dp-3", target: "mobile", device_id: LINUX, send_command: command, send_phase: "preparing" });
    return { user, team, token, cut, job };
  });
  const patch = (id: any, fields: object) => t.run((ctx) => ctx.db.patch(id, fields as any));
  const ask = (login: string, device: string | undefined, deploy: string = "dp-2") =>
    giveReleaseToken({ runQuery: (ref, args) => t.query(ref, args), runMutation: (ref, args) => t.mutation(ref, args) }, { api_token: device ? presentToken(login, device) : login, deploy });
  const log = () => t.run(async (ctx) => (await ctx.db.query("authority_events").collect()).filter((e) => e.kind === "release_token_given"));
  return { t, ...ids, patch, ask, log };
}
type World = Awaited<ReturnType<typeof release>>;

describe("refused, with GitHub never asked and nothing logged", () => {
  const cases: Array<[string, RegExp, (w: World) => Promise<unknown>]> = [
    ["no login", /not signed in/, (w) => w.ask("", undefined)],
    ["an unknown login", /not signed in/, (w) => w.ask("nobody", LINUX)],
    ["another machine of the same person", /not this machine's/, (w) => w.ask("other", OTHER)],
    ["the Mac that made the cut", /not this machine's/, (w) => w.ask("mac", MAC)],
    ["the machine's login shown from another machine", /not signed in/, (w) => w.ask("linux", OTHER)],
    ["a login bound to no machine, naming the right one", /not bound/, (w) => w.ask("unbound", LINUX)],
    ["a teammate on the same machine", /another person/, (w) => w.ask("mate", LINUX)],
    ["somebody outside the team", /no deploy/, (w) => w.ask("stranger", LINUX)],
    ["a deploy that is not there", /no deploy/, (w) => w.ask("linux", LINUX, "dp-99")],
    ["a run by hand, with no deploy", /no deploy/, (w) => w.ask("linux", LINUX, "")],
    ["the Mac's half of the release", /not the Linux half/, (w) => w.ask("linux", LINUX, "dp-1")],
    ["another target this machine is sending", /not the Linux half/, (w) => w.ask("linux", LINUX, "dp-3")],
    ["a finalize deploy the Mac did not queue", /not the Linux half/, async (w) => { await w.patch(w.job, { finalize_inputs: undefined }); return w.ask("linux", LINUX); }],
    ["another repository's", /not the Linux half/, async (w) => { await w.patch(w.job, { repository: "acme/app" }); return w.ask("linux", LINUX); }],
    ["asked for, and not begun", /not being sent/, async (w) => { await w.patch(w.job, { status: "requested" }); return w.ask("linux", LINUX); }],
    ["checked out only", /not begun/, async (w) => { await w.patch(w.job, { send_phase: "checkout" }); return w.ask("linux", LINUX); }],
    ["sent already", /not being sent/, async (w) => { await w.patch(w.job, { sent_at: Date.now() }); return w.ask("linux", LINUX); }],
    ...(["live", "failed", "cancelled"] as const).map((status): [string, RegExp, (w: World) => Promise<unknown>] => [status, /not being sent/, async (w) => { await w.patch(w.job, { status }); return w.ask("linux", LINUX); }]),
    ["moved to another machine", /not this machine's/, async (w) => { await w.patch(w.job, { device_id: OTHER }); return w.ask("linux", LINUX); }],
    ["sent through GitHub", /not being sent/, async (w) => { await w.patch(w.job, { dispatch: { state: "sent", workflow: "cut-cli-release.yml" } }); return w.ask("linux", LINUX); }],
    ["its cut is closed", /closed/, async (w) => { await w.patch(w.cut, { status: "failed" }); return w.ask("linux", LINUX); }],
    ["out of time while preparing", /out of time/, async (w) => { await w.patch(w.job, { finalize_deadline: Date.now() - 1 }); return w.ask("linux", LINUX); }],
    ["out of time while publishing", /out of time/, async (w) => { await w.patch(w.job, { send_phase: "publishing", finalize_deadline: Date.now() - 16 * MINUTE }); return w.ask("linux", LINUX); }],
    ["the App is not on the repository", /not installed/, async (w) => { await w.t.run(async (ctx) => { for (const i of await ctx.db.query("github_app_installations").collect()) await ctx.db.delete(i._id); }); return w.ask("linux", LINUX); }],
  ];
  for (const [name, why, run] of cases) {
    test(name, async () => {
      const w = await release();
      expect(await run(w)).toEqual({ refused: expect.stringMatching(why) });
      expect(asked).toEqual([]);
      expect(await w.log()).toEqual([]);
    });
  }
});

describe("made at GitHub, and still not handed over", () => {
  test("the release moves away while GitHub answers: the token is ended there and not logged", async () => {
    const w = await release();
    beforeAnswer = () => w.patch(w.job, { device_id: OTHER });
    expect(await w.ask("linux", LINUX)).toEqual({ refused: expect.stringContaining("not this machine's") });
    expect(asked[1]).toEqual({ method: "DELETE", path: "/installation/token", body: null, auth: "ghs_invented1" });
    expect(await w.log()).toEqual([]);
  });
  for (const permissions of [{ contents: "write", workflows: "write" }, { contents: "read" }, undefined]) {
    test(`GitHub gives other rights: ${JSON.stringify(permissions)}`, async () => {
      const w = await release();
      answer = () => ({ status: 201, permissions: permissions as any });
      await expect(w.ask("linux", LINUX)).rejects.toThrow("other rights");
      expect(asked[1]).toMatchObject({ method: "DELETE", auth: "ghs_invented1" });
      expect(await w.log()).toEqual([]);
    });
  }
  test("GitHub refuses: the error names the status and nothing is logged", async () => {
    const w = await release();
    answer = () => ({ status: 422 });
    await expect(w.ask("linux", LINUX)).rejects.toThrow("GitHub answered 422");
    expect(await w.log()).toEqual([]);
  });
});

describe("given", () => {
  test("to the machine sending the release, for that repository and contents alone, a new one each time, each logged", async () => {
    const w = await release();
    const first: any = await w.ask("linux", LINUX);
    await w.patch(w.job, { send_phase: "publishing" });
    // A claim to publish stands when the Mac goes away, and through the minutes a release may take to finish.
    await w.patch(w.cut, { status: "failed" });
    await w.patch(w.job, { finalize_deadline: Date.now() - 5 * MINUTE });
    const second: any = await w.ask("linux", LINUX);
    expect([first.token, second.token]).toEqual(["ghs_invented1", "ghs_invented2"]);
    expect(second.expires_at).toBeGreaterThan(Date.now() + 55 * MINUTE);
    for (const a of asked) expect(a).toMatchObject({ method: "POST", path: "/app/installations/5/access_tokens", body: { repositories: ["codecast"], permissions: { contents: "write" } } });
    const log = await w.log();
    expect(log.map((e) => (e.detail as any).after)).toEqual(["preparing", "publishing"].map((phase) => ({ deploy: "dp-2", repository: "codecast-sh/codecast", contents: "write", device_id: LINUX, phase, expires_at: expect.any(Number) })));
    expect(log[0]).toMatchObject({ actor_user_id: w.user, actor_token_id: w.token, team_id: w.team, workspace: `team:${w.team}` });
    expect(JSON.stringify(log)).not.toContain("ghs_");
    expect(await w.t.run((ctx) => ctx.db.query("github_installation_tokens").collect())).toEqual([]);
  });
  test("a dry run may only read", async () => {
    const w = await release();
    await w.t.run(async (ctx) => { const d = (await ctx.db.get(w.job as any)) as any; await ctx.db.patch(d._id, { finalize_inputs: { ...d.finalize_inputs, dry_run: true } }); });
    expect(await w.ask("linux", LINUX)).toMatchObject({ token: "ghs_invented1" });
    expect(asked[0].body.permissions).toEqual({ contents: "read" });
  });
});
