import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  accountTokenInfo,
  fleetBearer,
  fleetStoreDir,
  getAccountsHeartbeatPayload,
  invalidateAccountsCache,
  putFleetOn,
  readAccountTokenValue,
  readFleetState,
  readProfileIndex,
  switchModeFor,
  writeAccountToken,
} from "./ccAccounts.js";
import { getProviderKeyPublicKey } from "./providerKeyCrypto.js";
import { accountSourcePrefix, launchAccountPrefix } from "./ccAccounts.js";
import { readPushableCredential } from "./remote/session-move.js";
import { ACCOUNT_MARKS_FILE, reservationsByAccount, setReserved } from "./ccProfileFlags.js";
import { installedPoolProfiles, runPoolPass, type PoolBackend, type PoolState } from "./ccPool.js";

// The pool's daemon pass, holder and drawer on two sandboxed machines (one
// $HOME each), joined by a fake backend that stores what the holder seals and
// hands it to the drawer: the real ECDH seal and open, the real profile files.

const TOKEN = "sk-ant-oat01-" + "p".repeat(90);
const NOW = Date.now();

describe("the shared account pool on two machines", () => {
  let holderHome: string;
  let drawerHome: string;
  const savedEnv: Record<string, string | undefined> = {};
  const use = (home: string) => {
    process.env.HOME = home;
    invalidateAccountsCache();
  };
  const cfg = (home: string) => path.join(home, ".codecast");

  beforeEach(() => {
    for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_DIR", "CODECAST_CC_FLEET", "CODECAST_REMOTE_DEVICE"]) savedEnv[k] = process.env[k];
    holderHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pool-holder-"));
    drawerHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pool-drawer-"));
    process.env.PATH = path.join(holderHome, "empty-path");
    process.env.CC_ACCOUNTS_FORCE_FILE = "1";
    delete process.env.CODECAST_DIR;
    delete process.env.CODECAST_CC_FLEET;
    process.env.CODECAST_REMOTE_DEVICE = "0";
    for (const home of [holderHome, drawerHome]) fs.mkdirSync(path.join(cfg(home), "cc-accounts"), { recursive: true });
    fs.writeFileSync(path.join(cfg(holderHome), "cc-accounts.json"), JSON.stringify({
      profiles: { claude4: { email: "Claude4@x.com", uuid: "u4", tier: "default_claude_max_20x", subscription: "max", saved_at: 1 } },
    }));
    fs.writeFileSync(path.join(cfg(drawerHome), "cc-accounts.json"), JSON.stringify({
      profiles: { jason: { email: "jason@x.com", uuid: "uj", saved_at: 1 } },
    }));
    use(holderHome);
    writeAccountToken("claude4", TOKEN);
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(holderHome, { recursive: true, force: true });
    fs.rmSync(drawerHome, { recursive: true, force: true });
    invalidateAccountsCache();
  });

  /** The server's side, reduced to what the pass reads and writes. */
  function server() {
    const copies = new Map<string, { sealed: any; token_stored_at: number }>();
    let shared = true;
    const drawerKey = getProviderKeyPublicKey(cfg(drawerHome));
    const holder: PoolBackend = {
      state: async () => ({
        seal: shared ? [{ share_id: "s1", email: "claude4@x.com", targets: [{ device_id: "drawer", pubkey: drawerKey, token_stored_at: copies.get("drawer")?.token_stored_at ?? null }] }] : [],
        copies: [],
      }),
      store: async (_share, at, list) => { for (const c of list) copies.set(c.device_id, { sealed: c.sealed, token_stored_at: at }); },
    };
    const drawer: PoolBackend = {
      state: async (): Promise<PoolState> => ({
        seal: [],
        copies: shared && copies.has("drawer")
          ? [{ share_id: "s1", email: "claude4@x.com", name: "pool-claude4", contributor_name: "Dev", tier: "default_claude_max_20x", subscription: "max", ...copies.get("drawer")! }]
          : [],
      }),
      store: async () => { throw new Error("a drawer stores nothing"); },
    };
    return { holder, drawer, copies, unshare: () => { shared = false; } };
  }

  it("seals the token for a teammate's machine, which keeps it as a token-only profile the fleet can run on", async () => {
    const s = server();
    use(holderHome);
    expect(await runPoolPass(s.holder, cfg(holderHome), NOW)).toEqual(["sealed claude4@x.com for 1 machine(s)"]);
    // The server only ever sees ciphertext.
    expect(JSON.stringify(s.copies.get("drawer"))).not.toContain(TOKEN);
    const storedAt = Math.floor(accountTokenInfo("claude4")!.stored_at);
    expect(s.copies.get("drawer")!.token_stored_at).toBe(storedAt);
    // A current copy is not sealed again.
    expect(await runPoolPass(s.holder, cfg(holderHome), NOW)).toEqual([]);

    use(drawerHome);
    expect(await runPoolPass(s.drawer, cfg(drawerHome), NOW)).toEqual(["added pool-claude4 (claude4@x.com, from Dev)"]);
    expect(readAccountTokenValue("pool-claude4")).toBe(TOKEN);
    // The copy's lifetime is the token's, not the day it arrived.
    expect(Math.abs(accountTokenInfo("pool-claude4")!.stored_at - storedAt)).toBeLessThan(1000);
    expect(readProfileIndex().profiles["pool-claude4"]).toMatchObject({ email: "claude4@x.com", pool_share_id: "s1", pool_contributor: "Dev", tier: "default_claude_max_20x" });
    expect(switchModeFor("pool-claude4", NOW)).toBe("token");
    expect(fleetBearer("pool-claude4", null, NOW)?.via).toBe("token");
    // The heartbeat names the share and sends no meter of its own.
    const row = getAccountsHeartbeatPayload()!.profiles.find((p) => p.name === "pool-claude4")!;
    expect(row).toMatchObject({ pool_share_id: "s1" });
    expect(row.usage).toBeUndefined();
    expect(row.setup_token).toBeDefined();
    // Nothing changes on the next pass.
    expect(await runPoolPass(s.drawer, cfg(drawerHome), NOW)).toEqual([]);
  });

  it("a copy installed before the server said whose it is learns it on the next pass", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"].pool_own).toBeUndefined();
    const state = (await s.drawer.state())!;
    const told: PoolBackend = { ...s.drawer, state: async () => ({ ...state, copies: state.copies.map((c) => ({ ...c, own: true })) }) };
    await runPoolPass(told, cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"].pool_own).toBe(true);
  });

  /** One pass on the drawer with the copy's token stored `age` ms after the first one. */
  const renewed = async (s: ReturnType<typeof server>, age: number) => {
    const state = (await s.drawer.state())!;
    return runPoolPass({ ...s.drawer, state: async () => ({ ...state, copies: state.copies.map((c) => ({ ...c, token_stored_at: c.token_stored_at + age })) }) }, cfg(drawerHome), NOW);
  };

  it("a machine set up with another's marks holds that account reserved from its first copy", async () => {
    const s = server();
    use(holderHome);
    setReserved(["claude4"], "reviews");
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    const marks = reservationsByAccount();
    expect(marks).toEqual({ "claude4@x.com": "reviews" });
    use(drawerHome);
    fs.writeFileSync(path.join(cfg(drawerHome), ACCOUNT_MARKS_FILE), JSON.stringify(marks));
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"].reserved_for).toBe("reviews");
    // Given back by hand, it stays given back when its token is renewed.
    setReserved(["pool-claude4"], null);
    expect(await renewed(s, 60_000)).toEqual(["refreshed pool-claude4 (claude4@x.com, from Dev)"]);
    expect(readProfileIndex().profiles["pool-claude4"].reserved_for).toBeUndefined();
  });

  it("a copy reserved by hand stays reserved when its token is renewed", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"].reserved_for).toBeUndefined();
    setReserved(["pool-claude4"], "Ashot's two Macs");
    expect(await renewed(s, 60_000)).toEqual(["refreshed pool-claude4 (claude4@x.com, from Dev)"]);
    expect(readProfileIndex().profiles["pool-claude4"].reserved_for).toBe("Ashot's two Macs");
  });

  it("marks that cannot be read keep the account off the machine", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    fs.writeFileSync(path.join(cfg(drawerHome), ACCOUNT_MARKS_FILE), "{");
    await expect(runPoolPass(s.drawer, cfg(drawerHome), NOW)).rejects.toThrow();
    expect(readProfileIndex().profiles["pool-claude4"]).toBeUndefined();
  });

  it("a pool copy carries sessions only through the fleet store, and never reaches this machine's hosts", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    // A pin cannot source the token into a process, where a take-back could not reach it.
    expect(accountSourcePrefix("pool-claude4")).toBe("");
    await putFleetOn("pool-claude4", NOW);
    expect(launchAccountPrefix(undefined).prefix).toContain("cc-fleet.env");
    // The fleet's bearer is the pool token, but it is not what goes to this machine's hosts.
    expect(readPushableCredential().cred ?? "").not.toContain(TOKEN);
  });

  it("taking the account back removes the copy and moves the fleet off it", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    await putFleetOn("pool-claude4", NOW);
    expect(readFleetState()?.profile).toBe("pool-claude4");

    s.unshare();
    const lines = await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(lines[0]).toStartWith("removed pool-claude4: no longer in the pool");
    expect(installedPoolProfiles().size).toBe(0);
    expect(readAccountTokenValue("pool-claude4")).toBeNull();
    expect(readProfileIndex().profiles["pool-claude4"]).toBeUndefined();
    // Nothing else here can carry the fleet, so the store is emptied rather
    // than left carrying an account this machine may no longer use.
    expect(lines[0]).toContain("emptied the fleet store");
    expect(readFleetState()).toBeNull();
    expect(fs.existsSync(path.join(fleetStoreDir(), ".credentials.json"))).toBe(false);
  });

  it("taking it back moves the fleet onto the machine's own account when one can carry it", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    writeAccountToken("jason", "sk-ant-oat01-" + "j".repeat(90));
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    await putFleetOn("pool-claude4", NOW);
    s.unshare();
    const lines = await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(lines[0]).toContain('moved the fleet store on "jason"');
    expect(readFleetState()?.profile).toBe("jason");
  });

  it.each([
    ["leaves the fleet on the same account", {}, "zfour"],
    ["moves the fleet elsewhere when that own profile is kept for one job", { reserved_for: "reviews" }, "jason"],
  ])("a copy dropped because the machine has its own token again %s", async (_what, extra, lands) => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    await putFleetOn("pool-claude4", NOW);
    const file = path.join(cfg(drawerHome), "cc-accounts.json");
    const index = JSON.parse(fs.readFileSync(file, "utf-8"));
    index.profiles.zfour = { email: "Claude4@x.com", uuid: "u4", saved_at: 1, ...extra };
    fs.writeFileSync(file, JSON.stringify(index));
    invalidateAccountsCache();
    writeAccountToken("jason", "sk-ant-oat01-" + "j".repeat(90));
    writeAccountToken("zfour", TOKEN);
    s.unshare();
    const lines = await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(lines[0]).toContain(`moved the fleet store on "${lands}"`);
    expect(readFleetState()?.profile).toBe(lands);
  });

  it("taking an owner's copy back from a signed-out Mac empties the store rather than using a colleague's", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    const [copy] = (await s.drawer.state())!.copies;
    const colleague = { ...copy, share_id: "s9", email: "colleague@x.com", name: "pool-colleague", own: false };
    const pass = (copies: PoolState["copies"]) => runPoolPass({ ...s.drawer, state: async () => ({ seal: [], copies }) }, cfg(drawerHome), NOW);
    await pass([{ ...copy, own: true }, colleague]);
    await putFleetOn("pool-claude4", NOW);
    expect((await pass([colleague]))[0]).toContain("emptied the fleet store");
    expect(readFleetState()).toBeNull();
  });

  it("taking it back does not log sessions out when the machine's own account is only at its limit", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    writeAccountToken("jason", "sk-ant-oat01-" + "j".repeat(90));
    fs.writeFileSync(path.join(cfg(drawerHome), "cc-usage.json"), JSON.stringify({
      accounts: { uj: { fetched_at: NOW, weekly: { percent: 100, resets_at: NOW + 3 * 86400_000 } } },
    }));
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    await putFleetOn("pool-claude4", NOW);
    s.unshare();
    const lines = await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    expect(fleetBearer("jason", null, NOW)?.via).toBe("token"); // it can sign in
    expect(lines[0]).toContain('moved the fleet store on "jason"');
    expect(readFleetState()?.profile).toBe("jason");
  });

  describe("with several accounts left behind", () => {
    const DAY = 86400_000;
    /** The drawer's fleet on the pool copy, with other token accounts beside it:
     *  each one's weekly percent and reset, by profile name. */
    async function besidePoolCopy(others: Record<string, { percent: number; resets_at?: number }>) {
      const s = server();
      use(holderHome);
      await runPoolPass(s.holder, cfg(holderHome), NOW);
      use(drawerHome);
      const names = Object.keys(others);
      fs.writeFileSync(path.join(cfg(drawerHome), "cc-accounts.json"), JSON.stringify({
        profiles: Object.fromEntries(names.map((n) => [n, { email: `${n}@x.com`, uuid: `u-${n}`, saved_at: 1 }])),
      }));
      fs.writeFileSync(path.join(cfg(drawerHome), "cc-usage.json"), JSON.stringify({
        accounts: Object.fromEntries(names.map((n) => [`u-${n}`, { fetched_at: NOW, weekly: others[n] }])),
      }));
      for (const n of names) writeAccountToken(n, "sk-ant-oat01-" + n[0].repeat(90));
      invalidateAccountsCache();
      await runPoolPass(s.drawer, cfg(drawerHome), NOW);
      await putFleetOn("pool-claude4", NOW);
      s.unshare();
      return s;
    }

    it("takes the first to reset when all are at their limit, an unknown reset last", async () => {
      const s = await besidePoolCopy({
        unknown: { percent: 100 },
        later: { percent: 100, resets_at: NOW + 5 * DAY },
        sooner: { percent: 100, resets_at: NOW + DAY },
      });
      await runPoolPass(s.drawer, cfg(drawerHome), NOW);
      expect(readFleetState()?.profile).toBe("sooner");
    });

    it("takes one with room before any at its limit", async () => {
      const s = await besidePoolCopy({ sooner: { percent: 100, resets_at: NOW + DAY }, roomy: { percent: 90, resets_at: NOW + 5 * DAY } });
      await runPoolPass(s.drawer, cfg(drawerHome), NOW);
      expect(readFleetState()?.profile).toBe("roomy");
    });

    it("on a host, empties the store rather than using an account that is not a pool copy", async () => {
      const s = await besidePoolCopy({ sooner: { percent: 100, resets_at: NOW + DAY } });
      process.env.CODECAST_REMOTE_DEVICE = "1";
      const lines = await runPoolPass(s.drawer, cfg(drawerHome), NOW);
      expect(lines[0]).toContain("emptied the fleet store");
      expect(readFleetState()).toBeNull();
    });
  });

  it("a copy keeps what the server says about its login, on arrival and when the sharer changes it", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    const said = (meta: Record<string, unknown>): PoolBackend => ({ ...s.drawer, state: async (): Promise<PoolState> => { const st = (await s.drawer.state())!; return { ...st, copies: st.copies.map((c) => ({ ...c, ...meta })) }; } });
    use(drawerHome);
    await runPoolPass(said({ hidden: true, label: "pool-dev-ab12cd" }), cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"]).toMatchObject({ pool_hidden: true, pool_label: "pool-dev-ab12cd" });
    // The sharer shows the login: the next pass drops the label and the flag follows, with the token untouched.
    await runPoolPass(said({ hidden: false }), cfg(drawerHome), NOW);
    const shown = readProfileIndex().profiles["pool-claude4"]!;
    expect(shown.pool_hidden).toBe(false);
    expect(shown.pool_label).toBeUndefined();
    expect(readAccountTokenValue("pool-claude4")).toBe(TOKEN);
    await runPoolPass(said({ hidden: true, label: "pool-dev-ab12cd" }), cfg(drawerHome), NOW);
    expect(readProfileIndex().profiles["pool-claude4"]).toMatchObject({ pool_hidden: true, pool_label: "pool-dev-ab12cd" });
  });

  it("a re-minted token reaches the copies, and a name already taken gets a suffix", async () => {
    const s = server();
    use(drawerHome);
    const idx = readProfileIndex();
    fs.writeFileSync(path.join(cfg(drawerHome), "cc-accounts.json"), JSON.stringify({ profiles: { ...idx.profiles, "pool-claude4": { email: "someone@else.com", saved_at: 1 } } }));
    invalidateAccountsCache();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    expect(await runPoolPass(s.drawer, cfg(drawerHome), NOW)).toEqual(["added pool-claude4-2 (claude4@x.com, from Dev)"]);

    use(holderHome);
    const later = new Date(NOW + 60_000);
    const fresh = "sk-ant-oat01-" + "q".repeat(90);
    writeAccountToken("claude4", fresh);
    fs.utimesSync(accountTokenInfo("claude4")!.file, later, later);
    expect(await runPoolPass(s.holder, cfg(holderHome), NOW)).toEqual(["sealed claude4@x.com for 1 machine(s)"]);
    use(drawerHome);
    expect(await runPoolPass(s.drawer, cfg(drawerHome), NOW)).toEqual(["refreshed pool-claude4-2 (claude4@x.com, from Dev)"]);
    expect(readAccountTokenValue("pool-claude4-2")).toBe(fresh);
  });

  it("an account moving to another share keeps its profile, and the fleet stays on it", async () => {
    const s = server();
    use(holderHome);
    await runPoolPass(s.holder, cfg(holderHome), NOW);
    use(drawerHome);
    await runPoolPass(s.drawer, cfg(drawerHome), NOW);
    await putFleetOn("pool-claude4", NOW);
    // The same account, now from the owner's personal pool instead of a team's.
    const moved: PoolBackend = {
      state: async () => ({ seal: [], copies: [{ ...(await s.drawer.state())!.copies[0], share_id: "s2" }] }),
      store: async () => { throw new Error("a drawer stores nothing"); },
    };
    expect(await runPoolPass(moved, cfg(drawerHome), NOW)).toEqual([]);
    expect(readProfileIndex().profiles["pool-claude4"]).toMatchObject({ pool_share_id: "s2" });
    expect(installedPoolProfiles()).toEqual(new Map([["s2", "pool-claude4"]]));
    expect(readFleetState()?.profile).toBe("pool-claude4");
    expect(readAccountTokenValue("pool-claude4")).toBe(TOKEN);
  });

  it("a holder with no live token says so and seals nothing", async () => {
    const s = server();
    use(holderHome);
    fs.rmSync(accountTokenInfo("claude4")!.file);
    expect(await runPoolPass(s.holder, cfg(holderHome), NOW)).toEqual(["cannot share claude4@x.com: no live setup-token on this machine"]);
    expect(s.copies.size).toBe(0);
  });
});
