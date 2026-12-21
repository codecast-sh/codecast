// The selected server's overlay on the config readers and writer: the readers
// see the chosen server, and a write never stores it. A machine that selects
// nothing reads and writes config.json exactly as before.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "../config/managedPolicy.js";
import { readAuthConfig } from "../config/readAuthConfig.js";
import { readLocalConfig } from "../config/readLocalConfig.js";
import { writeStoredConfig } from "../config/storedConfig.js";
import { storedFromBearer } from "../bearerToken.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { applySelectedServer, selectServer, selectedOnlyConfig, serverErrorNote, serverHelpText, setServerLabel, stripSelectedServer } from "./select.js";

const WORK = { name: "work", url: "https://work.example", token: "bearer-work", userId: "u-work", teamId: "t-work", webUrl: "https://web.work.example", via: "--server" };

let dir: string;
let prevEnv: Record<string, string | undefined>;
const file = () => path.join(dir, "config.json");

beforeEach(() => {
  prevEnv = { CODECAST_DIR: process.env.CODECAST_DIR, [MANAGED_PREFS_ENV]: process.env[MANAGED_PREFS_ENV] };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "select-"));
  pointCodecastDir(dir);
  process.env[MANAGED_PREFS_ENV] = path.join(dir, "no-profile.json");
  resetManagedPolicyCache();
  selectServer(null);
  setServerLabel(null);
});

afterEach(() => {
  selectServer(null);
  setServerLabel(null);
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetManagedPolicyCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const writeRaw = (config: object) => fs.writeFileSync(file(), JSON.stringify(config, null, 2));

describe("with no server selected", () => {
  test("the readers and the writer treat existing config shapes exactly as before", () => {
    const shapes: object[] = [
      { convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), user_id: "u-me" },
      { convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), user_id: "u-me", team_id: "t-me", web_url: "https://web.me.example", sync_mode: "selected", sync_projects: ["/a"] },
      { sync_mode: "all" },
      {},
    ];
    for (const shape of shapes) {
      writeRaw(shape);
      const before = fs.readFileSync(file(), "utf-8");
      const auth = readAuthConfig(dir);
      const local = readLocalConfig();
      expect(auth).toEqual({ ...shape, ...("auth_token" in shape ? { auth_token: "bearer-me" } : {}) });
      expect(local).toEqual(shape);
      writeStoredConfig(file(), auth!);
      // The token is encrypted afresh on every write, so compare it decrypted and the rest as written.
      const { auth_token: wrote, ...rest } = JSON.parse(fs.readFileSync(file(), "utf-8"));
      const { auth_token: had, ...restBefore } = JSON.parse(before);
      expect(rest).toEqual(restBefore);
      expect(wrote === undefined).toBe(had === undefined);
      expect(readAuthConfig(dir)).toEqual(auth);
    }
    expect(readAuthConfig(path.join(dir, "nowhere"))).toBeNull();
    expect(selectedOnlyConfig()).toBeNull();
    expect(serverHelpText()).toBe("");
    expect(serverErrorNote()).toBe("");
  });
});

describe("with a server selected", () => {
  test("the readers see its address, token and identity, and none of the default's", () => {
    writeRaw({ convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), user_id: "u-me", team_id: "t-me", web_url: "https://web.me.example", sync_mode: "all" });
    selectServer(WORK);
    const auth = readAuthConfig(dir)!;
    expect(auth).toMatchObject({ convex_url: WORK.url, auth_token: WORK.token, user_id: WORK.userId, team_id: WORK.teamId, web_url: WORK.webUrl, sync_mode: "all" });
    expect(JSON.stringify(readLocalConfig())).not.toContain("t-me");
    expect(readLocalConfig()).toMatchObject({ convex_url: WORK.url, user_id: WORK.userId });
  });

  test("a server with no team does not inherit the default's team", () => {
    writeRaw({ convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), team_id: "t-me" });
    selectServer({ ...WORK, teamId: undefined });
    expect(readAuthConfig(dir)!.team_id).toBeUndefined();
  });

  test("a write never stores the selected server's address, token or identity in config.json", () => {
    writeRaw({ convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), user_id: "u-me", team_id: "t-me", sync_mode: "all" });
    selectServer(WORK);
    const config = readAuthConfig(dir)!;
    config.sync_mode = "selected";
    config.auth_token = "bearer-changed-by-a-caller";
    writeStoredConfig(file(), config);
    const text = fs.readFileSync(file(), "utf-8");
    for (const secret of [WORK.token, WORK.url, WORK.userId, WORK.teamId, "bearer-changed-by-a-caller"]) expect(text).not.toContain(secret);
    selectServer(null);
    expect(readAuthConfig(dir)).toMatchObject({ convex_url: "https://me.example", auth_token: "bearer-me", user_id: "u-me", team_id: "t-me", sync_mode: "selected" });
  });

  test("a team the caller picked is kept with the selected server, not the default", () => {
    writeRaw({ convex_url: "https://me.example", auth_token: storedFromBearer("bearer-me"), team_id: "t-me" });
    const kept: Array<{ team_id?: string; user_id?: string }> = [];
    selectServer(WORK, (f) => kept.push(f));
    const config = readAuthConfig(dir)!;
    config.team_id = "t-picked";
    writeStoredConfig(file(), config);
    expect(kept).toEqual([{ team_id: "t-picked" }]);
    expect(JSON.parse(fs.readFileSync(file(), "utf-8")).team_id).toBe("t-me");
  });

  test("with no config.json at all, the selected server's sign-in is the config", () => {
    selectServer(WORK);
    expect(readAuthConfig(dir)).toMatchObject({ convex_url: WORK.url, auth_token: WORK.token });
    expect(readLocalConfig()).toMatchObject({ convex_url: WORK.url });
  });

  test("the overlay does not outlive the object it was applied to", () => {
    selectServer(WORK);
    const plain = { convex_url: "https://me.example" };
    expect(stripSelectedServer(plain)).toBe(plain);
    applySelectedServer(plain);
    expect(stripSelectedServer(plain).convex_url).toBe("https://me.example");
  });
});

describe("what a command names about its server", () => {
  test("help and errors name it once a label is set", () => {
    setServerLabel({ name: "work", url: WORK.url, via: "the rule for /srv/work" });
    expect(serverHelpText()).toContain("Server: work (https://work.example), chosen by the rule for /srv/work");
    expect(serverHelpText()).toContain("--server");
    expect(serverErrorNote()).toContain("server: work (https://work.example)");
  });
});
