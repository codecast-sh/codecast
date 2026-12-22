// Run with bun tests/codex-switch.mjs. Two isolated homes exercise the
// recovery handler, daemon switch command, Python receiver and retry.
// Provider usage, SSH transport, app-server restart and database are simulated.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-flow-"));
try {
  const laptop = root + "/laptop",
    host = root + "/host";
  process.env.CODECAST_DIR = laptop + "/.codecast";
  process.env.CODECAST_CODEX_HOME = laptop + "/.codex";
  for (const dir of [laptop, host])
    for (const sub of ["/.codex", "/.codecast"])
      fs.mkdirSync(dir + sub, { recursive: true, mode: 0o700 });
  const cli = path.resolve(import.meta.dir, "../packages/cli/src") + "/",
    convex = path.resolve(import.meta.dir, "../packages/convex/convex") + "/";
  const accounts = await import(cli + "codexAccounts.ts");
  const { autoSwitchCheck } = await import(convex + "accountSwitch.ts");
  const { makeFakeDb } = await import(convex + "testDb.ts");
  const { AGENT_AUTH_RECEIVER } = await import(
    cli + "remote/agentAuthReceiver.py.ts"
  );
  const { codexAuthHealth } = await import(cli + "remote/agentAuth.ts");
  const { blockAt } = await import(cli + "test-helpers/sourceRegion.ts");
  const now = Date.now();
  const jwt = (c) =>
    "x." + Buffer.from(JSON.stringify(c)).toString("base64url") + ".x";
  const grant = (name) =>
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        account_id: name,
        id_token: jwt({ email: name + "@example.org" }),
        access_token: jwt({ exp: Math.floor(now / 1000) + 3600 }),
        refresh_token: "fixture",
      },
      last_refresh: new Date(now - (name === "next" ? 60000 : 0)).toISOString(),
    });
  for (const name of ["next", "current"]) {
    fs.writeFileSync(laptop + "/.codex/auth.json", grant(name));
    accounts.saveCodexProfile(name);
  }
  fs.writeFileSync(
    host + "/.codecast/config.json",
    JSON.stringify({ user_id: "users_owner", auth_token: "fixture" }),
  );
  function push() {
    const gate = codexAuthHealth(accounts.readActiveCodexAuth());
    assert(gate.ship);
    const bundle = {
      origin: {
        user_id: "users_owner",
        device_id: "mac",
        pushed_at: new Date().toISOString(),
      },
      files: [
        {
          path: "~/.codex/auth.json",
          content: gate.ship,
          mode: 384,
          last_refresh: gate.lastRefresh,
        },
      ],
      absent: [],
      codexTrustPaths: [],
    };
    const r = Bun.spawnSync(["python3", "-c", AGENT_AUTH_RECEIVER], {
      env: { ...process.env, HOME: host, CODECAST_DIR: host + "/.codecast" },
      stdin: Buffer.from(JSON.stringify(bundle)),
    });
    assert.equal(r.exitCode, 0, r.stderr.toString());
    assert.equal(
      fs.readFileSync(host + "/.codex/auth.json", "utf8"),
      gate.ship,
    );
  }
  push();
  async function meters() {
    await accounts.refreshCodexUsageSnapshots({
      minIntervalMs: 0,
      backendFetch: async () => null,
      rpcFetch: async (home) => ({
        rateLimits: {
          limitId: "codex",
          primary: {
            usedPercent:
              JSON.parse(
                fs.readFileSync(
                  (home || laptop + "/.codex") + "/auth.json",
                  "utf8",
                ),
              ).tokens.account_id === "next"
                ? 15
                : 100,
            windowDurationMins: 300,
            resetsAt: Math.floor(now / 1000) + 3600,
          },
        },
      }),
    });
  }
  await meters();
  const inventory = () => ({
    ...accounts.getCodexAccountsHeartbeatPayload(),
    can_switch: true,
  });
  const device = {
    _id: "devices_primary",
    user_id: "users_owner",
    device_id: "mac",
    last_seen: now,
    cc_auto_continue: true,
    cc_auto_switch: true,
    cc_auto_switch_state: {},
    codex_accounts: inventory(),
  };
  const remote = {
    _id: "devices_remote",
    device_id: "host",
    user_id: "users_owner",
    is_remote: true,
    last_seen: now,
    codex_accounts: inventory(),
  };
  const tables = {
    devices: [device, remote],
    conversations: [
      {
        _id: "conversations_test",
        user_id: "users_owner",
        session_id: "session-test",
        agent_type: "codex",
        owner_device_id: "host",
        pending_api_error: true,
        pending_api_error_kind: "limit",
        pending_api_error_at: now - 30000,
        updated_at: now - 30000,
      },
    ],
    daemon_commands: [],
    pending_messages: [],
  };
  const run = () =>
    autoSwitchCheck._handler(
      {
        db: makeFakeDb(tables),
        scheduler: { runAt: async () => {}, runAfter: async () => {} },
      },
      { user_id: "users_owner" },
    );
  const chosen = await run();
  assert.equal(chosen.acted, "codex_switch");
  const src = fs.readFileSync(cli + "daemon.ts", "utf8");
  const body = blockAt(src, src.indexOf('      case "switch_account": {')).text;
  let refreshed, transferred;
  const deps = {
    isRemoteDevice: () => false,
    codexUsageRefreshInFlight: false,
    switchCodexAccount: accounts.switchCodexAccount,
    settleCodexMain: async () => {},
    pushAgentAuthToRemoteHosts: () =>
      (transferred = Promise.resolve().then(push)),
    maintainCodexUsageSnapshot: () => (refreshed = meters()),
    sendHeartbeat: async () => {},
  };
  const exec = new Function(
    ...Object.keys(deps),
    new Bun.Transpiler({ loader: "ts" }).transformSync(
      'return async function(commandArgs){let result,error;switch("switch_account"){' +
        body +
        "}return {result,error}}",
    ),
  );
  const out = await exec(...Object.values(deps))(
    tables.daemon_commands[0].args,
  );
  assert.equal(out.error, undefined);
  await Promise.all([refreshed, transferred]);
  assert.equal(
    JSON.parse(fs.readFileSync(host + "/.codex/auth.json", "utf8")).tokens
      .account_id,
    "next",
  );
  device.codex_accounts = inventory();
  device.cc_auto_switch_state.last_action_at = now - 600000;
  assert.equal((await run()).acted, "wait");
  assert.equal(tables.pending_messages.length, 0);
  const received = accounts.decodeCodexAuth(
    fs.readFileSync(host + "/.codex/auth.json", "utf8"),
  );
  remote.codex_accounts = {
    active_email: received.email,
    active_uuid: received.account_id,
    profiles: [],
  };
  assert.equal((await run()).acted, "codex_continue");
  assert.equal(tables.pending_messages.length, 1);
  console.log("Verified primary and host on next, one pending continue");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
