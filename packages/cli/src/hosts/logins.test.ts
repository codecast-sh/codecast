import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { NEW_HOST_LOGINS, readHosts, registryLockPath, writeHosts, type CloudHost } from "../browser/cloudHost";
import { hostLoginTravels } from "../remote/agentAuth";
import { HOST_AWS_COMMAND, parseHostAws, registerHostLoginsCommand, type HostLoginsDeps } from "./logins";

let dir: string, prev: string | undefined, prevHome: string | undefined;
const legacy: CloudHost = { id: "i-old", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: "1.1.1.1", reservationReadAt: 1 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-host-logins-"));
  prev = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  prevHome = process.env.HOME;
  process.env.HOME = dir;
  writeHosts([legacy]);
});

afterEach(() => {
  if (prev === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prev;
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  setSystemTime();
  fs.rmSync(dir, { recursive: true, force: true });
});

const SERVER = Date.parse("2026-12-22T20:00:00Z");
let deps: HostLoginsDeps = { hostAws: async () => null, serverTime: async () => SERVER };

async function cast(...args: string[]): Promise<string[]> {
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  try {
    const program = new Command();
    registerHostLoginsCommand(program.command("hosts"), deps);
    await program.parseAsync(["hosts", "logins", ...args], { from: "user" });
  } finally {
    log.mockRestore();
  }
  return out;
}

describe("cast hosts logins (#99)", () => {
  test("shows, narrows, widens and resets one host's setting in the registry", async () => {
    expect((await cast("i-old"))[0]).toBe("logins to i-old: all");
    expect(readHosts()[0].logins).toBeUndefined();
    await cast("i-old", "--off", "aws,kube");
    expect(readHosts()[0].logins).toEqual({ off: ["aws", "kube"] });
    await cast("i-old", "--on", "aws");
    expect(readHosts()[0].logins).toEqual({ off: ["kube"] });
    expect((await cast("i-old", "--only", "gh,codex"))[0]).toContain("logins to i-old: only gh, codex");
    expect(readHosts()[0].logins).toEqual({ only: ["gh", "codex"] });
    await cast("i-old", "--all");
    expect(readHosts()[0].logins).toEqual({ off: [] });
  });

  test("turning on antigravity says the risk and that a copy stays, and changes nothing without --yes; the help says it too", async () => {
    const risk = "can get the account suspended";
    try {
      for (const ask of [["--on", "antigravity"], ["--only", "gh,antigravity"]]) {
        writeHosts([legacy]);
        process.exitCode = 0;
        const preview = (await cast("i-old", ...ask)).join(" ");
        for (const said of [risk, "the copy stays there", "Nothing changed. Add --yes"]) expect(preview).toContain(said);
        expect(readHosts()[0].logins).toBeUndefined();
        expect(process.exitCode).toBe(1);
        process.exitCode = 0;
        const done = await cast("i-old", ...ask, "--yes");
        expect(done[0]).toContain(risk);
        expect(done.join(" ")).not.toContain("Nothing changed");
        expect(hostLoginTravels(readHosts()[0].logins, "antigravity")).toBe(true);
        expect(process.exitCode).toBe(0);
        // Already on, it is not asked again.
        expect((await cast("i-old", "--on", "antigravity,gh")).join(" ")).not.toContain(risk);
      }
    } finally { process.exitCode = 0; }
    const program = new Command();
    registerHostLoginsCommand(program.command("hosts"), deps);
    const logins = program.commands[0]!.commands[0]!;
    let help = "";
    logins.configureOutput({ writeOut: (s) => { help += s; } }).outputHelp();
    expect(help).toContain(risk);
  });

  test("turning antigravity off again turns nothing else on, and an --off that does says so", async () => {
    for (const start of [NEW_HOST_LOGINS, { only: ["gh"] }]) {
      writeHosts([{ ...legacy, logins: start }]);
      await cast("i-old", "--on", "antigravity", "--yes");
      expect(readHosts()[0].logins).not.toEqual(start);
      expect((await cast("i-old", "--off", "antigravity")).join(" ")).not.toContain("Now also sent");
      expect(readHosts()[0].logins).toEqual(start);
    }
    writeHosts([{ ...legacy, logins: { off: ["aws", "kube"] } }]);
    expect((await cast("i-old", "--off", "aws")).join(" ")).toMatch(/Now also sent:.* kube \(--off replaces/);
  });

  test("a setting changed by another command while this one asks the server is not written over", async () => {
    const before = deps;
    writeHosts([{ ...legacy, logins: { off: [], also: ["antigravity"] } }]);
    deps = { ...before, reservations: async () => { writeHosts([{ ...legacy, logins: { off: [] } }]); return []; } };
    const exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await cast("i-old", "--off", "kube");
      expect(error.mock.calls.flat().join(" ")).toContain("was changed meanwhile; nothing changed");
      expect(exit).toHaveBeenCalledWith(1);
      expect(readHosts()[0].logins).toEqual({ off: [] });
    } finally { deps = before; exit.mockRestore(); error.mockRestore(); }
  });

  test("nor is one changed, or a host removed or replaced, at the last moment before the write", async () => {
    const on = { ...legacy, logins: { off: ["gh"], also: ["antigravity"] } };
    const exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = spyOn(console, "error").mockImplementation(() => {});
    const open = fs.openSync;
    try {
      for (const [after, says] of [
        [[{ ...on, logins: { off: ["gh"] } }], "was changed meanwhile; nothing changed"],
        [[], "was removed meanwhile; nothing changed"],
        [[{ ...on, deviceId: "another" }], "is another device than when this began; nothing changed"],
      ] as Array<[CloudHost[], string]>) {
        writeHosts([on]);
        error.mockClear(); exit.mockClear();
        let waited = false;
        // The other command has its turn while this one waits for the registry's lock.
        const lock = spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
          if (p === registryLockPath() && !waited) { waited = true; writeHosts(after); }
          return (open as (...a: unknown[]) => number)(p, ...rest);
        }) as typeof fs.openSync);
        try { await cast("i-old", "--on", "gh"); } finally { lock.mockRestore(); }
        expect(waited).toBe(true);
        expect(error.mock.calls.flat().join(" ")).toContain(says);
        expect(exit).toHaveBeenCalledWith(1);
        expect(readHosts()).toEqual(after);
      }
    } finally { exit.mockRestore(); error.mockRestore(); }
  });

  test("turning on an opt-in login says when it is held back, on a machine kept for its records too", async () => {
    const before = deps;
    const row = (teams?: string[], reserved_for?: string) => { deps = { ...before, reservations: async () => [{ device_id: "d", cloud_host: { instance_id: "i-old" }, ...(teams ? { shared_team_ids: teams } : {}), ...(reserved_for ? { reserved_for } : {}) }] }; };
    const said = async () => { writeHosts([{ ...legacy, deviceId: "d" }]); return (await cast("i-old", "--on", "antigravity", "--yes")).join(" "); };
    try {
      row();
      expect(await said()).toContain("antigravity is not sent to i-old");
      expect(readHosts()[0].logins).toEqual({ off: [], also: ["antigravity"] });
      row(["team"]);
      expect(await said()).toContain("antigravity is not sent to i-old");
      row(["team"], "records, until lifted");
      expect(await said()).toContain("antigravity is not sent to i-old");
      row([], "records, until lifted");
      expect(await said()).toContain("antigravity is not sent to i-old");
      row([]);
      expect(await said()).not.toContain("not sent");
    } finally { deps = before; }
  });
});

describe("cast hosts logins --aws-profile", () => {
  beforeEach(() => {
    process.exitCode = 0;
    deps = { hostAws: async () => ({ names: ["default", "wake", "admin"], own: [] }), serverTime: async () => SERVER };
    fs.mkdirSync(path.join(dir, ".aws"));
    fs.writeFileSync(path.join(dir, ".aws", "credentials"), ["default", "wake", "push"].map((n) => `[${n}]\naws_access_key_id = I${n}\naws_secret_access_key = SECRET${n}\n`).join("\n"));
  });
  afterEach(() => { process.exitCode = 0; });

  async function refused(...args: string[]): Promise<string> {
    const err: string[] = [];
    const e = spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
    const exit = spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    try { await expect(cast(...args)).rejects.toThrow("exit"); } finally { e.mockRestore(); exit.mockRestore(); }
    return err.join("\n");
  }

  test("says what the host loses and changes nothing without --yes; with it, stores server time even when this clock is a day behind", async () => {
    setSystemTime(new Date(SERVER - 86_400_000));
    const said = (await cast("i-old", "--aws-profile", "wake", "--aws-profile", "push")).join("\n");
    expect(said).toContain("It loses: admin.");
    expect(said).toContain("runs as wake");
    expect(said).toContain("Nothing changed");
    expect(said).not.toContain("SECRET");
    expect(process.exitCode).toBe(1);
    expect(readHosts()[0].logins).toBeUndefined();
    await cast("i-old", "--aws-profile", "wake", "--aws-profile", "push", "--yes");
    expect(readHosts()[0].logins).toEqual({ off: [], aws: { profiles: ["wake", "push"], set_at: SERVER } });
    // Undone within the same server second: still the newer change.
    await cast("i-old", "--no-aws-profile", "--yes");
    expect(readHosts()[0].logins).toEqual({ off: [], aws: { profiles: null, set_at: SERVER + 1 } });
  });

  test("a host that does not answer is described from this machine's own folder, and says so", async () => {
    deps.hostAws = async () => null;
    const said = (await cast("i-old", "--aws-profile", "wake")).join("\n");
    expect(said).toContain("It loses: push (i-old did not answer");
  });

  test("aws off for the host: the profiles are stored and it says nothing is sent until aws is on", async () => {
    await cast("i-old", "--off", "aws");
    expect((await cast("i-old", "--aws-profile", "wake", "--yes")).join("\n")).toContain("aws is off for i-old");
    await cast("i-old", "--on", "aws");
    expect(readHosts()[0].logins).toEqual({ off: [], aws: { profiles: ["wake"], set_at: SERVER } });
  });

  test("refuses, changing nothing: an unknown profile, no server time, an undo on a machine with no profiles", async () => {
    expect(await refused("i-old", "--aws-profile", "wake", "--aws-profile", "gone", "--yes")).toContain("no profile gone on this machine");
    deps.serverTime = async () => { throw new Error("server time could not be read"); };
    expect(await refused("i-old", "--aws-profile", "wake", "--yes")).toContain("server time");
    fs.rmSync(path.join(dir, ".aws"), { recursive: true });
    expect(await refused("i-old", "--no-aws-profile", "--yes")).toContain("no AWS profiles to give back");
    expect(readHosts()[0].logins).toBeUndefined();
  });

  test("--aws-profile default says it once", async () => {
    const said = (await cast("i-old", "--aws-profile", "default")).join("\n");
    expect(said).toContain("i-old will hold only default.\n");
    expect(said).not.toContain("also as default");
  });

  test("a host with a file no laptop pushed is not promised a change it will refuse", async () => {
    deps.hostAws = async () => ({ names: ["default"], own: ["~/.aws/config"] });
    const said = (await cast("i-old", "--aws-profile", "wake")).join("\n");
    expect(said).toContain("would keep its ~/.aws as it is: ~/.aws/config there is its own file");
    expect(said).not.toContain("will hold only");
  });

  test("the command run on the host reads names, own files and nothing secret, past any login banner", () => {
    const read = () => { const r = spawnSync("sh", ["-c", `echo "Welcome [root]"; ${HOST_AWS_COMMAND}`], { encoding: "utf-8", env: { ...process.env, HOME: dir } }); return { raw: r.stdout, ...parseHostAws(r.stdout) }; };
    fs.writeFileSync(path.join(dir, ".aws", "config"), "[default]\nregion = x\n[profile far]\n[sso-session y]\n");
    const r = read();
    expect(r.raw).not.toContain("SECRET");
    expect(r.names.sort()).toEqual(["default", "far", "push", "wake"]);
    expect(r.own).toEqual(["~/.aws/credentials", "~/.aws/config"]);
    fs.mkdirSync(path.join(dir, ".codecast"));
    fs.writeFileSync(path.join(dir, ".codecast", "agent-auth-origin.json"), JSON.stringify({ files: { "~/.aws/credentials": "D" } }));
    expect(read().own).toEqual(["~/.aws/config"]);
    fs.rmSync(path.join(dir, ".aws"), { recursive: true });
    expect(read()).toMatchObject({ names: [], own: [] });
  });
});

describe("a host kept for its records", () => {
  const offline = async () => { throw new Error("offline"); };
  beforeEach(() => {
    process.exitCode = 0;
    writeHosts([{ ...legacy, reservedFor: "records, until further notice" }]);
    deps = { hostAws: async () => ({ names: ["default", "wake", "admin"], own: [] }), serverTime: async () => SERVER, reservations: offline };
    fs.mkdirSync(path.join(dir, ".aws"));
    fs.writeFileSync(path.join(dir, ".aws", "credentials"), "[default]\naws_access_key_id = Id\naws_secret_access_key = SECRETd\n\n[wake]\naws_access_key_id = Iw\naws_secret_access_key = SECRETw\n");
  });
  afterEach(() => { process.exitCode = 0; });
  const stays = "It still holds the AWS profiles default, wake, admin.";

  test("a narrower AWS setting is said to leave the wider set there, before and after it is stored", async () => {
    for (const yes of [[], ["--yes"]]) {
      const said = (await cast("i-old", "--aws-profile", "wake", ...yes)).join("\n");
      expect(said).toContain("i-old loses nothing by this setting: it is kept for its records (records, until further notice)");
      expect(said).toContain(stays);
      expect(said).not.toMatch(/It loses|will hold only|daemon pushes|SECRET/);
      expect(said.split(stays)).toHaveLength(2);
    }
    expect(readHosts()[0].logins).toEqual({ off: [], aws: { profiles: ["wake"], set_at: SERVER } });
  });

  test("a login turned off stays there, and showing the setting says so too", async () => {
    for (const args of [["--off", "aws,kube"], []]) {
      const said = (await cast("i-old", ...args)).join("\n");
      expect(said).toContain("logins to i-old: all but aws, kube");
      expect(said).toContain("A login turned off here stays there and is no longer renewed.");
      expect(said).toContain(stays);
      expect(said).not.toContain("daemon pushes");
    }
    deps.hostAws = async () => null;
    expect((await cast("i-old")).join("\n")).toContain("It did not answer, so which AWS profiles it still holds is unknown.");
  });

  test("once the reservation is lifted the command speaks and acts as for any host, which is not asked just to show the setting", async () => {
    deps.reservations = async () => [{ device_id: "d", cloud_host: { instance_id: "i-old" } }];
    expect((await cast("i-old", "--aws-profile", "wake")).join("\n")).toContain("It loses: admin.");
    deps.hostAws = async () => { throw new Error("asked"); };
    expect(await cast("i-old")).toEqual(["logins to i-old: all"]);
    expect((await cast("i-old", "--off", "kube")).join("\n")).toContain("the daemon pushes the new set within a minute");
  });
});
