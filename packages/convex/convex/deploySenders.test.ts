import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { publish, request } from "./deployTargets";
import { report } from "./deploys";
import { machineStoppedSend, sweepUnclaimedSends, UNCLAIMED_MS } from "./deploySenders";
import { ME, NOW, REPO, TEAM, TOKEN, ctxFor, pushMain, seed, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// A send its machine cannot take goes to the target's standby machine, the same dp-N, instead of failing: Union's
// production sends failed ten times in a day on one busy Mac (dp-5914 to dp-6201) and once sat two hours on a runner
// that never picked it up (dp-5862). Synthetic data only.
const PRIMARY = "aaaa1111c0ffee01";
const STANDBY = "bbbb2222c0ffee02";
const PROD = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "press", paths: ["api/**"], machine: "aaaa1111", standby: ["bbbb2222"] };
const NO_ROOM = "Stopped at Send: device short of memory: could not make worktree deploy-production in time (the machine stayed short of memory). This checkout (at ecdc827) is behind 7a7c345.\n…log…";

const pub = (ctx: any, device: string, root: string, target: Record<string, unknown> = PROD) =>
  (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [target], device_id: device, root });
const prod = (t: Record<string, any[]>) => t.deploy_targets.find((r) => r.name === "production");
const fail = (ctx: any, note: string) => (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", status: "failed", note });

async function world(opts: { standbySeen?: number } = {}) {
  const t = await seed();
  t.devices.push(
    { _id: "dev_primary", user_id: ME, device_id: PRIMARY, label: "Linux - union-line-3", last_seen: NOW },
    { _id: "dev_standby", user_id: ME, device_id: STANDBY, label: "Linux - union-line-5", last_seen: opts.standbySeen ?? NOW },
  );
  const ctx = ctxFor(t);
  await pub(ctx, PRIMARY, "/srv/l3");
  await pub(ctx, STANDBY, "/srv/l5");
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 10_000);
  return { t, ctx };
}

describe("a target's standby machines (publish)", () => {
  test("each standby takes its device and checkout when it publishes, and the target stays on its machine", async () => {
    const t = await seed("admin");
    t.devices.push({ _id: "dev_p", user_id: ME, device_id: PRIMARY }, { _id: "dev_s", user_id: ME, device_id: STANDBY });
    const ctx = ctxFor(t);
    await pub(ctx, PRIMARY, "/srv/l3");
    expect(prod(t)).toMatchObject({ device_id: PRIMARY, root: "/srv/l3", standby: [{ machine: "bbbb2222" }] });
    await pub(ctx, STANDBY, "/srv/l5");
    expect(prod(t)).toMatchObject({ device_id: PRIMARY, root: "/srv/l3", standby: [{ machine: "bbbb2222", device_id: STANDBY, root: "/srv/l5" }] });
    // The primary's next publish keeps what the standby recorded.
    await pub(ctx, PRIMARY, "/srv/l3");
    expect(prod(t).standby).toEqual([{ machine: "bbbb2222", device_id: STANDBY, root: "/srv/l5" }]);
    // A publish without the key (an older cast reads past it) keeps the list; `standby = []` clears it.
    const { standby: _s, ...without } = PROD;
    await pub(ctx, PRIMARY, "/srv/l3", without);
    expect(prod(t).standby).toEqual([{ machine: "bbbb2222", device_id: STANDBY, root: "/srv/l5" }]);
    await pub(ctx, PRIMARY, "/srv/l3", { ...PROD, standby: [] });
    expect(prod(t).standby).toBeUndefined();
  });
});

describe("a send its machine cannot take moves to a standby", () => {
  test("a Send stopped for room moves the same deploy to the standby, closes the old command, and files nothing as failed", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    const first = t.daemon_commands[0];
    expect(t.deploys[0]).toMatchObject({ status: "requested", device_id: PRIMARY, send_command: first._id });
    t.deploys[0].status = "running";
    t.deploys[0].run_id = "run_on_l3";
    const r = await fail(ctx, NO_ROOM);
    expect(r).toEqual({ short_id: "dp-1", status: "requested", moved_to: "union-line-5" });
    const d = t.deploys[0];
    expect(d).toMatchObject({ status: "requested", device_id: STANDBY, run_id: undefined });
    expect(d.note).toStartWith("Moved from union-line-3 to union-line-5: device short of memory: could not make worktree deploy-production in time");
    expect(d.moves).toEqual([{ from: PRIMARY, to: STANDBY, at: expect.any(Number), why: expect.stringContaining("device short of memory") }]);
    const sent = t.daemon_commands.find((c) => c._id === d.send_command);
    expect(sent).toMatchObject({ command: "line_deploy", target_device_id: STANDBY });
    expect(JSON.parse(sent.args)).toEqual({ deploy: "dp-1", root: "/srv/l5" });
    // The machine it left never runs it: no daemon had picked its command up.
    expect(first).toMatchObject({ executed_at: expect.any(Number), error: "dp-1 moved to union-line-5" });
  });

  test("a rollback moved to the standby keeps what it waits for, and drops the step the machine it left had entered", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    Object.assign(t.deploys[0], { status: "running", action: "rollback", waits_for: "dp-0", entered: "send" });
    expect(await fail(ctx, NO_ROOM)).toMatchObject({ status: "requested", moved_to: "union-line-5" });
    expect(t.deploys[0]).toMatchObject({ status: "requested", device_id: STANDBY, waits_for: "dp-0", entered: undefined });
  });

  test("the runner on the machine it left then exits non-zero and reports it: the deploy stays requested on the standby", async () => {
    // The real order: the Returned station's failed report moves it, then that machine's daemon sends its runner's exit.
    const exit = (ctx: any, extra: Record<string, unknown>) => (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", exited: 1, output: "dp-1: requested\n", ...extra });
    // Named by the report (this cast), by the machine its bound token is presented with, or by neither (an older cast
    // with an unbound token), when no runner of the standby has picked its command up yet.
    for (const who of ["report", "token", "neither"] as const) {
      const { t, ctx } = await world();
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      await fail(ctx, NO_ROOM);
      if (who === "token") t.api_tokens.find((x) => x.user_id === ME).device_id = PRIMARY;
      expect(await exit(ctx, who === "report" ? { device_id: PRIMARY } : who === "token" ? { api_token: `${TOKEN}.${PRIMARY}` } : {})).toEqual({ short_id: "dp-1", status: "requested" });
      expect(t.deploys[0]).toMatchObject({ status: "requested", device_id: STANDBY });
      expect(t.deploys[0].note).toStartWith("Moved from union-line-3 to union-line-5");
    }
  });

  test("a runner that exits before its first step without moving still fails the deploy (dp-5862), standby or not", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    expect(await (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", exited: 1, device_id: PRIMARY })).toEqual({ short_id: "dp-1", status: "failed" });
    expect(t.deploys[0]).toMatchObject({ status: "failed", device_id: PRIMARY });
  });

  test("the standby's own runner exiting before its first step still fails the deploy", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    await fail(ctx, NO_ROOM);
    expect(await (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", exited: 1, device_id: STANDBY })).toEqual({ short_id: "dp-1", status: "failed" });
  });

  for (const pickup of ["claimed_at", "executed_at"]) {
    test(`a command's ${pickup} cannot identify a returning runner, but a bound older cast can`, async () => {
      const { t, ctx } = await world();
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      await fail(ctx, NO_ROOM);
      const d = t.deploys[0];
      t.daemon_commands.find(c => c._id === d.send_command)[pickup] = Date.now();
      const post = (fields: Record<string, unknown>) => (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", ...fields });
      expect(await post({ exited: 1 })).toMatchObject({ status: "requested" });
      await post({ status: "running", entering: "send", device_id: STANDBY });
      await post({ status: "running", send_phase: "preparing", device_id: STANDBY });
      const before = structuredClone(d);
      for (const fields of [{ status: "failed" }, { status: "running", sent: true }, { status: "live" }]) {
        await expect(post(fields)).rejects.toThrow("moved");
      }
      await post({ exited: 1, output: "stale" });
      expect(d).toEqual(before);
      t.api_tokens.find(x => x.user_id === ME).device_id = STANDBY;
      const bound = { api_token: `${TOKEN}.${STANDBY}` };
      await post({ ...bound, status: "running", note: "still working" });
      expect(d.note).toBe("still working");
      await post({ ...bound, exited: 1, output: "standby log" });
      expect(d.output_tail).toBe("standby log");
      expect(await post({ ...bound, status: "failed" })).toMatchObject({ status: "failed" });
    });
  }

  test("with every machine tried, the next such stop fails the deploy as before", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    await fail(ctx, NO_ROOM);
    expect(await (report as any)._handler(ctx, { api_token: TOKEN, device_id: STANDBY, deploy: "dp-1", status: "failed", note: NO_ROOM })).toEqual({ short_id: "dp-1", status: "failed" });
    expect(t.deploys[0]).toMatchObject({ status: "failed", device_id: STANDBY });
  });

  test("a send that ran its command, failed for another cause, or has no standby online, fails where it is", async () => {
    const cases: Array<[string, (t: Record<string, any[]>) => void, { standbySeen?: number }?]> = [
      ["Stopped at Send: exited 1: Deploy FAILED (failure)", () => {}],
      [NO_ROOM, (t) => { t.deploys[0].sent_at = NOW; }],
      [NO_ROOM, () => {}, { standbySeen: NOW - 60 * 60_000 }],
    ];
    for (const [note, before, opts] of cases) {
      const { t, ctx } = await world(opts);
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      before(t);
      expect(await fail(ctx, note)).toEqual({ short_id: "dp-1", status: "failed" });
      expect(t.deploys[0].device_id).toBe(PRIMARY);
    }
  });

  test("disk refusal moves once and never moves a send that already ran", async () => {
    const note = "Stopped at Send: device short of disk: /srv on disk 99% full";
    for (const sent of [false, true]) {
      const { t, ctx } = await world();
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      if (sent) t.deploys[0].sent_at = NOW;
      await fail(ctx, note);
      expect(t.deploys[0].device_id).toBe(sent ? PRIMARY : STANDBY);
      expect(t.daemon_commands).toHaveLength(sent ? 1 : 2);
    }
  });

  test("which stops are the machine's", () => {
    expect(machineStoppedSend("Stopped at Send: device busy: could not make worktree x in time (all 2 materialize slots on this machine stayed taken)")).toStartWith("device busy:");
    expect(machineStoppedSend("Stopped at Send: This checkout (at abc1234) is behind def5678, and could not make a worktree at def5678 to run from after 3 tries: refused")).toContain("could not make a worktree");
    expect(machineStoppedSend("Stopped at Gate: device busy: x")).toBeNull();
    expect(machineStoppedSend("Stopped at Send: exited 1: gh is not authenticated")).toBeNull();
    expect(machineStoppedSend(undefined)).toBeNull();
  });
});

describe("a send no daemon picks up moves on (sweepUnclaimedSends)", () => {
  test("after ten minutes unclaimed it moves; a claimed or younger send stays", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    const sweep = () => (sweepUnclaimedSends as any)._handler(ctx, {});
    expect(await sweep()).toEqual({ moved: [] });
    t.deploys[0].created_at = Date.now() - UNCLAIMED_MS - 1;
    t.daemon_commands[0].claimed_at = Date.now();
    expect(await sweep()).toEqual({ moved: [] });
    delete t.daemon_commands[0].claimed_at;
    expect(await sweep()).toEqual({ moved: ["dp-1 to union-line-5"] });
    expect(t.deploys[0]).toMatchObject({ status: "requested", device_id: STANDBY });
    expect(t.deploys[0].note).toContain("its machine did not pick the send up in 10 minutes");
    // The standby's own command is ten minutes old only from the move.
    expect(await sweep()).toEqual({ moved: [] });
  });

  test("a send its daemon ran without a claim (the claim failed open) stays; one the heartbeat expired moves", async () => {
    const { t, ctx } = await world();
    await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
    const sweep = () => (sweepUnclaimedSends as any)._handler(ctx, {});
    t.deploys[0].created_at = Date.now() - UNCLAIMED_MS - 1;
    // Executed, never claimed, still requested: the primary is running it, so a move would send production twice.
    t.daemon_commands[0].executed_at = Date.now();
    expect(await sweep()).toEqual({ moved: [] });
    expect(t.deploys[0].device_id).toBe(PRIMARY);
    t.daemon_commands[0].error = "expired_ttl";
    expect(await sweep()).toEqual({ moved: ["dp-1 to union-line-5"] });
  });
});

describe("standby before publication", () => {
  const sweep = (ctx: any) => (sweepUnclaimedSends as any)._handler(ctx, {});
  const phase = (ctx: any, device_id: string, send_phase: string) =>
    (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", status: "running", device_id, send_phase });

  test("offline, slow and claimed then offline use a published standby before GitHub", async () => {
    for (const state of ["offline", "slow", "claimed", "unpublished"]) {
      const { t, ctx } = await world();
      const target = prod(t);
      if (state !== "unpublished") target.fallback_workflow = "cut.yml";
      else target.standby = [{ machine: STANDBY.slice(0, 8) }];
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      if (state !== "slow") t.devices.find(d => d.device_id === PRIMARY)!.last_seen = 1;
      else t.deploys[0].created_at = Date.now() - 5 * 60_000;
      if (state === "claimed") t.daemon_commands[0].claimed_at = 1;
      await sweep(ctx);
      expect(t.deploys[0].device_id).toBe(state === "unpublished" ? PRIMARY : STANDBY);
      expect(t.deploys[0].dispatch).toBeUndefined();
      await expect(phase(ctx, PRIMARY, "publishing")).rejects.toThrow();
      expect(await sweep(ctx)).toEqual({ moved: [] });
    }
  });

  for (const stage of ["first report", "checkout", "legacy", "legacy after upgrade", "legacy after downgrade"]) {
    test(`offline before the script starts at ${stage} only moves a send that must claim publication`, async () => {
      const { t, ctx } = await world();
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      const d = t.deploys[0];
      const running = (extra: Record<string, unknown>) => (report as any)._handler(ctx, {
        api_token: TOKEN, deploy: "dp-1", device_id: PRIMARY, status: "running", ...extra,
      });
      const aware = { claims_publication: true };
      await running(stage === "legacy" || stage === "legacy after upgrade" ? {} : aware);
      if (stage !== "first report") await running({ entering: "send", ...(stage === "checkout" ? aware : {}) });
      // Publishing a new command cannot make a running older script safe to move.
      if (stage === "legacy after upgrade") prod(t).command = "bash scripts/deploy-phase.sh mobile $sha";
      t.devices.find(dev => dev.device_id === PRIMARY)!.last_seen = 1;
      expect(await sweep(ctx)).toEqual({ moved: [] });
      d.updated_at = 1;
      await sweep(ctx);
      if (stage.startsWith("legacy")) {
        expect(d.device_id).toBe(PRIMARY);
        return;
      }
      expect(d).toMatchObject({ status: "requested", device_id: STANDBY, send_phase: undefined });
      await expect(running({ entering: "send", ...aware })).rejects.toThrow("moved");
      await expect(phase(ctx, PRIMARY, "preparing")).rejects.toThrow("moved");
      await (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-1", status: "running", device_id: STANDBY, entering: "send", ...aware });
      await phase(ctx, STANDBY, "preparing");
      await phase(ctx, STANDBY, "publishing");
      await expect(phase(ctx, PRIMARY, "publishing")).rejects.toThrow("moved");
      expect(await sweep(ctx)).toEqual({ moved: [] });
    });
  }

  test("a machine lost during preparation cannot publish on return, and publishing never moves", async () => {
    for (const publishing of [false, true]) {
      const { t, ctx } = await world();
      await (request as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, target: "production" });
      const d = t.deploys[0];
      Object.assign(d, { status: "running", entered: "send" });
      await phase(ctx, PRIMARY, "preparing");
      if (publishing) await phase(ctx, PRIMARY, "publishing");
      t.devices.find(dev => dev.device_id === PRIMARY)!.last_seen = 1;
      d.updated_at = 1;
      await sweep(ctx);
      expect(d.device_id).toBe(publishing ? PRIMARY : STANDBY);
      if (!publishing) {
        Object.assign(d, { status: "running", entered: "send" });
        await phase(ctx, STANDBY, "preparing");
        await expect(phase(ctx, PRIMARY, "publishing")).rejects.toThrow("moved");
        await phase(ctx, STANDBY, "publishing");
      }
      await expect(phase(ctx, d.device_id, "publishing")).rejects.toThrow();
      expect(await sweep(ctx)).toEqual({ moved: [] });
    }
  });
});

test("Codecast shares mobile's list only across its pinned Linux targets, each with its own publication", async () => {
  const t = await seed();
  t.devices.push({ _id: "dev_p", user_id: ME, device_id: PRIMARY }, { _id: "dev_s", user_id: ME, device_id: STANDBY });
  const ctx = ctxFor(t);
  const { standby, ...target } = PROD;
  const publishAll = (device_id: string, root: string) => (publish as any)._handler(ctx, {
    api_token: TOKEN, team_id: TEAM, repository: "codecast-sh/codecast", device_id, root,
    targets: [{ ...target, name: "mobile", standby }, { ...target, name: "desktop" }, { ...target, name: "cli", machine: "cccc3333" }],
  });
  await publishAll(PRIMARY, "/primary");
  expect(t.deploy_targets[1].standby).toEqual([{ machine: "bbbb2222" }]);
  await publishAll(STANDBY, "/second");
  expect(t.deploy_targets[1].standby).toEqual([{ machine: "bbbb2222", device_id: STANDBY, root: "/second" }]);
  expect(t.deploy_targets[2].standby).toBeUndefined();
});

test("the checked-in targets pair two release machines, each standing by for the other, whichever publishes last", async () => {
  const file = Bun.TOML.parse(readFileSync(new URL("../../../.codecast/deploy.toml", import.meta.url), "utf8")) as any;
  const workspace = Bun.TOML.parse(readFileSync(new URL("../../../.codecast/workspace.toml", import.meta.url), "utf8")) as any;
  const targets = parseDeployTargets(file, workspace.ship.deploy).filter(r => ["mobile", "desktop", "cli-finalize"].includes(r.name));
  const phone = targets.find(r => r.name === "mobile")!.machine!;
  const linux = targets.find(r => r.name === "cli-finalize")!.machine!;
  expect(phone).not.toBe(linux);
  for (const order of [[phone, linux], [linux, phone], [phone, linux, "cccc3333"]]) {
    const t = await seed("admin");
    t.devices.push(...[phone, linux, "cccc3333"].map((device_id, i) => ({ _id: `dev_${i}`, user_id: ME, device_id })));
    const ctx = ctxFor(t);
    for (const device_id of order) {
      const sent = await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: "codecast-sh/codecast", device_id, root: "/" + device_id, targets });
      expect(sent.refused).toBeUndefined();
    }
    expect(t.deploy_targets).toHaveLength(3);
    for (const row of t.deploy_targets) {
      const [own, other] = row.name === "cli-finalize" ? [linux, phone] : [phone, linux];
      expect(row).toMatchObject({ device_id: own, root: "/" + own, standby: [{ machine: other, device_id: other, root: "/" + other }] });
    }
  }
});

test("with mobile's list empty and no pin, mobile and desktop follow their publisher", async () => {
  const t = await seed("admin");
  t.devices.push({ _id: "dev_p", user_id: ME, device_id: PRIMARY }, { _id: "dev_s", user_id: ME, device_id: STANDBY });
  const ctx = ctxFor(t);
  const { standby: _standby, machine: _machine, ...target } = PROD as any;
  const targets = [{ ...target, name: "mobile", standby: [] }, { ...target, name: "desktop" }, { ...target, name: "cli-finalize", machine: PRIMARY }];
  for (const device_id of [PRIMARY, STANDBY]) {
    await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: "codecast-sh/codecast", device_id, root: "/" + device_id, targets });
  }
  for (const row of t.deploy_targets) {
    expect(row.standby).toBeUndefined();
    expect(row.device_id).toBe(row.name === "cli-finalize" ? PRIMARY : STANDBY);
  }
});
