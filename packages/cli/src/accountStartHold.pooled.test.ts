// A trigger's run pinned to an account shared with this machine (a pooled copy). A copy has no credential of its own: it
// launches through the shared store, which carries one account at a time, so the pin is compared with the account the
// launch really runs on. The real pin checks, the real saved start and the daemon's own start handler run here, on a
// config folder with a file-backed store.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { PIN_NEVER_FALLS_BACK } from "@codecast/shared/contracts/triggerAgent";
import { fleetStoreStamp } from "./accountCopyResume.js";
import { refusedStart } from "./accountStartHold.js";
import { FLEET_GATE_ACCOUNT, fleetStoreDir, invalidateAccountsCache, launchAccountPrefix, putFleetOn, removeAccountToken, writeAccountToken } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { fixedPinPrefix } from "./fixedPinLaunch.js";
import { PinUnavailableError, launchAccountOf } from "./profileShared.js";
import { BlankStartHoldError } from "./terminalHold.js";
import { ACCOUNT_START_SESSION, accountStartDaemon } from "./test-helpers/accountStartDaemon.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { TriggerPinError, resolveRunAccount } from "./triggerPins.js";

const TOKEN = `sk-ant-oat01-${"a".repeat(95)}`;
const ENV = ["HOME", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_REMOTE_DEVICE", "CODECAST_CC_FLEET"] as const;
const PINNED = "pool-a";
const OTHER = "pool-b";

let dir: IsolatedCodecastDir;
let saved: Record<string, string | undefined>;
let repo: string;
let n = 0;
let conv: string;
const indexFile = () => codecastPath("cc-accounts.json");
const saveProfiles = (profiles: Record<string, object>) => { writeFileSync(indexFile(), JSON.stringify({ profiles })); invalidateAccountsCache(); };

beforeEach(() => {
  dir = isolateCodecastDir("pooled-start-");
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.HOME = path.join(codecastPath("."), "home");
  process.env.CC_ACCOUNTS_FORCE_FILE = "1";
  process.env.CODECAST_REMOTE_DEVICE = "1";
  delete process.env.CODECAST_CC_FLEET;
  conv = `pooled${process.pid}x${++n}`;
  repo = path.join(codecastPath("."), "project");
  for (const folder of [process.env.HOME, repo, codecastPath("cc-accounts")]) mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  for (const name of [PINNED, OTHER, "own"]) writeAccountToken(name, TOKEN);
  saveProfiles({
    [PINNED]: { email: "a@x.com", saved_at: 1, pool_share_id: "account_shares_a" },
    [OTHER]: { email: "b@x.com", saved_at: 1, pool_share_id: "account_shares_b" },
    own: { email: "own@x.com", uuid: "u-own", saved_at: 1 },
  });
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  dir.restore();
  invalidateAccountsCache();
});

const warn = () => {};
/** The store a launch line leaves the agent on. */
const storeOf = (prefix: string) => spawnSync("/bin/bash", ["-c", `${prefix}printf %s "$CLAUDE_SECURESTORAGE_CONFIG_DIR"`], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });

describe("a trigger's pin to a pooled copy", () => {
  test("starts, restarts and resumes on the shared store while the store is on that copy", async () => {
    await putFleetOn(PINNED);
    const first = await resolveRunAccount({ cc_account: PINNED }, warn);
    expect(first).toMatchObject({ account: FLEET_GATE_ACCOUNT, pinned: `account ${PINNED}` });
    expect(fleetStoreStamp(first.prefix)).toBe("1");
    expect(storeOf(first.prefix).stdout).toBe(fleetStoreDir());
    const again = await launchAccountOf(undefined, PINNED, warn, { pinBy: "task" });
    expect(again).toMatchObject({ account: FLEET_GATE_ACCOUNT, profile: PINNED });
    expect(storeOf(again.prefix).stdout).toBe(fleetStoreDir());
  });

  test("the first launch still stops when the store's file is gone by the time the script runs", async () => {
    await putFleetOn(PINNED);
    const { prefix } = await resolveRunAccount({ cc_account: PINNED }, warn);
    rmSync(codecastPath("cc-fleet.env"));
    const ran = storeOf(prefix);
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
  });

  test("a start or a resume whose line was built before the store moved to another copy starts nowhere, and starts once it is back", async () => {
    await putFleetOn(PINNED);
    const lines = [(await resolveRunAccount({ cc_account: PINNED }, warn)).prefix, (await launchAccountOf(undefined, PINNED, warn, { pinBy: "task" })).prefix];
    await putFleetOn(OTHER);
    for (const line of lines) expect(storeOf(line)).toMatchObject({ status: 1, stdout: "" });
    await putFleetOn(PINNED);
    for (const line of lines) expect(storeOf(line).stdout).toBe(fleetStoreDir());
  });

  test("a resume stops when the credential file is gone by the time its line runs, and a person's pin still carries on", async () => {
    await putFleetOn(PINNED);
    for (const pin of [PINNED, "own"]) {
      const fixed = await launchAccountOf(undefined, pin, warn, { pinBy: "task" });
      const person = await launchAccountOf(undefined, pin, warn, { pinBy: "person" });
      expect(storeOf(fixed.prefix).status).toBe(0);
      if (pin === PINNED) rmSync(codecastPath("cc-fleet.env")); else removeAccountToken("own");
      expect(storeOf(fixed.prefix)).toMatchObject({ status: 1, stdout: "" });
      expect(storeOf(person.prefix).status).toBe(0);
    }
  });

  test("starts nowhere while the store is on none or on another copy, and says the account is not signed out", async () => {
    for (const on of [null, OTHER]) {
      if (on) await putFleetOn(on);
      const first = await resolveRunAccount({ cc_account: PINNED }, warn).catch((e) => e);
      expect(first).toBeInstanceOf(TriggerPinError);
      expect(first.message).toContain(`account "${PINNED}" is a pooled copy`);
      const again = await launchAccountOf(undefined, PINNED, warn, { pinBy: "task" }).catch((e) => e);
      expect(again).toBeInstanceOf(PinUnavailableError);
      expect(again.message).toContain("is a shared one, and this machine is not running on it now");
      expect(again.message).toContain(PIN_NEVER_FALLS_BACK);
      // The session shows it to whoever may open it.
      expect(again.message).not.toContain("pool-");
      for (const err of [first, again]) expect(err.message).not.toContain("signed out");
    }
  });

  test("the store moving between the check and the launch stops the first launch too", async () => {
    await putFleetOn(OTHER);
    const { claudeProfileLaunch } = await import("./claudeProfileLaunch.js");
    const err = await resolveRunAccount({ cc_account: PINNED }, warn, { accountProblem: () => null, accountPrefix: launchAccountPrefix, profileLaunch: (id) => claudeProfileLaunch({ id }) }).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain(`this machine launches on "${OTHER}" now, not on "${PINNED}"`);
  });

  test("an account of the machine's own is compared the same way, and never taken from the store", async () => {
    await putFleetOn(PINNED);
    const own = await launchAccountOf(undefined, "own", warn, { pinBy: "task" });
    expect(own).toMatchObject({ account: "own", profile: "own" });
    expect((await resolveRunAccount({ cc_account: "own" }, warn)).account).toBe("own");
    // Signed out: nothing launches, and here signing in is what helps.
    removeAccountToken("own");
    invalidateAccountsCache();
    await expect(launchAccountOf(undefined, "own", warn, { pinBy: "task" })).rejects.toThrow("is signed out on this machine");
  });
});

describe("a pinned run's start that waited for its account", () => {
  test("is held while the store is on another copy, and the daemon's own start opens it on the store once the copy is back", async () => {
    await putFleetOn(OTHER);
    const d = await accountStartDaemon({ conv, repo });
    const args = { conversation_id: conv, session_id: ACCOUNT_START_SESSION, agent_type: "claude_code", project_path: repo, cc_account: PINNED, cc_account_required: true, cc_pin_fixed: true };
    await d.start("cmd-1", args);
    await expect(d.deliver()).rejects.toBeInstanceOf(BlankStartHoldError);
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)?.id).toBe("cmd-1");
    expect(d.errors.join(" ")).not.toContain("pool-");

    await putFleetOn(PINNED);
    expect(await d.deliver()).not.toBeNull();
    expect(d.panes).toEqual([repo]);
    expect(d.typed).toHaveLength(1);
    expect(d.typed[0]).toContain(fixedPinPrefix(launchAccountPrefix(PINNED), PINNED));
    expect(d.typed[0]).toContain(`--session-id ${ACCOUNT_START_SESSION}`);
    expect(refusedStart(conv)).toBeNull();
    expect(d.reports.at(-1)).toEqual({ id: "cmd-1", error: undefined });
  });
});
