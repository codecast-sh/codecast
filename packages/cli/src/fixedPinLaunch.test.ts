import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { activeStampPath, claudeJsonPath, invalidateAccountsCache } from "./ccAccounts.js";
import { fixedPinPrefix } from "./fixedPinLaunch.js";
import { fleetStatePath, markFleetMoving } from "./ccFleetState.js";
import { sourceFilePrefix } from "./providerKeyLaunch.js";
import { spawnSync } from "./proc.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";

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
