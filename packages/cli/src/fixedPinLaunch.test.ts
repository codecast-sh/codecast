import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { activeStampPath, claudeJsonPath, invalidateAccountsCache } from "./ccAccounts.js";
import { fixedPinPrefix } from "./fixedPinLaunch.js";
import { fleetStatePath, markFleetMoving } from "./ccFleetState.js";
import { launchAccountOf } from "./profileShared.js";
import { sourceFilePrefix } from "./providerKeyLaunch.js";
import { spawnSync } from "./proc.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { resolveRunAccount } from "./triggerPins.js";

// A pinned launch line is run after it was built. What it rides must still hold the pinned account by then.
let home: IsolatedCodecastDir;
let file: string;
beforeEach(() => {
  home = isolateCodecastDir("fixed-pin-");
  file = path.join(path.dirname(fleetStatePath()), "launch.env");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "export X=1\n");
});
afterEach(() => home.restore());

const store = (state: object) => fs.writeFileSync(fleetStatePath(), JSON.stringify(state));
const on = (profile: string) => ({ profile, via: "token", expires_at: 9, written_at: 1 });
/** Runs a launch line in each shell it may be typed into, and says whether the agent started. */
const starts = (prefix: string): boolean => {
  const ran = ["bash", "zsh"].filter((s) => fs.existsSync(`/bin/${s}`)).map((shell) => {
    const out = spawnSync(`/bin/${shell}`, ["-c", `${prefix}echo STARTED`], { encoding: "utf8" });
    if (!String(out.stdout).includes("STARTED")) expect(String(out.stderr)).toContain("did not start on another login");
    return String(out.stdout).includes("STARTED");
  });
  expect(new Set(ran).size).toBe(1);
  return ran[0];
};

describe("a pinned launch that rides the shared store", () => {
  const line = () => fixedPinPrefix({ prefix: sourceFilePrefix(file), account: "+fleet" }, "work");

  it("starts while the store holds the pinned account", () => {
    store(on("work"));
    expect(starts(line())).toBe(true);
  });

  it("does not start once the store moved to another account after the line was built", () => {
    store(on("work"));
    const built = line();
    store(on("spare"));
    expect(starts(built)).toBe(false);
    store(on("work-2")); // a name that begins with the pinned one
    expect(starts(built)).toBe(false);
  });

  it("does not start while the store's credential is being replaced, or with no state to read", () => {
    store(on("work"));
    const built = line();
    markFleetMoving();
    expect(starts(built)).toBe(false);
    fs.rmSync(fleetStatePath());
    expect(starts(built)).toBe(false);
  });
});

describe("a pinned launch with a credential file of its own", () => {
  it("does not start once the file is gone", () => {
    const built = fixedPinPrefix({ prefix: sourceFilePrefix(file), account: "work" }, "work");
    expect(starts(built)).toBe(true);
    fs.rmSync(file);
    expect(starts(built)).toBe(false);
  });
});

describe("a pinned launch that rides the machine's own login", () => {
  const line = () => fixedPinPrefix({ prefix: "unset X; ", account: "work" }, "work");
  const stamp = (key: string) => fs.writeFileSync(activeStampPath(), JSON.stringify({ key, since: 1 }));
  const claude = (accountUuid: string) => fs.writeFileSync(claudeJsonPath(), JSON.stringify({ oauthAccount: { accountUuid } }, null, 2));
  let was: string | undefined;
  beforeEach(() => {
    was = process.env.HOME;
    process.env.HOME = path.dirname(path.dirname(fleetStatePath()));
    fs.writeFileSync(path.join(process.env.HOME, "cc-accounts.json"), JSON.stringify({ profiles: { work: { uuid: "u-1", email: "w@x.com", saved_at: 1 } } }));
    invalidateAccountsCache();
  });
  afterEach(() => { process.env.HOME = was; invalidateAccountsCache(); });

  it("starts while the machine is signed in to it, and not once codecast or the person signed in to another", () => {
    stamp("u-1");
    claude("u-1");
    const built = line();
    expect(starts(built)).toBe(true);
    claude("u-10"); // the person's own sign-in, which codecast has not seen yet
    expect(starts(built)).toBe(false);
    claude("u-1");
    stamp("u-2");
    expect(starts(built)).toBe(false);
  });

  it("does not start when the two records name different accounts, whether they did before the line was built or only after", () => {
    for (const [codecast, person] of [["u-1", "u-2"], ["u-2", "u-1"], ["w@x.com", "u-2"]]) {
      stamp(codecast);
      claude(person);
      expect(starts(line())).toBe(false);
    }
    // Only one record when the line is built, and the other one, written later, names another account.
    fs.rmSync(claudeJsonPath());
    stamp("u-1");
    const byStamp = line();
    expect(starts(byStamp)).toBe(true);
    claude("u-2");
    expect(starts(byStamp)).toBe(false);
    fs.rmSync(activeStampPath());
    claude("u-1");
    const byClaude = line();
    expect(starts(byClaude)).toBe(true);
    stamp("u-2");
    expect(starts(byClaude)).toBe(false);
  });

  it("holds an account saved without its id to the email in Claude's file", () => {
    fs.writeFileSync(path.join(process.env.HOME!, "cc-accounts.json"), JSON.stringify({ profiles: { work: { email: "w@x.com", saved_at: 1 } } }));
    invalidateAccountsCache();
    const signedIn = (emailAddress: string) => fs.writeFileSync(claudeJsonPath(), JSON.stringify({ oauthAccount: { accountUuid: "u-7", emailAddress } }));
    stamp("w@x.com");
    signedIn("w@x.com");
    expect(starts(line())).toBe(true);
    signedIn("other@x.com");
    expect(starts(line())).toBe(false);
  });

  it("goes by the one record there is: an account known by its email, and one only Claude's file names", () => {
    stamp("w@x.com");
    expect(starts(line())).toBe(true);
    fs.rmSync(activeStampPath());
    claude("u-1");
    expect(starts(line())).toBe(true);
  });

  it("does not start when nothing says the machine is signed in to the pinned account", () => {
    expect(starts(fixedPinPrefix({ prefix: "unset X; ", account: "work" }, "work"))).toBe(false);
  });
});

describe("the credential store the agent of a pinned launch reads", () => {
  /** The store the agent sees, in a shell that inherited another one. */
  const storeSeen = (prefix: string) => {
    const out = spawnSync("/bin/bash", ["-c", `${prefix}echo "store=\${CLAUDE_SECURESTORAGE_CONFIG_DIR-none}"`], { encoding: "utf8", env: { ...process.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: "/other" } });
    return String(out.stdout).trim();
  };
  const saved = (profile: object) => {
    fs.writeFileSync(path.join(path.dirname(path.dirname(fleetStatePath())), "cc-accounts.json"), JSON.stringify({ profiles: { work: { uuid: "u-1", email: "w@x.com", saved_at: 1, ...profile } } }));
    invalidateAccountsCache();
  };
  const pinned = { cc_account: "work" };

  it("is the machine's own login, never an inherited store, on a start and on a resume", async () => {
    const was = process.env.HOME;
    process.env.HOME = path.dirname(path.dirname(fleetStatePath()));
    try {
      saved({});
      fs.writeFileSync(activeStampPath(), JSON.stringify({ key: "u-1", since: 1 }));
      fs.writeFileSync(claudeJsonPath(), JSON.stringify({ oauthAccount: { accountUuid: "u-1" } }));
      expect(storeSeen((await resolveRunAccount(pinned, () => {})).prefix)).toBe("store=none");
      expect(storeSeen((await launchAccountOf(undefined, "work", undefined, { pinBy: "task" })).prefix)).toBe("store=none");
    } finally { process.env.HOME = was; invalidateAccountsCache(); }
  });

  it("is the account's own store or the shared one when the launch sources it, and none beside a token", () => {
    fs.writeFileSync(file, "export CLAUDE_SECURESTORAGE_CONFIG_DIR=/chosen\n");
    expect(storeSeen(fixedPinPrefix({ prefix: sourceFilePrefix(file), account: "work" }, "work"))).toBe("store=/chosen");
    store(on("work"));
    expect(storeSeen(fixedPinPrefix({ prefix: sourceFilePrefix(file), account: "+fleet" }, "work"))).toBe("store=/chosen");
    fs.writeFileSync(file, "export CLAUDE_CODE_OAUTH_TOKEN=made-up\n");
    expect(storeSeen(fixedPinPrefix({ prefix: sourceFilePrefix(file), account: "work" }, "work"))).toBe("store=none");
  });
});
