import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  FLEET_GATE_ACCOUNT,
  FLEET_MIN_ACCESS_MS,
  argvOnLaunchAccount,
  fleetBearer,
  fleetLoginDead,
  maintainFleetStore,
  moveFleetToFallback,
  setLaunchProfile,
  fleetStoreDir,
  invalidateAccountsCache,
  launchAccountPrefix,
  SUBSCRIPTION_KEY_UNSET,
  ACCOUNT_LAUNCH_UNSET,
  launchProfileName,
  putFleetOn,
  readFleetState,
  listProfiles,
  writeAccountToken,
  drawsPool,
  fleetStoreEnabled,
  fleetStoreLaunches,
  getAccountsHeartbeatPayload,
  switchFleetTo,
  startAccountProblem,
  heldStartArgs,
  assertOwnTokenName,
} from "./ccAccounts.js";
import { recordAccountStart, refuseAccountStart, refusedStart, releaseAccountStart } from "./accountStartHold.js";
import { launchedOnCurrentFleet, paneOnCurrentFleet } from "./ccLiveGate.js";
import { hostArgv } from "./claudeSdk/client.js";
import { fleetStoreStamp } from "./accountCopyResume.js";
import { removePoolProfile } from "./ccPool.js";
import { refreshUsageSnapshots } from "./ccUsagePoll.js";
import { fallbackProfiles } from "@codecast/shared/contracts";
import { resumePinFor } from "../../convex/convex/ccAccountsShared";
import { blockedLanes, loginMachine, type LaneDevice } from "../../web/lib/blockedLanes";

// The fleet store (see "Fleet store" in ccAccounts.ts) against a sandboxed
// $HOME with the file-backed store, so nothing touches the real keychain.
const TOKEN = "sk-ant-oat01-" + "a".repeat(90);

describe("fleet store (sandboxed $HOME)", () => {
  let home: string;
  const savedEnv: Record<string, string | undefined> = {};
  const now = Date.now();

  const login = (accessToken: string, expiresAt: number) => ({
    claudeAiOauth: { accessToken, refreshToken: "refresh-secret", expiresAt, scopes: ["user:inference", "user:profile"], subscriptionType: "max" },
  });

  const save = (name: string, cred: unknown) =>
    fs.writeFileSync(path.join(home, ".codecast", "cc-accounts", `${name}.json`), JSON.stringify({ credentials: cred, oauthAccount: {}, saved_at: 1 }));

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-fleet-test-"));
    for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_DIR", "CODECAST_CC_FLEET", "CODECAST_REMOTE_DEVICE"]) savedEnv[k] = process.env[k];
    process.env.HOME = home;
    process.env.PATH = path.join(home, "empty-path");
    process.env.CC_ACCOUNTS_FORCE_FILE = "1";
    delete process.env.CODECAST_DIR;
    delete process.env.CODECAST_CC_FLEET;
    process.env.CODECAST_REMOTE_DEVICE = "0";
    const cfg = path.join(home, ".codecast");
    fs.mkdirSync(path.join(cfg, "cc-accounts"), { recursive: true });
    fs.writeFileSync(path.join(cfg, "cc-accounts.json"), JSON.stringify({
      profiles: {
        tok: { email: "tok@x.com", uuid: "u-tok", tier: "default_claude_max_20x", subscription: "max", saved_at: 1 },
        live: { email: "live@x.com", uuid: "u-live", subscription: "max", saved_at: 1 },
        lapsing: { email: "lapsing@x.com", uuid: "u-lapsing", saved_at: 1 },
        dead: { email: "dead@x.com", uuid: "u-dead", saved_at: 1, login_expired_at: 1 },
      },
    }));
    save("live", login("access-live", now + 6 * 3_600_000));
    save("lapsing", login("access-lapsing", now + FLEET_MIN_ACCESS_MS / 2));
    save("dead", login("access-dead", now + 6 * 3_600_000));
    writeAccountToken("tok", TOKEN);
    invalidateAccountsCache();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
    invalidateAccountsCache();
  });

  it("carries a setup-token when there is one, else a live login's access token, never a refresh token", () => {
    const tok = fleetBearer("tok", null, now)!;
    expect(tok.via).toBe("token");
    expect(JSON.parse(tok.blob).claudeAiOauth.accessToken).toBe(TOKEN);

    const liveLogin = JSON.stringify(login("access-live", now + 6 * 3_600_000));
    const live = fleetBearer("live", liveLogin, now)!;
    expect(live.via).toBe("login");
    const oauth = JSON.parse(live.blob).claudeAiOauth;
    expect(oauth.accessToken).toBe("access-live");
    expect(oauth.refreshToken).toBeUndefined();

    expect(fleetBearer("lapsing", JSON.stringify(login("x", now + FLEET_MIN_ACCESS_MS / 2)), now)).toBeNull();
    expect(fleetBearer("dead", liveLogin, now)).toBeNull();
  });

  it("putting a profile on the store records it as the fleet, and sessions with no pin launch on the store", async () => {
    await putFleetOn("live", now);
    const stored = JSON.parse(fs.readFileSync(path.join(fleetStoreDir(), ".credentials.json"), "utf-8"));
    expect(stored.claudeAiOauth.accessToken).toBe("access-live");
    expect(stored.claudeAiOauth.refreshToken).toBeUndefined();
    expect(readFleetState()?.profile).toBe("live");
    expect(launchProfileName(now)).toBe("live");

    const fleet = launchAccountPrefix(undefined);
    expect(fleet.account).toBe(FLEET_GATE_ACCOUNT);
    expect(fleet.prefix).toContain("cc-fleet.env");
    expect(fs.readFileSync(path.join(home, ".codecast", "cc-fleet.env"), "utf-8")).toContain(fleetStoreDir());

    const shell = Bun.spawnSync(["/bin/bash", "-c", `${fleet.prefix}echo "key=\${ANTHROPIC_API_KEY-none} auth=\${ANTHROPIC_AUTH_TOKEN-none} oauth=\${CLAUDE_CODE_OAUTH_TOKEN-none}"`], {
      env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-api03-stray", ANTHROPIC_AUTH_TOKEN: "stray", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-stray" },
    });
    expect(shell.stdout.toString().trim()).toBe("key=none auth=none oauth=none");

    // A person's pin still sources that profile.
    const pinned = launchAccountPrefix("tok");
    expect(pinned.prefix.startsWith(ACCOUNT_LAUNCH_UNSET)).toBe(true);
    const pinnedShell = Bun.spawnSync(["/bin/bash", "-c", `${pinned.prefix}echo "\${CLAUDE_CODE_OAUTH_TOKEN-none}"`], {
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-stray" },
    });
    expect(pinnedShell.stdout.toString().trim()).toBe(TOKEN);
    expect(pinned.account).toBe("tok");
    expect(pinned.prefix).not.toContain("cc-fleet.env");

    // A token inherited from the tmux server or a shell rc outranks the store:
    // the store launch drops it, and a pin still runs on its own token.
    const launchedEnv = (prefix: string) =>
      spawnSync("/bin/bash", ["-c", `${prefix}echo "tok=\${CLAUDE_CODE_OAUTH_TOKEN:-} store=\${CLAUDE_SECURESTORAGE_CONFIG_DIR:-}"`], {
        env: { ...process.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: "", CLAUDE_CODE_OAUTH_TOKEN: "inherited-spent-account" },
        encoding: "utf-8",
      }).stdout.trim();
    expect(launchedEnv(fleet.prefix)).toBe(`tok= store=${fleetStoreDir()}`);
    expect(launchedEnv(pinned.prefix)).toBe(`tok=${TOKEN} store=`);

    await putFleetOn("tok", now);
    expect(JSON.parse(fs.readFileSync(path.join(fleetStoreDir(), ".credentials.json"), "utf-8")).claudeAiOauth.accessToken).toBe(TOKEN);
    expect(launchProfileName(now)).toBe("tok");
  });

  // A running Claude Code keeps the credential it launched with: a pane started
  // while the store carried a spent account still spends it after the store
  // moves, so a recovery continue into it re-parked on the old account's week
  // (49 sessions on pool-arc, 2026-12-20). The store records when it changed
  // account, and a pane counts as following it only when launched since.
  it("records when the store changed account, and a pane launched before then does not follow it", async () => {
    await putFleetOn("live", now);
    const onLive = readFleetState()!.profile_since!;
    expect(onLive).toBeGreaterThanOrEqual(now);
    // Rewriting the same account (a refreshed bearer) is not a change.
    await putFleetOn("live", now + 60_000);
    expect(readFleetState()?.profile_since).toBe(onLive);
    const paneOnLive = now + 30_000;
    expect(launchedOnCurrentFleet(paneOnLive, readFleetState())).toBe(true);

    await putFleetOn("tok", now + 120_000);
    expect(readFleetState()?.profile_since).toBe(now + 120_000);
    expect(launchedOnCurrentFleet(paneOnLive, readFleetState())).toBe(false);
    expect(launchedOnCurrentFleet(now + 120_000, readFleetState())).toBe(true);
    // A pane adopted from tmux has no launch time: it may hold any account.
    expect(launchedOnCurrentFleet(undefined, readFleetState())).toBe(false);
    // A state written before the field existed proves no change.
    expect(launchedOnCurrentFleet(undefined, { profile: "tok", via: "token", expires_at: now, written_at: now })).toBe(true);
  });

  // The call's `now` is taken before the store is written, and a pane can
  // launch on the old blob in between (a keychain read, a token refresh).
  it("stamps the account change after the store is written, not at the call's start", async () => {
    await putFleetOn("live", now);
    const callStart = Date.now() - 5_000;
    const launchedDuringCall = callStart + 1_000;
    await putFleetOn("tok", callStart);
    expect(readFleetState()!.profile_since!).toBeGreaterThan(launchedDuringCall);
    expect(launchedOnCurrentFleet(launchedDuringCall, readFleetState())).toBe(false);
  });

  // switch_account keeps a live follower only when it runs on the store's
  // account now; every other live pane restarts so its continue lands there.
  it("after a move, only a store pane launched since the move still follows it", async () => {
    await putFleetOn("live", now);
    await putFleetOn("tok", now + 120_000);
    const state = readFleetState();
    expect(paneOnCurrentFleet({ account: FLEET_GATE_ACCOUNT, since: now + 30_000 }, state)).toBe(false);
    expect(paneOnCurrentFleet({ account: FLEET_GATE_ACCOUNT, since: now + 180_000 }, state)).toBe(true);
    // Launched on the store, launch time unknown (adopted from tmux).
    expect(paneOnCurrentFleet({ account: FLEET_GATE_ACCOUNT }, state)).toBe(false);
    // Pinned to a profile, or on the keychain login, however recent.
    expect(paneOnCurrentFleet({ account: "live", since: now + 180_000 }, state)).toBe(false);
    expect(paneOnCurrentFleet({ since: now + 180_000 }, state)).toBe(false);
    // A live process the gate has no record of.
    expect(paneOnCurrentFleet(undefined, state)).toBe(false);
  });

  it("a cloud host drops a launch account of its own and launches on the pushed login", () => {
    process.env.CODECAST_REMOTE_DEVICE = "1";
    setLaunchProfile("tok", undefined, now);
    expect(fs.existsSync(path.join(home, ".codecast", "cc-launch.json"))).toBe(true);
    expect(launchProfileName(now)).toBeUndefined();
    expect(fs.existsSync(path.join(home, ".codecast", "cc-launch.json"))).toBe(false);
    expect(launchAccountPrefix(undefined)).toEqual({ prefix: SUBSCRIPTION_KEY_UNSET, account: undefined });
  });

  describe("a cloud host drawing on the pool", () => {
    const POOL = "sk-ant-oat01-" + "p".repeat(90);
    const addCopy = (name: string, email: string, shareId: string, own?: boolean) => {
      writeAccountToken(name, POOL);
      const index = JSON.parse(fs.readFileSync(path.join(home, ".codecast", "cc-accounts.json"), "utf-8"));
      index.profiles[name] = { email, saved_at: 1, pool_share_id: shareId, ...(own !== undefined ? { pool_own: own } : {}) };
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify(index));
      invalidateAccountsCache();
    };

    it("without a copy keeps the pushed login: no fleet store, no launch account", async () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      expect(drawsPool()).toBe(false);
      expect(fleetStoreEnabled()).toBe(false);
      expect(await maintainFleetStore(now)).toBeNull();
      expect(readFleetState()).toBeNull();
    });

    it("launches its sessions on a pool copy through the fleet store, and the heartbeat reports it", async () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      addCopy("pool-a", "a@x.com", "account_shares_a");
      expect(fleetStoreEnabled()).toBe(true);
      const did = await maintainFleetStore(now);
      expect(did).toContain("from the pool");
      // Only a pool copy, never one of the host's own profiles or its pushed login.
      expect(readFleetState()?.profile).toBe("pool-a");
      expect(launchProfileName(now)).toBe("pool-a");
      expect(JSON.parse(fs.readFileSync(path.join(fleetStoreDir(), ".credentials.json"), "utf-8")).claudeAiOauth.accessToken).toBe(POOL);
      expect(launchAccountPrefix(undefined).account).toBe(FLEET_GATE_ACCOUNT);
      // Recovery sees the host's account: the inventory names the fleet's copy.
      expect(getAccountsHeartbeatPayload()).toMatchObject({ fleet_store: true, launch_profile: "pool-a" });
      // The server's switch moves it like any fleet machine.
      addCopy("pool-b", "b@x.com", "account_shares_b");
      expect((await switchFleetTo("pool-b", now)).mode).toBe("fleet");
      expect(launchProfileName(now)).toBe("pool-b");
    });

    it("a teammate's user on a team machine, signed into nothing, starts on a pool copy it holds", async () => {
      const indexPath = path.join(home, ".codecast", "cc-accounts.json");
      fs.writeFileSync(indexPath, JSON.stringify({ profiles: {} }));
      invalidateAccountsCache();
      expect(await maintainFleetStore(now, { teamMachine: true })).toBeNull();
      addCopy("pool-a", "a@x.com", "account_shares_a");
      expect(await maintainFleetStore(now, { teamMachine: true })).toContain("from the pool");
      expect(launchProfileName(now)).toBe("pool-a");
      expect(getAccountsHeartbeatPayload()).toMatchObject({ fleet_store: true, launch_profile: "pool-a" });
    });

    it("a laptop holding team copies with no readable login never moves onto a colleague's account", async () => {
      const indexPath = path.join(home, ".codecast", "cc-accounts.json");
      fs.writeFileSync(indexPath, JSON.stringify({ profiles: {} }));
      invalidateAccountsCache();
      addCopy("pool-a", "a@x.com", "account_shares_a");
      expect(await maintainFleetStore(now, { teamMachine: false })).toBeNull();
      expect(readFleetState()).toBeNull();
      expect(launchProfileName(now)).toBeUndefined();
    });

    it("a signed-out Mac starts on its owner's own pooled account, never on a colleague's", async () => {
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: {} }));
      invalidateAccountsCache();
      addCopy("pool-colleague", "a@x.com", "account_shares_a", false);
      expect(await maintainFleetStore(now, { teamMachine: false })).toBeNull();
      addCopy("pool-mine", "b@x.com", "account_shares_b", true);
      expect(await maintainFleetStore(now, { teamMachine: false })).toContain("from its owner's pool");
      expect(launchProfileName(now)).toBe("pool-mine");
      expect(getAccountsHeartbeatPayload()).toMatchObject({ fleet_store: true, launch_profile: "pool-mine" });
    });

    it("the stub /logout leaves, or a credential with no Claude login in it, is a signed-out Mac", async () => {
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      for (const left of [login("", 0), { mcpOAuth: { server: { accessToken: "x" } } }]) {
        fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: {} }));
        fs.rmSync(path.join(home, ".codecast", "cc-launch.json"), { force: true });
        invalidateAccountsCache();
        addCopy("pool-mine", "b@x.com", "account_shares_b", true);
        const blob: any = left;
        if (blob.claudeAiOauth) blob.claudeAiOauth.refreshToken = "";
        fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify(blob));
        expect(await maintainFleetStore(now, { teamMachine: false })).toContain("from its owner's pool");
      }
    });

    it("a signed-out Mac whose owner's account is refused never moves onto a colleague's", async () => {
      const refuse = () => {
        const file = path.join(home, ".codecast", "cc-accounts.json");
        const index = JSON.parse(fs.readFileSync(file, "utf-8"));
        index.profiles["pool-mine"].access_refused_at = now;
        fs.writeFileSync(file, JSON.stringify(index));
        invalidateAccountsCache();
      };
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: {} }));
      invalidateAccountsCache();
      addCopy("pool-mine", "b@x.com", "account_shares_b", true);
      await maintainFleetStore(now, { teamMachine: false });
      addCopy("pool-colleague", "a@x.com", "account_shares_a", false);
      refuse();
      await maintainFleetStore(now, { teamMachine: false });
      expect(launchProfileName(now)).toBe("pool-mine");
      addCopy("pool-mine-2", "c@x.com", "account_shares_c", true);
      expect(await maintainFleetStore(now, { teamMachine: false })).toContain("refuses subscription access");
      expect(launchProfileName(now)).toBe("pool-mine-2");
    });

    /** A Mac logged out of "me", with its leftover activation stamp and its owner's pooled account spent for a day. */
    const loggedOut = (me: { percent?: number; stamped?: boolean; fable?: number }) => {
      const dir = path.join(home, ".codecast");
      const weekly = (percent: number) => ({ fetched_at: now, weekly: { percent, resets_at: now + 86_400_000 } });
      fs.writeFileSync(path.join(dir, "cc-accounts.json"), JSON.stringify({ profiles: { me: { email: "me@x.com", uuid: "u-me", saved_at: 1, login_expired_at: 1 } } }));
      if (me.stamped !== false) fs.writeFileSync(path.join(dir, "cc-active.json"), JSON.stringify({ key: "u-me", since: 1 }));
      fs.writeFileSync(path.join(dir, "cc-usage.json"), JSON.stringify({
        accounts: { "b@x.com": weekly(100), ...(me.percent !== undefined ? { "u-me": { ...weekly(me.percent), ...(me.fable ? { weekly_scoped: { label: "Fable", percent: me.fable, resets_at: now + 86_400_000 } } : {}) } } : {}) },
      }));
      invalidateAccountsCache();
      addCopy("pool-mine", "b@x.com", "account_shares_b", true);
    };
    /** What the blocked banner says of a session stopped there, from the daemon's own heartbeat. */
    const bannerLane = (...models: string[]) => {
      const device = { device_id: "mac", label: "Mac", is_remote: false, online: true, ...getAccountsHeartbeatPayload()! } as LaneDevice;
      return blockedLanes({ sessions: (models.length ? models : [undefined]).map((model, i) => ({ _id: `s${i || ""}`, owner_device_id: "mac", pending_api_error_kind: "auth", model })), executorFor: () => device, loginMachineFor: loginMachine([device], now), pool: [], now })[0];
    };

    it("a logged-out Mac whose own account has room keeps its sign-in after the daemon's tick", async () => {
      for (const me of [{ percent: 10 }, {}, { percent: 10, stamped: false }]) {
        fs.rmSync(path.join(home, ".codecast", "cc-active.json"), { force: true });
        loggedOut(me);
        for (const tick of [0, 1, 2]) {
          if (tick) await maintainFleetStore(now, { teamMachine: false });
          expect([bannerLane().state, bannerLane().resumesOn, bannerLane().signIn?.sessionIds]).toEqual(["wait", "b@x.com", ["s"]]);
        }
        expect(launchProfileName(now)).toBeUndefined();
      }
      // Claude's config still names another saved login, dead and spent: the daemon waits, so the banner must ask.
      const index = JSON.parse(fs.readFileSync(path.join(home, ".codecast", "cc-accounts.json"), "utf-8"));
      const usage = JSON.parse(fs.readFileSync(path.join(home, ".codecast", "cc-usage.json"), "utf-8"));
      const configFile = path.join(home, ".claude.json");
      for (const [reserved, waits] of [[undefined, true], ["reviews", false]] as const) {
        index.profiles.x = { email: "x@x.com", uuid: "u-x", saved_at: 1, login_expired_at: 1 };
        index.profiles.me.reserved_for = reserved;
        usage.accounts["u-x"] = usage.accounts["b@x.com"];
        fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify(index));
        fs.writeFileSync(path.join(home, ".codecast", "cc-usage.json"), JSON.stringify(usage));
        fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { emailAddress: "x@x.com", accountUuid: "u-x" } }));
        invalidateAccountsCache();
        expect(getAccountsHeartbeatPayload()?.active_email).toBe("x@x.com");
        await maintainFleetStore(now, { teamMachine: false });
        expect([launchProfileName(now), bannerLane().signIn?.email]).toEqual(waits ? [undefined, "me@x.com"] : ["pool-mine", undefined]);
      }
      fs.rmSync(configFile);
      fs.rmSync(path.join(home, ".codecast", "cc-launch.json"), { force: true });
      // Once the pooled account has room again the Mac starts on it by itself.
      fs.rmSync(path.join(home, ".codecast", "cc-usage.json"));
      invalidateAccountsCache();
      await maintainFleetStore(now, { teamMachine: false });
      expect(launchProfileName(now)).toBe("pool-mine");
    });

    it("one model's spent week on the login never leaves the Mac waiting with no sign-in, whatever its sessions run", async () => {
      loggedOut({ percent: 10, fable: 100 });
      await maintainFleetStore(now, { teamMachine: false });
      expect(launchProfileName(now)).toBeUndefined();
      const fable = "claude-fable-5-2", sonnet = "claude-sonnet-5-6";
      for (const models of [[], [sonnet], [fable], [sonnet, sonnet, fable]]) {
        expect([bannerLane(...models).state, bannerLane(...models).signIn?.email]).toEqual(["wait", "me@x.com"]);
      }
    });

    it("a Mac logged out of a spent login starts on its owner's spent account, never on a colleague's with room", async () => {
      loggedOut({ percent: 100 });
      addCopy("pool-colleague", "a@x.com", "account_shares_a", false);
      expect(await maintainFleetStore(now, { teamMachine: false })).toContain('"me" is signed out');
      expect(launchProfileName(now)).toBe("pool-mine");
      expect(bannerLane().signIn).toBeUndefined();
    });

    it("a dead login hands over to the pool's copy of the same account", async () => {
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: { me: { email: "b@x.com", saved_at: 1, login_expired_at: 1 } } }));
      invalidateAccountsCache();
      addCopy("pool-mine", "b@x.com", "account_shares_b", true);
      setLaunchProfile("me", undefined, now);
      expect((await moveFleetToFallback("me", now, { ownOnly: true }))?.profile).toBe("pool-mine");
    });

    it("a Mac signed into its own login stays on it whatever copies it holds", async () => {
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: {} }));
      invalidateAccountsCache();
      addCopy("pool-mine", "b@x.com", "account_shares_b", true);
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify(login("access-own", now + 6 * 3_600_000)));
      expect(await maintainFleetStore(now, { teamMachine: false })).toBeNull();
      expect(readFleetState()).toBeNull();
    });

    it("never keeps one of its own profiles as the launch account", () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      addCopy("pool-a", "a@x.com", "account_shares_a");
      setLaunchProfile("tok", undefined, now);
      expect(launchProfileName(now)).toBeUndefined();
    });

    it("its last copy going returns it to the pushed login", async () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      addCopy("pool-a", "a@x.com", "account_shares_a");
      await maintainFleetStore(now);
      expect(await removePoolProfile("pool-a", now)).toContain("emptied the fleet store");
      expect(fleetStoreEnabled()).toBe(false);
      expect(launchProfileName(now)).toBeUndefined();
      expect(launchAccountPrefix(undefined)).toEqual({ prefix: SUBSCRIPTION_KEY_UNSET, account: undefined });
    });

    it("moves to the next copy when one is taken back", async () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      addCopy("pool-a", "a@x.com", "account_shares_a");
      addCopy("pool-b", "b@x.com", "account_shares_b");
      await putFleetOn("pool-a", now);
      await removePoolProfile("pool-a", now);
      expect(readFleetState()?.profile).toBe("pool-b");
      expect(launchProfileName(now)).toBe("pool-b");
    });

    // A switch names the hand-installed profile (no share id). The next tick
    // used to drop that launch and reseed onto whichever pool copy had a
    // measured meter. The same email's copy is the account the switch asked for.
    it("stays on the pool copy of the account it was switched to", async () => {
      process.env.CODECAST_REMOTE_DEVICE = "1";
      addCopy("pool-extra", "m@x.com", "account_shares_m");
      addCopy("pool-other", "o@x.com", "account_shares_o");
      writeAccountToken("hand", TOKEN);
      const indexPath = path.join(home, ".codecast", "cc-accounts.json");
      const index = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
      index.profiles.hand = { email: "M@x.com", saved_at: 1 };
      fs.writeFileSync(indexPath, JSON.stringify(index));
      fs.writeFileSync(path.join(home, ".codecast", "cc-usage.json"), JSON.stringify({
        accounts: {
          "o@x.com": {
            fetched_at: now,
            session: { percent: 10, resets_at: now + 3_600_000 },
            weekly: { percent: 10, resets_at: now + 86_400_000 },
          },
        },
      }));
      invalidateAccountsCache();

      const switched = await switchFleetTo("hand", now);
      expect(switched.to).toBe("pool-extra");
      expect(switched.mode).toBe("fleet");
      expect(readFleetState()?.profile).toBe("pool-extra");
      expect(launchProfileName(now)).toBe("pool-extra");

      setLaunchProfile("hand", undefined, now);
      const did = await maintainFleetStore(now);
      expect(did).toContain("pool-extra");
      expect(readFleetState()?.profile).toBe("pool-extra");
      expect(launchProfileName(now)).toBe("pool-extra");

      await expect(switchFleetTo("tok", now)).rejects.toThrow(/pool copy/);
      expect(readFleetState()?.profile).toBe("pool-extra");
    });

    describe("a session that names a pooled copy", () => {
      const asked = (name: string) => startAccountProblem({ cc_account: name, cc_account_required: true });
      /** The credential variables a launch leaves in the process, by name and value. A leftover login must not survive. */
      const carried = (prefix: string, argv?: string[]) => {
        const env = { HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "leftover", ANTHROPIC_API_KEY: "leftover" };
        const r = argv ? spawnSync(argv[0], argv.slice(1), { env, encoding: "utf-8" }) : spawnSync("/bin/bash", ["-c", `${prefix}env`], { env, encoding: "utf-8" });
        return Object.fromEntries(r.stdout.split("\n").filter((l) => /^(CLAUDE_|ANTHROPIC_|CODECAST_CC_)/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
      };

      beforeEach(() => {
        process.env.CODECAST_REMOTE_DEVICE = "1";
        addCopy("pool-a", "a@x.com", "account_shares_a");
        addCopy("pool-b", "b@x.com", "account_shares_b");
      });

      it("runs on the shared store when the store carries that copy, in a pane and on the SDK", async () => {
        await putFleetOn("pool-a", now);
        expect(asked("pool-a")).toBeNull();
        const launch = launchAccountPrefix("pool-a", undefined, { now });
        expect(launch.account).toBe(FLEET_GATE_ACCOUNT);
        expect(fleetStoreStamp(launch.prefix)).toBe("1");
        expect(carried(launch.prefix)).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: fleetStoreDir() });
        // The SDK host is cast itself wrapped in the same prefix; `env` stands in for it.
        expect(carried("", hostArgv(["/usr/bin/env", "-u", "NONE", "bash", "-c", "env"], "spec", launch.prefix))).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: fleetStoreDir() });
      });

      it("is refused at a new start when the store carries another copy, naming the account the machine runs on", async () => {
        await putFleetOn("pool-b", now);
        expect(asked("pool-a")).toBe('account "pool-a" is a pooled copy, and this machine runs on "pool-b" now. Start without --account, or move the machine first: cast accounts use pool-a');
        expect(asked("pool-b")).toBeNull();
      });

      it("held for its account, starts on what the store carries now, and still waits for a login of the machine's own", async () => {
        const start = (cc_account: string) => ({ conversation_id: "c1", model: "opus", cc_account, cc_account_required: true });
        // Nothing on the store: there is no account to start on.
        expect(heldStartArgs(start("pool-a"))).toEqual({ problem: expect.stringContaining("carries none now") });
        await putFleetOn("pool-b", now);
        const onStore = (cc_account_left: string) => ({ args: { conversation_id: "c1", model: "opus", cc_account_left } });
        expect(heldStartArgs(start("pool-a"))).toEqual(onStore("pool-a"));
        // The laptop's name for an account this machine saved as a pooled copy ("mike" for "pool-mike-2").
        expect(heldStartArgs(start("mike"))).toEqual(onStore("mike"));
        expect(heldStartArgs(start("pool-b"))).toEqual({ args: start("pool-b") });
        fs.rmSync(path.join(home, ".codecast", "cc-accounts", "lapsing.json"));
        invalidateAccountsCache();
        expect(heldStartArgs(start("lapsing"))).toEqual({ problem: expect.stringContaining('account "lapsing" has no launch credential') });
      });

      it("runs a start refused here on the store's account, but not one saved before refusals were dated", async () => {
        await putFleetOn("pool-b", now);
        const ran: string[] = [];
        const daemon = {
          readConfig: () => ({}) as any, forgetProcessedCommand: () => {}, primedClaims: new Map(), started: () => ran.length > 0,
          executeCommandBatch: async (cmds: Array<{ args?: string }>) => { ran.push(...cmds.map((c) => c.args!)); },
        };
        const args = (conversation_id: string) => ({ conversation_id, model: "opus", cc_account: "pool-a", cc_account_required: true });
        recordAccountStart("held-old", { id: "cmd-old", args: JSON.stringify(args("held-old")) });
        await expect(releaseAccountStart("held-old", null, daemon)).rejects.toThrow("pool-a");
        expect(ran).toEqual([]);
        expect(refusedStart("held-old")?.id).toBe("cmd-old");
        expect(refuseAccountStart("cmd-new", args("held-new"), "held-new", null, () => {})).toContain("Not started");
        expect(await releaseAccountStart("held-new", null, daemon)).toBe(true);
        expect(ran.map((a) => JSON.parse(a))).toEqual([{ conversation_id: "held-new", model: "opus", cc_account_left: "pool-a", owner_only: true }]);
        expect(refusedStart("held-new")).toBeNull();
      });

      it("keeps a run pinned by its trigger waiting for its account when the store has moved on, and names it to nobody", async () => {
        await putFleetOn("pool-b", now);
        const ran: string[] = [];
        const said: string[] = [];
        const sync = { setSessionError: async (_id: string, error: string) => { said.push(error); } };
        const daemon = {
          readConfig: () => ({}) as any, forgetProcessedCommand: () => {}, primedClaims: new Map(), started: () => ran.length > 0,
          executeCommandBatch: async (cmds: Array<{ args?: string }>) => { ran.push(...cmds.map((c) => c.args!)); },
        };
        const args = { conversation_id: "held-pin", model: "opus", cc_account: "pool-a", cc_account_required: true, cc_pin_fixed: true };
        refuseAccountStart("cmd-pin", args, "held-pin", sync, () => {});
        await expect(releaseAccountStart("held-pin", sync, daemon)).rejects.toThrow("the account this trigger is pinned to");
        expect(ran).toEqual([]);
        expect(refusedStart("held-pin")).toMatchObject({ id: "cmd-pin", args: JSON.stringify(args) });
        expect(said.join(" ")).not.toContain("pool-a");
        // Its own account is back on the store: the start runs, on that account.
        await putFleetOn("pool-a", now);
        expect(await releaseAccountStart("held-pin", sync, daemon)).toBe(true);
        expect(ran.map((a) => JSON.parse(a))).toEqual([{ ...args, owner_only: true }]);
      });

      it("restarts on the store when the store carries another copy, and says so", async () => {
        await putFleetOn("pool-b", now);
        const said: string[] = [];
        const launch = launchAccountPrefix("pool-a", (m) => said.push(m), { now });
        expect(launch.account).toBe(FLEET_GATE_ACCOUNT);
        expect(carried(launch.prefix)).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: fleetStoreDir() });
        expect(said).toEqual(['cc_account "pool-a" is a pooled copy this machine is not running on — launching on "pool-b"']);
      });

      it("is refused at a new start, and restarts like a session that names none, while the store is empty or lapsed", async () => {
        const check = (at: number) => {
          expect(asked("pool-a")).toContain('account "pool-a" is a pooled copy, and this machine\'s shared account store carries none now');
          expect(launchAccountPrefix("pool-a", undefined, { now: at })).toEqual(launchAccountPrefix(undefined, undefined, { now: at }));
        };
        check(now);
        await putFleetOn("pool-a", now);
        const file = path.join(fleetStoreDir(), "state.json");
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), expires_at: now - 1 }));
        check(now);
      });

      it("restarts on the store after its copy was taken back, or on a machine that never had it", async () => {
        await putFleetOn("pool-a", now);
        await removePoolProfile("pool-a", now);
        expect(readFleetState()?.profile).toBe("pool-b");
        for (const name of ["pool-a", "pool-elsewhere"]) {
          const said: string[] = [];
          const launch = launchAccountPrefix(name, (m) => said.push(m), { now });
          expect(launch.account).toBe(FLEET_GATE_ACCOUNT);
          expect(fleetStoreStamp(launch.prefix)).toBe("1");
          expect(carried(launch.prefix)).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: fleetStoreDir() });
          expect(said).toEqual([`cc_account "${name}" is not saved on this machine — launching on "pool-b"`]);
          expect(asked(name)).toContain(`no saved account named "${name}" on this machine`);
        }
      });

      describe("judged by the server from what the machine reports", () => {
        /** A restart end to end: the machine's report, the pin the server answers, the launch on it. */
        const restart = (pin: string, is_remote: boolean) => {
          process.env.CODECAST_REMOTE_DEVICE = is_remote ? "1" : "0";
          invalidateAccountsCache();
          const report = getAccountsHeartbeatPayload()!;
          const kept = resumePinFor({ cc_account: pin }, { is_remote, cc_accounts: report as any }, now);
          return { listed: report.profiles.some((p) => p.name === pin), kept, launch: launchAccountPrefix(kept, undefined, { now }) };
        };

        for (const is_remote of [true, false]) {
          const where = is_remote ? "a cloud host" : "a laptop";
          it(`keeps a person's account that has a token and no profile, on ${where}`, async () => {
            await putFleetOn("pool-b", now);
            writeAccountToken("mine", TOKEN);
            const { listed, kept, launch } = restart("mine", is_remote);
            expect(listed).toBe(false);
            expect(kept).toBe("mine");
            expect(launch.account).toBe("mine");
            expect(launch.prefix).toContain("cc-token-mine.env");
          });

          it(`drops a pooled copy that was taken back and runs on the store, on ${where}`, async () => {
            await putFleetOn("pool-b", now);
            await removePoolProfile("pool-a", now);
            const { listed, kept, launch } = restart("pool-a", is_remote);
            expect({ listed, kept }).toEqual({ listed: false, kept: undefined });
            expect(launch.account).toBe(FLEET_GATE_ACCOUNT);
          });

          it(`leaves a person's name that is not saved here as it is, on the machine's own login, on ${where}`, async () => {
            await putFleetOn("pool-b", now);
            const { kept, launch } = restart("elsewhere", is_remote);
            expect(kept).toBe("elsewhere");
            expect(launch).toEqual({ prefix: SUBSCRIPTION_KEY_UNSET, account: undefined });
          });
        }
      });

      it("refuses a person's own token under a pooled copy's name, unless a profile has that name", () => {
        expect(() => assertOwnTokenName("pool-mine")).toThrow('Names starting with "pool-" are kept for accounts shared with you');
        expect(() => assertOwnTokenName("pool-a")).not.toThrow();
        expect(() => assertOwnTokenName("mine")).not.toThrow();
      });

      it("restarts like a session that names none once the last copy was taken back", async () => {
        await putFleetOn("pool-a", now);
        await removePoolProfile("pool-b", now);
        await removePoolProfile("pool-a", now);
        expect(launchAccountPrefix("pool-a", undefined, { now })).toEqual(launchAccountPrefix(undefined, undefined, { now }));
      });

      it("moves to an account with room when its own is spent and the store no longer carries the one it named", async () => {
        process.env.CODECAST_REMOTE_DEVICE = "0";
        await putFleetOn("pool-b", now);
        const spent = { fetched_at: now, weekly: { percent: 100, resets_at: now + 86_400_000 } };
        const room = { fetched_at: now, session: { percent: 5, resets_at: now + 3_600_000 }, weekly: { percent: 5, resets_at: now + 86_400_000 } };
        fs.writeFileSync(path.join(home, ".codecast", "cc-usage.json"), JSON.stringify({ accounts: { "b@x.com": spent, "u-tok": room } }));
        // Nobody chose pool-b, so its limit does not hold the session there.
        expect(launchAccountPrefix("pool-a", undefined, { now }).account).toBe("tok");
        // A person who named pool-b stays on it.
        expect(launchAccountPrefix("pool-b", undefined, { now }).account).toBe(FLEET_GATE_ACCOUNT);
      });

      it("names the machine's own login in the refusal when that is what runs", () => {
        process.env.CODECAST_REMOTE_DEVICE = "0";
        fs.writeFileSync(path.join(home, ".codecast", "cc-active.json"), JSON.stringify({ key: "u-live", since: 1 }));
        fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
        fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify(login("access-keychain", now + 6 * 3_600_000)));
        fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "live@x.com", accountUuid: "u-live" } }));
        invalidateAccountsCache();
        expect(asked("pool-a")).toContain('this machine runs on "live" now');
      });

      it("leaves a person's own saved login on its own store", async () => {
        process.env.CODECAST_REMOTE_DEVICE = "0";
        await putFleetOn("pool-b", now);
        expect(asked("tok")).toBeNull();
        const launch = launchAccountPrefix("tok", undefined, { now });
        expect(launch.account).toBe("tok");
        expect(launch.prefix).toContain("cc-token-tok.env");
      });
    });
  });

  it("refuses a profile that can carry nothing, leaving the store as it was", async () => {
    await putFleetOn("tok", now);
    await expect(putFleetOn("dead", now)).rejects.toThrow();
    expect(readFleetState()?.profile).toBe("tok");
  });

  // ct-56748: a fleet left on a signed-out account fails every session launched
  // on it, and a run that dies on its first turn never parks for the server's
  // auth recovery to see. The tick moves the fleet to the account auto-switch
  // would pick, skipping any that cannot carry it either.
  it("moves the fleet off a dead account onto one that can carry it", async () => {
    setLaunchProfile("dead", undefined, now);
    const did = await maintainFleetStore(now);
    expect(did).toContain("cast accounts signin dead");
    // "lapsing" ranks first on equal (unknown) headroom but cannot carry; the
    // next candidate takes the fleet.
    expect(readFleetState()?.profile).toBe("live");
    expect(launchProfileName(now)).toBe("live");
  });

  // 2026-10-08: the fleet sat on an account whose organization had turned off
  // subscription OAuth. Its setup-token still minted a store, so the fleet
  // never moved, and every session launched on it answered "Your organization
  // has disabled Claude subscription access". The usage poll sees the 403,
  // stamps the account, and the next tick moves the fleet.
  it("moves the fleet off an account its organization refuses, setup-token or not", async () => {
    save("tok", login("access-tok", now + 6 * 3_600_000));
    await putFleetOn("tok", now);
    const refusal = JSON.stringify({ type: "error", error: { type: "permission_error", message: "OAuth authentication is currently not allowed for this organization.", details: { error_code: "oauth_not_allowed_for_organization" } } });
    const fetchImpl = (async (_url: string, init: RequestInit) =>
      new Headers(init.headers).get("authorization") === "Bearer access-tok"
        ? new Response(refusal, { status: 403, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ five_hour: { utilization: 1 }, seven_day: { utilization: 1 } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const summary = await refreshUsageSnapshots({ fetchImpl, now, minIntervalMs: 0 });
    expect(summary.failed.map((f) => f.name)).toContain("tok");
    expect(fleetLoginDead("tok", null, now)).toBe(true);

    const did = await maintainFleetStore(now);
    expect(did).toContain(`"tok"'s organization refuses subscription access`);
    expect(readFleetState()?.profile).toBe("live");
    expect(fallbackProfiles(listProfiles().map((p) => ({ ...p, setup_token: { expires_at: now + 86_400_000 } })), undefined, now).map((p) => p.name)).not.toContain("tok");

    // A good probe later clears the stamp.
    const ok = (async () => new Response(JSON.stringify({ five_hour: { utilization: 1 }, seven_day: { utilization: 1 } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await refreshUsageSnapshots({ fetchImpl: ok, now: now + 1, minIntervalMs: 0 });
    expect(fleetLoginDead("tok", null, now)).toBe(false);
  });

  it("stays put on an account whose login is only about to lapse", async () => {
    // No refresh token, so the tick's refresh fails without reaching the network.
    const lapsingLogin = { claudeAiOauth: { accessToken: "access-lapsing", expiresAt: now + FLEET_MIN_ACCESS_MS / 2 } };
    fs.writeFileSync(path.join(home, ".codecast", "cc-accounts", "lapsing.json"), JSON.stringify({ credentials: lapsingLogin, oauthAccount: {}, saved_at: 1 }));
    setLaunchProfile("lapsing", undefined, now);
    const did = await maintainFleetStore(now);
    expect(did).toStartWith("cannot carry");
    expect(readFleetState()).toBeNull();
    expect(fleetLoginDead("lapsing", JSON.stringify(login("x", now + 1000)), now)).toBe(false);
  });

  it("reads a logged-out stub as dead, and a live setup-token as never dead", () => {
    const stub = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } });
    expect(fleetLoginDead("live", stub, now)).toBe(true);
    expect(fleetLoginDead("tok", stub, now)).toBe(false);
  });

  // 2026-10-13: the machine's keychain held the logged-out stub while the
  // account's sessions kept its saved login live, and a switch onto it failed
  // with "no live login" beside a card showing a healthy machine login.
  it("carries the machine's account from its saved login when the keychain is a logged-out stub", async () => {
    fs.writeFileSync(path.join(home, ".codecast", "cc-active.json"), JSON.stringify({ key: "u-live", since: 1 }));
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } }));
    const state = await putFleetOn("live", now);
    expect(state.via).toBe("login");
    expect(fs.readFileSync(path.join(fleetStoreDir(), ".credentials.json"), "utf-8")).toContain("access-live");
  });

  // The store holds no refresh token, and the daemon defers the keychain
  // refresh while a live claude holds that login, so a store copied from the
  // keychain lapses (or is revoked by the holder's rotation) under every
  // session launched on it. Those launches run on the keychain login instead,
  // which refreshes itself; a dormant profile the daemon refreshes stays on the store.
  it("launches on the keychain, not the store, when the store carries the machine's keychain login", async () => {
    fs.writeFileSync(path.join(home, ".codecast", "cc-active.json"), JSON.stringify({ key: "u-live", since: 1 }));
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify(login("access-keychain", now + 6 * 3_600_000)));
    invalidateAccountsCache();

    const state = await putFleetOn("live", now);
    expect(state.keychain).toBe(true);
    expect(fleetStoreLaunches(now)).toBe(false);
    const launch = launchAccountPrefix(undefined);
    expect(launch.account).toBe("live");
    expect(launch.prefix).not.toContain("cc-fleet.env");

    // A setup-token profile can carry the store without lapsing: sessions follow it.
    const tok = await putFleetOn("tok", now);
    expect(tok.keychain).toBeUndefined();
    expect(fleetStoreLaunches(now)).toBe(true);
    expect(launchAccountPrefix(undefined).account).toBe(FLEET_GATE_ACCOUNT);
  });

  it("runs a shell-less launch on the fleet store", async () => {
    await putFleetOn("tok", now);
    const argv = argvOnLaunchAccount(["claude", "--print", "hi"]);
    expect(argv.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(argv[2]).toContain("cc-fleet.env");
    expect(argv.slice(-3)).toEqual(["claude", "--print", "hi"]);
  });

  it("is off on request: no pin launches as before", async () => {
    await putFleetOn("tok", now);
    process.env.CODECAST_CC_FLEET = "0";
    expect(launchAccountPrefix(undefined).account).not.toBe(FLEET_GATE_ACCOUNT);
  });
});
