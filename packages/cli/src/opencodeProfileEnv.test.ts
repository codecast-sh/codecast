import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { opencodeProfileDirs, opencodeProfileEnv, opencodeProfileKeptNames, opencodeProfilesRoot } from "./opencodeProfileEnv.js";

let root: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-env-"));
  pointCodecastDir(root);
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

/** A value no real key looks like, built at runtime so no key-shaped literal sits in the source. */
const fake = (name: string): string => `fake-${Buffer.from(name).toString("hex")}`;

/** Every name a profile keeps, spelled out here and not read from the code. */
const KEPT = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "TMPDIR", "TMP", "TEMP", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "SSH_AUTH_SOCK",
  "DISPLAY", "WAYLAND_DISPLAY", "BROWSER",
  "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec", "PATHEXT",
  "EDITOR", "VISUAL", "ZDOTDIR",
  "WINDIR", "SystemDrive", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "COMPUTERNAME", "ALLUSERSPROFILE", "PUBLIC",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)",
  "CommonProgramW6432", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "PSModulePath",
];

/** Names the code never mentions, and ones OpenCode reads: none may reach a profile. */
const DROPPED = [
  "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_REGION",
  "COPILOT_GITHUB_TOKEN", "GITHUB_TOKEN", "AZURE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SOME_NEW_PROVIDER_API_KEY",
  "OPENCODE_API_KEY", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DB", "OPENCODE_FLAGS",
  "OPENCODE_PERMISSION", "OPENCODE_MODELS_URL", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_PORT", "OPENCODE_TEST_HOME",
  "XDG_DATA_DIRS", "XDG_CONFIG_DIRS", "DBUS_SESSION_BUS_ADDRESS", "CLOUDSDK_CORE_PROJECT", "GOOGLE_CLOUD_PROJECT", "NPM_TOKEN",
];

describe("where a profile lives", () => {
  test("under the codecast config dir, as an XDG tree", () => {
    const dirs = opencodeProfileDirs("work");
    expect(opencodeProfilesRoot()).toBe(path.join(root, "opencode-profiles"));
    expect(dirs).toEqual({
      dir: path.join(root, "opencode-profiles", "work"),
      data: path.join(root, "opencode-profiles", "work", "data"),
      config: path.join(root, "opencode-profiles", "work", "config"),
      state: path.join(root, "opencode-profiles", "work", "state"),
    });
  });

  test("an id the contract rejects never becomes a path", () => {
    for (const id of ["", "../x", "a/b", ".hidden", "-lead", "has space", "x".repeat(200)]) expect(() => opencodeProfileDirs(id)).toThrow();
    expect(() => opencodeProfileEnv("../x", {})).toThrow();
  });
});

describe("the profile environment", () => {
  test("moves the three XDG roots into the profile", () => {
    const env = opencodeProfileEnv("work", { XDG_DATA_HOME: "/machine/data", XDG_CONFIG_HOME: "/machine/config", XDG_STATE_HOME: "/machine/state" });
    const { data, config, state } = opencodeProfileDirs("work");
    expect([env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME]).toEqual([data, config, state]);
  });

  test("sets them when the machine sets none, and keeps everything else, the cache root included", () => {
    const env = opencodeProfileEnv("work", { PATH: "/usr/bin", HOME: "/home/x", XDG_CACHE_HOME: "/machine/cache", LANG: "C" });
    expect(env.XDG_DATA_HOME).toBe(opencodeProfileDirs("work").data);
    expect({ PATH: env.PATH, HOME: env.HOME, XDG_CACHE_HOME: env.XDG_CACHE_HOME, LANG: env.LANG }).toEqual({ PATH: "/usr/bin", HOME: "/home/x", XDG_CACHE_HOME: "/machine/cache", LANG: "C" });
  });

  test("keeps every allowlisted name, with its value", () => {
    const base: NodeJS.ProcessEnv = Object.fromEntries(KEPT.map((name) => [name, fake(name)]));
    const env = opencodeProfileEnv("work", base);
    for (const name of KEPT) expect(env[name]).toBe(fake(name));
  });

  test("drops every other name, however it is spelled, so no list has to follow what OpenCode reads", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    for (const name of DROPPED) base[name] = fake(name);
    const env = opencodeProfileEnv("work", base);
    for (const name of DROPPED) expect(env).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain("fake-");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("keeps the display and browser names so a login can open the browser, and not the session bus", () => {
    const env = opencodeProfileEnv("work", { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", BROWSER: "firefox", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" });
    expect({ DISPLAY: env.DISPLAY, WAYLAND_DISPLAY: env.WAYLAND_DISPLAY, BROWSER: env.BROWSER }).toEqual({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", BROWSER: "firefox" });
    expect(env).not.toHaveProperty("DBUS_SESSION_BUS_ADDRESS");
  });

  test("a near miss of a kept name is dropped", () => {
    const env = opencodeProfileEnv("work", { PATHS: "x", HOMEDIR: "x", LANGUAGE_KEY: "x", XLC_ALL: "x", HTTP_PROXY_TOKEN: "x", LANG: "C" });
    expect(Object.keys(env).filter((n) => !n.startsWith("XDG_") && !/^(AWS|CLOUDSDK)_/.test(n))).toEqual(["LANG"]);
  });

  test("points the AWS and gcloud credential files into the profile, whatever the machine set", () => {
    const { dir } = opencodeProfileDirs("work");
    const env = opencodeProfileEnv("work", { AWS_CONFIG_FILE: "/machine/aws/config", AWS_SHARED_CREDENTIALS_FILE: "/machine/aws/credentials", CLOUDSDK_CONFIG: "/machine/gcloud" });
    expect(env.AWS_CONFIG_FILE).toBe(path.join(dir, "aws", "config"));
    expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(path.join(dir, "aws", "credentials"));
    expect(env.CLOUDSDK_CONFIG).toBe(path.join(dir, "gcloud"));
    expect(opencodeProfileEnv("work", {}).CLOUDSDK_CONFIG).toBe(path.join(dir, "gcloud"));
    // They are pointers: nothing is made at them.
    expect(fs.existsSync(dir)).toBe(false);
  });

  test("on Windows names are not case sensitive", () => {
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const env = opencodeProfileEnv("work", { Path: "C:\bin", systemroot: "C:\Windows", Comspec: "cmd", lc_all: "C", AWS_BEARER_TOKEN_BEDROCK: fake("t"), aws_bearer_token_bedrock: fake("t") });
      expect(env.Path).toBe("C:\bin");
      expect(env.systemroot).toBe("C:\Windows");
      expect(env.Comspec).toBe("cmd");
      expect(env.lc_all).toBe("C");
      expect(JSON.stringify(env)).not.toContain("fake-");
    } finally {
      Object.defineProperty(process, "platform", { value: real, configurable: true });
    }
  });

  test("a name only differs by case on Windows: elsewhere path is not PATH", () => {
    const env = opencodeProfileEnv("work", { path: "/lowercase", PATH: "/usr/bin" });
    expect(env.PATH).toBe("/usr/bin");
    expect(env).not.toHaveProperty("path");
  });

  test("reads process.env by default and never changes it", () => {
    process.env.OPENROUTER_API_KEY = fake("openrouter");
    process.env.PATH = "/usr/bin";
    process.env.XDG_DATA_HOME = "/machine/data";
    const env = opencodeProfileEnv("work");
    expect(env).not.toHaveProperty("OPENROUTER_API_KEY");
    expect(env.XDG_DATA_HOME).toBe(opencodeProfileDirs("work").data);
    expect(process.env.OPENROUTER_API_KEY).toBe(fake("openrouter"));
    expect(process.env.XDG_DATA_HOME).toBe("/machine/data");
  });

  test("the kept names the pane shell scrub is built from are the same names", () => {
    const { names, prefix } = opencodeProfileKeptNames();
    expect(prefix).toBe("LC_");
    for (const name of KEPT.filter((n) => !n.startsWith("LC_"))) expect(names).toContain(name);
    expect(names.some((n) => /KEY|TOKEN|SECRET/i.test(n))).toBe(false);
  });
});
