import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { forcedUpdateRefusal, inAnotherHome } from "../agentEnv.js";
import { automaticUpdates as setting, updatesOffReason } from "./automaticUpdates.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-updates-"));
const file = path.join(dir, "config.json");
beforeEach(() => fs.rmSync(file, { recursive: true, force: true }));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const home = path.join(dir, "home");
const inHome = path.join(home, ".codecast", "config.json");
fs.mkdirSync(path.dirname(inHome), { recursive: true });
beforeEach(() => fs.rmSync(inHome, { force: true }));
const automaticUpdates = (configFile: string, at = home, userHome: string | null = home) => setting(configFile, at, userHome);
const read = (text: string) => { fs.writeFileSync(file, text); return automaticUpdates(file); };

test("on by default, also before there is a settings file; off when a person said so", () => {
  expect(automaticUpdates(file)).toBe("on");
  expect(read("{}")).toBe("on");
  expect(read('{"auto_update":true}')).toBe("on");
  expect(read('{"auto_update":false}')).toBe("off");
});

test("a token this machine cannot decrypt does not hide the setting", () => {
  expect(read('{"auth_token":"enc:v1:broken","auto_update":false}')).toBe("off");
});

test("settings that cannot be read are not taken for the default", () => {
  for (const text of ["", '{"auto_update":fal', "null", "[]", '"off"']) expect(read(text)).toBe("unreadable");
  fs.rmSync(file);
  fs.mkdirSync(file);
  expect(automaticUpdates(file)).toBe("unreadable");
});

test("a team's policy decides over the file", () => {
  expect(read('{"auto_update":true,"team_policy":{"team_id":"t1","team_name":"Acme","policy":{"auto_update":"off"}}}')).toBe("off");
});

test("a HOME that is not the user's own installs nothing, whatever its settings say", () => {
  const madeUp = path.join(dir, "made-up");
  fs.mkdirSync(madeUp, { recursive: true });
  expect(automaticUpdates(path.join(madeUp, ".codecast", "config.json"), madeUp)).toBe("other-home");
  expect(updatesOffReason("other-home", file)).toContain("is not your home folder");
  // The same folder by another name is the user's own.
  const link = path.join(dir, "home-link");
  fs.symlinkSync(home, link);
  expect(automaticUpdates(file, link)).toBe("on");
  // No home known for this user: the file alone decides.
  expect(automaticUpdates(file, madeUp, null)).toBe("on");
});

test("a forced release is installed by the daemon in the user's own home, and never from another HOME or a managed install", () => {
  expect([inAnotherHome(home, home), inAnotherHome(home, null), inAnotherHome(dir, home)]).toEqual([false, false, true]);
  expect(forcedUpdateRefusal(false, false)).toBeNull();
  expect(forcedUpdateRefusal(false, true)).toContain("HOME is not the user's home folder");
  expect(forcedUpdateRefusal(true, false)).toContain("MDM");
});

test("the setting in the user's own home counts beside the file cast was pointed at", () => {
  fs.writeFileSync(inHome, '{"auto_update":false}');
  expect(automaticUpdates(file)).toBe("off");
  expect(automaticUpdates(file, path.join(dir, "made-up"))).toBe("off");
  fs.writeFileSync(inHome, "{");
  expect(automaticUpdates(file)).toBe("unreadable");
});

describe("the update every command looks for", () => {
  const index = fs.readFileSync(path.join(import.meta.dir, "..", "index.ts"), "utf-8");
  const START = "autoUpdateSettled = checkForUpdates().then(";
  const from = index.indexOf(START) + START.length;
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(`const run = ${index.slice(from, index.indexOf("\n});", from) + 2)};\nexport { run };`).replace(/export\s*{[^}]*};?/, "");

  async function did(at: string): Promise<string[]> {
    const calls: string[] = [];
    const note = (name: string, answer?: unknown) => () => { calls.push(name); return answer; };
    const deps: Record<string, unknown> = {
      isDevMode: () => false, isManagedInstall: () => false, CONFIG_FILE: path.join(at, ".codecast", "config.json"),
      automaticUpdates: (f: string) => automaticUpdates(f, at),
      showUpdateNotice: note("notice"), readConfig: () => null, updateRecentlyFailed: () => false, daemonPids: () => new Set(),
      console: { error: () => {} }, performUpdate: note("install", { success: true }), UPDATE_IN_PROGRESS: "busy",
      bounceDaemonIfBuildChanged: note("restart", true), recordUpdateFailure: note("failed"),
    };
    await new Function(...Object.keys(deps), `let autoUpdateInstalling = false; ${body}; return run("9.9.9");`)(...Object.values(deps));
    return calls;
  }

  test("a made-up HOME on a machine with updates off installs nothing and restarts nothing", async () => {
    const madeUp = path.join(dir, "made-up-2");
    fs.mkdirSync(madeUp);
    fs.writeFileSync(inHome, '{"auto_update":false}');
    expect(await did(madeUp)).toEqual(["notice"]);
    fs.rmSync(inHome);
    expect(await did(madeUp)).toEqual(["notice"]);
    expect(await did(home)).toEqual(["install", "restart"]);
  });
});
