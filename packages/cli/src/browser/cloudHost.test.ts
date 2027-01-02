import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bundleToSend, copiesTo, copiesToEntry, withReservation } from "../remote/recordsHost";
import { credentialPushHosts, defaultCloudHost, hostReservations, hostsOpenToRuns, instanceNameTag, NEW_HOST_LOGINS, reachableRemoteHosts, patchHost, readHosts, registryLockPath, resolveCloudHost, sshLeashMs, toRemoteHost, upsertHost, writeHosts, type CloudHost } from "./cloudHost";

let dir: string, prev: string | undefined;
const base: CloudHost = { id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: "1.1.1.1", forwardAgent: true, idleStopMinutes: 20 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-hosts-"));
  prev = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  writeHosts([base, { ...base, id: "i-2", address: "2.2.2.2" }]);
});

afterEach(() => {
  if (prev === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("login setting on new hosts (#99)", () => {
  test("a host new to the registry starts with cloud and database credentials off; a host already registered keeps getting everything", () => {
    expect(NEW_HOST_LOGINS).toEqual({ off: ["aws", "kube", "pgpass", "netrc", "git-credentials"] });
    upsertHost({ ...base, id: "i-new" });
    expect(readHosts().find((h) => h.id === "i-new")!.logins).toEqual(NEW_HOST_LOGINS);
    // Re-registering an entry that predates the setting (cast hosts add on it again) leaves it unset: every login.
    upsertHost({ ...base, address: "3.3.3.3" });
    expect(readHosts().find((h) => h.id === "i-1")!.logins).toBeUndefined();
    // A caller's own setting wins on a new host.
    upsertHost({ ...base, id: "i-wide", logins: { off: [] } });
    expect(readHosts().find((h) => h.id === "i-wide")!.logins).toEqual({ off: [] });
  });

  test("toRemoteHost carries the setting, so every push path (daemon, prepare, wake, provision, sync-auth) reads it from the host it dials", () => {
    expect(toRemoteHost({ ...base, logins: { only: ["gh"] } }).logins).toEqual({ only: ["gh"] });
    expect("logins" in toRemoteHost(base)).toBe(false);
  });
});

describe("patchHost — field-level registry writes under a lock", () => {
  test("merges only the named fields and leaves the other entry alone; an explicit undefined clears a field", () => {
    const merged = patchHost("i-1", { address: "9.9.9.9", gitAccess: { origin: "o", read: true, write: false, checkedAt: 1 } });
    expect(merged).toEqual({ ...base, address: "9.9.9.9", gitAccess: { origin: "o", read: true, write: false, checkedAt: 1 } });
    const hosts = readHosts();
    expect(hosts.find((h) => h.id === "i-1")).toEqual(merged);
    expect(hosts.find((h) => h.id === "i-2")).toEqual({ ...base, id: "i-2", address: "2.2.2.2" });
    expect(patchHost("i-1", { gitAccess: undefined })!.gitAccess).toBeUndefined();
    expect("gitAccess" in readHosts().find((h) => h.id === "i-1")!).toBe(false);
    expect(fs.existsSync(registryLockPath())).toBe(false);
  });

  test("an unknown id returns undefined and writes nothing", () => {
    const before = fs.readFileSync(path.join(dir, "browser", "hosts.json"), "utf-8");
    expect(patchHost("i-nope", { address: "x" })).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, "browser", "hosts.json"), "utf-8")).toBe(before);
    expect(fs.existsSync(registryLockPath())).toBe(false);
  });

  test("a stale lock (older than 5s) is broken; a fresh one is waited for, then the write goes through", () => {
    const lock = registryLockPath();
    fs.writeFileSync(lock, "999999");
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lock, old, old);
    expect(patchHost("i-1", { forwardAgent: false })!.forwardAgent).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
    // A fresh lock that is never released: patchHost retries, then gives up loudly rather than clobbering.
    fs.writeFileSync(lock, "999999");
    expect(() => patchHost("i-1", { address: "x" })).toThrow(/registry is locked/);
    expect(readHosts().find((h) => h.id === "i-1")!.address).toBe("1.1.1.1");
    fs.unlinkSync(lock);
  });

  test("two processes patching different fields at once both survive (ensureUp's address write vs forward-agent --off)", () => {
    // Each child writes 30 patches of its own field with the other field untouched.
    const script = `
      import { patchHost } from ${JSON.stringify(path.resolve(import.meta.dir, "cloudHost.ts"))};
      const [field, value] = process.argv.slice(2);
      for (let i = 0; i < 30; i++) patchHost("i-1", { [field]: field === "forwardAgent" ? value === "true" : value + i });
    `;
    const file = path.join(dir, "worker.ts");
    fs.writeFileSync(file, script);
    const a = Bun.spawn([process.execPath, file, "address", "10.0.0."], { env: process.env, stdout: "pipe", stderr: "pipe" });
    const r = spawnSync(process.execPath, [file, "forwardAgent", "false"], { env: process.env, encoding: "utf-8" });
    expect(r.status).toBe(0);
    const aStatus = a.exited;
    return aStatus.then((code) => {
      expect(code).toBe(0);
      const h = readHosts().find((x) => x.id === "i-1")!;
      expect(h.address).toBe("10.0.0.29");
      expect(h.forwardAgent).toBe(false);
      expect(h.idleStopMinutes).toBe(20);
      expect(fs.existsSync(registryLockPath())).toBe(false);
    });
  });
});

describe("ensureUp — the address write is a field-level patch", () => {
  test("a forwardAgent cleared while ensureUp held a stale host object is not resurrected by its address write", async () => {
    // aws() resolves its PATH from agentSpawnPath(): ~/.local/bin first, so a
    // fake aws under a redirected HOME wins over anything on the real PATH.
    const home = path.join(dir, "home");
    const localBin = path.join(home, ".local", "bin");
    fs.mkdirSync(localBin, { recursive: true });
    fs.writeFileSync(path.join(localBin, "aws"), `#!/bin/sh
case "$*" in
  *describe-instances*) echo '{"Reservations":[{"Instances":[{"State":{"Name":"running"},"PublicIpAddress":"5.5.5.5"}]}]}';;
  *) echo '{}';;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(localBin, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // The object ensureUp was handed still says forwardAgent: true; `cast hosts forward-agent --off` ran meanwhile.
    patchHost("i-1", { forwardAgent: false, gitAccess: { origin: "o", read: true, write: true, checkedAt: 7 } });
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", `
      import { ensureUp } from ${JSON.stringify(path.resolve(import.meta.dir, "cloudHost.ts"))};
      if (Bun.which("ssh") !== ${JSON.stringify(path.join(localBin, "ssh"))}) throw new Error("fixture ssh not selected");
      console.log(JSON.stringify(await ensureUp(${JSON.stringify(base)})));
    `], { env: { ...process.env, HOME: home, PATH: `${localBin}:${process.env.PATH}` }, timeout: 30_000 });
    expect(JSON.parse(stdout).address).toBe("5.5.5.5");
    const entry = readHosts().find((h) => h.id === "i-1")!;
    expect(entry.address).toBe("5.5.5.5");
    expect(entry.forwardAgent).toBe(false);
    expect(entry.gitAccess).toEqual({ origin: "o", read: true, write: true, checkedAt: 7 });
    expect(entry.idleStopMinutes).toBe(20);
    expect(readHosts().find((h) => h.id === "i-2")!.address).toBe("2.2.2.2");
    expect(fs.existsSync(registryLockPath())).toBe(false);
  }, 40_000);
});

describe("instanceNameTag", () => {
  test("reads the Name tag a person gave the instance, and nothing for a blank or missing one", () => {
    expect(instanceNameTag({ Tags: [{ Key: "managed-by", Value: "codecast" }, { Key: "Name", Value: " acme-line-1 " }] })).toBe("acme-line-1");
    expect(instanceNameTag({ Tags: [{ Key: "Name", Value: "  " }] })).toBeUndefined();
    expect(instanceNameTag({})).toBeUndefined();
    expect(instanceNameTag(null)).toBeUndefined();
  });
});

describe("resolveCloudHost — the default skips a host reserved for one job", () => {
  test("no host named: the first open host; named: the reserved one too; all reserved: refused", () => {
    patchHost("i-1", { reservedFor: "Acme line" });
    expect(resolveCloudHost().id).toBe("i-2");
    expect(resolveCloudHost("i-1").id).toBe("i-1");
    patchHost("i-2", { reservedFor: "evals" });
    expect(() => resolveCloudHost()).toThrow("every registered cloud host is reserved for one job or not set up yet (i-1: Acme line, i-2: evals)");
  });
});

describe("hostsOpenToRuns: a run cast places by itself", () => {
  const open = async (rows: Parameters<typeof hostsOpenToRuns>[0]) => (await hostsOpenToRuns(rows)).map((h) => h.id);
  const row = (id: string, instance?: string, reserved_for?: string) => ({ device_id: id, reserved_for, ...(instance ? { cloud_host: { instance_id: instance } } : {}) });

  test("an entry that never learned its device id is matched by its instance, and its reservation is recorded", async () => {
    expect(await open(async () => [row("d1", "i-1", "Backup of the holds"), row("d2", "i-2")])).toEqual(["i-2"]);
    expect(readHosts()[0]!.reservedFor).toBe("Backup of the holds");
    // Lifted on the server, open here again.
    expect(await open(async () => [row("d1", "i-1"), row("d2", "i-2")])).toEqual(["i-1", "i-2"]);
    expect(readHosts()[0]!.reservedFor).toBeUndefined();
  });

  test("a device id the host has left does not hide the reservation on its new row", async () => {
    patchHost("i-1", { deviceId: "left" });
    expect(await open(async () => [row("left"), row("moved-to", "i-1", "evals"), row("d2", "i-2")])).toEqual(["i-2"]);
    expect(readHosts()[0]!.reservedFor).toBe("evals");
  });

  test("a host no device row speaks for takes no run, though a session may still be placed on it", async () => {
    patchHost("i-2", { deviceId: "d2" });
    expect(await open(async () => [row("d2")])).toEqual(["i-2"]);
    expect((await hostReservations(async () => [row("d2")])).map((r) => [r.host.id, r.told, r.host.reservedFor])).toEqual([["i-1", false, undefined], ["i-2", true, undefined]]);
  });

  test("with the server out of reach the last answer stands for ten minutes, then no host is open", async () => {
    const offline = async () => { throw new Error("offline"); };
    expect(await open(offline)).toEqual([]);
    await open(async () => [row("d1", "i-1"), row("d2", "i-2", "evals")]);
    expect(await open(offline)).toEqual(["i-1"]);
    expect((await hostReservations(offline, Date.now() + 11 * 60_000)).map((r) => r.told)).toEqual([false, true]);
  });
});

describe("an opt-in login and a machine other people can use", () => {
  test("it rides only onto a host the server says is open to no team", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    patchHost("i-1", { address: "1.1.1.1", deviceId: "d1", logins: on });
    const row = (shared_team_ids?: string[]) => async () => [{ device_id: "d1", cloud_host: { instance_id: "i-1" }, ...(shared_team_ids ? { shared_team_ids } : {}) }];
    const sent = async (rows: Parameters<typeof hostReservations>[0]) => toRemoteHost((await hostReservations(rows)).find((r) => r.host.id === "i-1")!.host).logins;
    expect(await sent(row())).toEqual({ off: ["aws"] });
    expect(await sent(row([]))).toEqual(on);
    expect(await sent(row(["team"]))).toEqual({ off: ["aws"] });
    patchHost("i-1", { shared: true });
    expect(await sent(row([]))).toEqual({ off: ["aws"] });
  });

  test("only an answer in the same read counts: none after a failed or empty one, however fresh the last", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    patchHost("i-1", { address: "1.1.1.1", deviceId: "d1", logins: on });
    const row = async () => [{ device_id: "d1", cloud_host: { instance_id: "i-1" }, shared_team_ids: [] }];
    const offline = async () => { throw new Error("offline"); };
    const noAnswer = [offline, async () => [], async () => [{ device_id: "someone-else", shared_team_ids: [] }]];
    for (const rows of noAnswer) {
      const [answered] = await hostReservations(row, Date.now(), readHosts().filter((h) => h.id === "i-1"));
      expect(toRemoteHost(answered!.host).logins).toEqual(on);
      // From the registry, and from the entry the good answer returned.
      for (const from of [readHosts().filter((h) => h.id === "i-1"), [answered!.host]]) {
        const [after] = await hostReservations(rows, Date.now(), from);
        expect(toRemoteHost(after!.host).logins).toEqual({ off: ["aws"] });
      }
      expect((await withReservation(toRemoteHost(answered!.host), rows)).logins).toEqual({ off: ["aws"] });
      // The reservation keeps its own fallback.
      expect(toRemoteHost(answered!.host).reservationKnown).toBe(true);
    }
    expect((await hostReservations(offline)).find((r) => r.host.id === "i-1")!.told).toBe(true);
  });

  test("the confirmation is never stored, and an entry straight from the registry sends none", async () => {
    patchHost("i-1", { address: "1.1.1.1", deviceId: "d1", logins: { off: ["aws"], also: ["antigravity"] } });
    const [read] = await hostReservations(async () => [{ device_id: "d1", cloud_host: { instance_id: "i-1" }, shared_team_ids: [] }], Date.now(), readHosts().filter((h) => h.id === "i-1"));
    expect(read!.host.ownerOnly).toBe(true);
    upsertHost(read!.host);
    const stored = readHosts().find((h) => h.id === "i-1")!;
    expect("ownerOnly" in stored).toBe(false);
    expect(toRemoteHost(stored).logins).toEqual({ off: ["aws"] });
  });

  test("a round of pushes asks again before each host that was given one", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    patchHost("i-1", { address: "1.1.1.1", deviceId: "d1", logins: on });
    const row = (teams: string[]) => async () => [{ device_id: "d1", cloud_host: { instance_id: "i-1" }, shared_team_ids: teams }];
    const [read] = await hostReservations(row([]), Date.now(), readHosts().filter((h) => h.id === "i-1"));
    const inHand = toRemoteHost(read!.host);
    const file = (path: string) => ({ path, content: "x", mode: 0o600 });
    const whole = { origin: { user_id: "U", device_id: "D", pushed_at: "t" }, files: [file("~/.grok/auth.json"), file("~/.gemini/antigravity-cli/antigravity-oauth-token-unified"), file("~/.gemini/antigravity-unified-session")], absent: [], codexTrustPaths: [] };
    expect(await bundleToSend(inHand, whole, row([]))).toEqual(whole);
    // The host still gets the rest.
    const rest = { ...whole, files: [whole.files[0]!] };
    for (const rows of [row(["team"]), async () => { throw new Error("offline"); }, async () => []]) expect(await bundleToSend(inHand, whole, rows)).toEqual(rest);
    expect(await bundleToSend({ ...inHand, address: "9.9.9.9" }, whole, row([]))).toEqual(rest);
    // Signed out here: the copy there is taken away only while the server confirms the host.
    const gone = { ...rest, absent: ["~/.codex/auth.json", "~/.gemini/antigravity-cli/antigravity-oauth-token-unified", "~/.gemini/antigravity-unified-session"] };
    expect(await bundleToSend(inHand, gone, row([]))).toEqual(gone);
    for (const rows of [row(["team"]), async () => { throw new Error("offline"); }, async () => []]) expect(await bundleToSend(inHand, gone, rows)).toEqual({ ...gone, absent: ["~/.codex/auth.json"] });
    // One with no opt-in login in it is not asked about.
    let asked = 0;
    expect(await bundleToSend(inHand, rest, async () => { asked++; return []; })).toEqual(rest);
    expect(asked).toBe(0);
  });

  test("the setting as it stands now decides, and at two entries for one address each must have it on", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    const at = (id: string, logins?: CloudHost["logins"]) => ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: "1.1.1.1", deviceId: `d-${id}`, ...(logins ? { logins } : {}) }) as CloudHost;
    const rows = async () => ["i-1", "i-2"].map((id) => ({ device_id: `d-${id}`, cloud_host: { instance_id: id }, shared_team_ids: [] }));
    const inHand = { ...toRemoteHost(at("i-1")), logins: on };
    writeHosts([at("i-1", on)]);
    expect((await withReservation(inHand, rows)).logins).toEqual(on);
    writeHosts([at("i-1")]);
    expect(await withReservation(inHand, rows)).not.toHaveProperty("logins");
    writeHosts([at("i-1", { off: ["aws"] })]);
    expect((await withReservation(inHand, rows)).logins).toEqual({ off: ["aws"] });
    writeHosts([at("i-1", on), at("i-2", on)]);
    expect((await withReservation(inHand, rows)).logins).toEqual(on);
    for (const other of [undefined, { off: [] }]) {
      writeHosts([at("i-1", on), at("i-2", other)]);
      expect((await withReservation(inHand, rows)).logins).toEqual({ off: ["aws"] });
    }
  });

  test("a CI or records label on any of a machine's device rows holds the login back, in either order", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    writeHosts([{ ...base, deviceId: "d0", logins: on }]);
    const rows = (labels: Array<string | undefined>) => async () => labels.map((reserved_for, i) => ({ device_id: `d${i}`, reserved_for, cloud_host: { instance_id: "i-1" }, shared_team_ids: [] }));
    const file = (path: string) => ({ path, content: "x", mode: 0o600 });
    const rest = { origin: { user_id: "U", device_id: "D", pushed_at: "t" }, files: [file("~/.grok/auth.json")], absent: [], codexTrustPaths: [] };
    const whole = { ...rest, files: [...rest.files, file("~/.gemini/antigravity-cli/antigravity-oauth-token-unified"), file("~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session"), file("~/.gemini/antigravity-unified-session")] };
    const inHand = { ...toRemoteHost(base), logins: on };
    expect(await bundleToSend(inHand, whole, rows(["evals", undefined]))).toEqual(whole);
    for (const strict of ["ci: pool", "records, until lifted"]) {
      for (const labels of [["evals", strict], [strict, "evals"], [undefined, strict]]) {
        expect(await bundleToSend(inHand, whole, rows(labels))).toEqual(rest);
        const [read] = await hostReservations(rows(labels));
        expect(read!.host.reservedFor).toBe(strict);
        // No push loop picks a CI machine at all.
        expect(credentialPushHosts([read!.host])).toHaveLength(strict.startsWith("ci") ? 0 : 1);
      }
    }
    // Kept for both: neither a sign-in, a renewal included, nor a home update.
    for (const labels of [["ci: pool", "records"], ["records", "ci: pool"]]) {
      writeHosts([{ ...base, deviceId: "d0", logins: on }]);
      expect(await bundleToSend(inHand, whole, rows(labels))).toEqual(rest);
      const [read] = await hostReservations(rows(labels));
      // Also from the registry, with the server out of reach.
      const [later] = await hostReservations(async () => { throw new Error("offline"); });
      for (const { host } of [read!, later!]) {
        expect([host.reservedFor, host.alsoForCi]).toEqual(["records", "ci: pool"]);
        expect(credentialPushHosts([host])).toEqual([]);
        expect(copiesToEntry(host)).toMatchObject({ signIns: "none", home: false });
      }
      expect(copiesTo(await withReservation(inHand, rows(labels)))).toMatchObject({ signIns: "none", home: false });
      // The CI label lifted: renewals again.
      const [lifted] = await hostReservations(rows(["records"]));
      expect(credentialPushHosts([lifted!.host])).toHaveLength(1);
      expect(copiesToEntry(readHosts()[0]!)).toMatchObject({ signIns: "renewals", home: false });
    }
  });

  test("a login turned off, or a host shared, moved, removed, doubled or found to be another device, while the server is asked: neither copied nor removed there", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    const entry: CloudHost = { ...base, deviceId: "d-i-1", logins: on };
    const paths = ["~/.gemini/antigravity-cli/antigravity-oauth-token-unified", "~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session", "~/.gemini/antigravity-unified-session"];
    const rest = { origin: { user_id: "U", device_id: "D", pushed_at: "t" }, files: [{ path: "~/.grok/auth.json", content: "x", mode: 0o600 }], absent: ["~/.codex/auth.json"], codexTrustPaths: [] };
    const copy = { ...rest, files: [...rest.files, ...paths.map((path) => ({ path, content: "x", mode: 0o600 }))] };
    const removal = { ...rest, absent: [...rest.absent, ...paths] };
    const inHand = { ...toRemoteHost(entry), logins: on };
    const during = (change: () => void) => async () => { change(); return ["i-1", "i-9"].map((id) => ({ device_id: `d-${id}`, cloud_host: { instance_id: id }, shared_team_ids: [] })); };
    const changes: Array<() => void> = [
      () => patchHost("i-1", { logins: { off: ["aws"], also: [] } }),
      () => patchHost("i-1", { logins: undefined }),
      () => patchHost("i-1", { shared: true }),
      () => patchHost("i-1", { address: "9.9.9.9" }),
      () => writeHosts([]),
      () => writeHosts([entry, { ...entry, id: "i-9" }]),
      () => writeHosts([{ ...entry, id: "i-9" }]),
      () => patchHost("i-1", { deviceId: "d-i-9" }),
      () => patchHost("i-1", { deviceId: undefined }),
    ];
    for (const bundle of [copy, removal]) {
      writeHosts([entry]);
      expect(await bundleToSend(inHand, bundle, during(() => {}))).toEqual(bundle);
      for (const change of changes) {
        writeHosts([entry]);
        expect(await bundleToSend(inHand, bundle, during(change))).toEqual(rest);
      }
      // The device the host had before is private and still reports the instance; the one there now is open to a team and
      // reports none. Its id is learned while the server is asked, by an entry that had the old one or none.
      for (const deviceId of ["d-i-1", undefined]) {
        writeHosts([{ ...entry, deviceId }]);
        const rows = (teams: string[], learn = () => {}) => async () => { learn(); return [{ device_id: "d-i-1", cloud_host: { instance_id: "i-1" }, shared_team_ids: [] }, { device_id: "d-now", shared_team_ids: teams }]; };
        if (!deviceId) expect(await bundleToSend(inHand, bundle, rows(["team"]))).toEqual(rest);
        expect(await bundleToSend(inHand, bundle, rows(["team"], () => patchHost("i-1", { deviceId: "d-now" })))).toEqual(rest);
        expect(await bundleToSend(inHand, bundle, rows(["team"]))).toEqual(rest);
        expect(await bundleToSend(inHand, bundle, rows([]))).toEqual(bundle);
      }
    }
  });

  test("a push that reads the reservation again decides the login again", async () => {
    const on = { off: ["aws"], also: ["antigravity"] };
    patchHost("i-1", { address: "1.1.1.1", deviceId: "d1", logins: on });
    const row = (teams: string[]) => async () => [{ device_id: "d1", cloud_host: { instance_id: "i-1" }, shared_team_ids: teams }];
    const before = await withReservation(toRemoteHost(readHosts().find((h) => h.id === "i-1")!), row([]));
    expect(before.logins).toEqual(on);
    const opened = await withReservation(before, row(["team"]));
    expect(opened.logins).toEqual({ off: ["aws"] });
    expect((await withReservation(opened, row([]))).logins).toEqual(on);
  });
});

describe("cast run and a reserved host", () => {
  const castWith = (env: Record<string, string>) => async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "index.ts"), "run", ...args], {
      cwd: path.join(import.meta.dir, "..", ".."), env: { ...process.env, CODECAST_DIR: dir, CODECAST_NO_AUTOSTART: "1", ...env }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return out + err;
  };

  const cast = castWith({});
  // Nothing listens for the ssh each command tries: what it says about the reservation comes before or beside that.
  const at = (id: string): CloudHost => ({ ...base, id, address: "127.0.0.1", keyPath: path.join(dir, "no-key"), forwardAgent: false, provider: "scaleway-mac" });
  /** A server that says i-1 is reserved and i-2 is not, while `during` runs. */
  const withServer = async (during: () => Promise<void>) => {
    const value = [{ device_id: "d1", reserved_for: "Backup of the holds", cloud_host: { instance_id: "i-1" } }, { device_id: "d2", cloud_host: { instance_id: "i-2" } }];
    const server = Bun.serve({ port: 0, fetch: (req) => new URL(req.url).pathname === "/api/query" ? Response.json({ status: "success", value, logLines: [] }) : Response.json({}, { status: 404 }) });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
    try { await during(); } finally { server.stop(true); }
  };

  test("naming a host asks the server: a reservation this machine never read is said, and one since lifted is not", () => withServer(async () => {
    writeHosts([at("i-1"), { ...at("i-2"), reservedFor: "lifted since" }]);
    // Apart, so neither can learn it from what the other recorded.
    const refused = await cast("--host", "i-1", "--", "true");
    expect(refused).toContain("i-1 is reserved for one job (Backup of the holds) and takes no other run");
    expect(refused).toContain('CAST_RUN_RESERVED="<why>" cast run --host i-1');
    // Refused before anything is dialed or sent.
    expect(refused).not.toContain("127.0.0.1");
    // An alarm shows the first line alone, so the refusal is that line, with -q too, and stdout holds nothing before it.
    for (const said of [refused, await cast("-q", "--host", "i-1", "--", "true")]) {
      expect(said.split("\n")[0]).toBe("cast: i-1 is reserved for one job (Backup of the holds) and takes no other run");
    }
    expect(await cast("--host", "i-2", "--", "true")).not.toContain("reserved for one job");
    const list = await cast("hosts");
    expect(list).toMatch(/i-1 .*RESERVED, not for other work: Backup of the holds/);
    expect(list).not.toMatch(/i-2 .*(RESERVED|reservation unknown)/);
  }), 60_000);

  test("a run that says why it is part of the job goes to the reserved host, and a blank reason is none", () => withServer(async () => {
    writeHosts([at("i-1")]);
    const as = (why: string) => castWith({ CAST_RUN_RESERVED: why })("--host", "i-1", "--", "true");
    const [said, blank] = await Promise.all([as("the nightly backup itself"), as("  ")]);
    expect(said).toContain("this run goes there because: the nightly backup itself");
    expect(said).not.toContain("takes no other run");
    expect(blank).toContain("takes no other run");
  }), 60_000);

  test("with the registry locked, what the server said still decides: a named run goes on, and the default host is never the reserved one", () => withServer(async () => {
    writeHosts([{ ...at("i-1"), reservedFor: undefined }, at("i-2")]);
    const held = setInterval(() => fs.writeFileSync(registryLockPath(), "999999"), 200);
    fs.writeFileSync(registryLockPath(), "999999");
    try {
      const [named, ours] = await Promise.all([cast("--host", "i-2", "--", "true"), hostReservations()]);
      expect(named).not.toContain("host registry is locked");
      expect(ours.map((r) => [r.host.id, r.host.reservedFor, r.told])).toEqual([["i-1", "Backup of the holds", true], ["i-2", undefined, true]]);
      expect((await defaultCloudHost()).id).toBe("i-2");
      expect(readHosts()[0]!.reservedFor).toBeUndefined();
    } finally { clearInterval(held); fs.rmSync(registryLockPath(), { force: true }); }
  }), 60_000);

  test("a host saved for checks alone and reserved since is said in the list and when named", () => withServer(async () => {
    writeHosts([]);
    fs.writeFileSync(path.join(dir, "browser", "check-hosts.json"), JSON.stringify({ hosts: [at("i-1"), at("i-2")], removed: [] }));
    const [list, named] = await Promise.all([cast("hosts"), cast("--host", "i-1", "--", "true")]);
    expect(list).toMatch(/i-1 .*RESERVED, not for other work: Backup of the holds/);
    expect(list).not.toMatch(/i-2 .*(RESERVED|reservation unknown)/);
    expect(named).toContain("i-1 is reserved for one job (Backup of the holds)");
  }), 60_000);

  test("with no server to ask, the list and a named run say the reservation is unknown, and a run with no host named goes nowhere", async () => {
    writeHosts([at("i-1")]);
    const [list, named, picked] = await Promise.all([cast("hosts"), cast("--host", "i-1", "--", "true"), cast("--", "true")]);
    expect(list).toMatch(/i-1 .*reservation unknown/);
    expect(named).toContain("i-1 may be reserved for one job: its reservation could not be read");
    expect(picked).toContain("no registered host is known to be free for any work");
  }, 60_000);
});

describe("credential pushes skip CI machines", () => {
  const h = (id: string, address: string, reservedFor?: string): CloudHost =>
    ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address, platform: "linux", ...(reservedFor ? { reservedFor } : {}) });
  const hosts = [h("i-dev", "10.0.0.1"), h("i-ci", "10.0.0.2", "ci: codecast-sh/codecast pool"), h("i-evals", "10.0.0.3", "evals")];

  test("only a ci: reservation is left out", () => {
    expect(credentialPushHosts(hosts).map((x) => x.id)).toEqual(["i-dev", "i-evals"]);
  });

  test("the reachable set a push walks never reaches a CI host", async () => {
    const probed: string[] = [];
    const reach = async (r: { address: string }) => { probed.push(r.address); return true; };
    const out = await reachableRemoteHosts([], reach, credentialPushHosts(hosts));
    expect(out.map((r) => r.address).sort()).toEqual(["10.0.0.1", "10.0.0.3"]);
    expect(probed).not.toContain("10.0.0.2");
  });
});

test("a running host gets a short wait for SSH, but one still being set up gets a whole first boot", () => {
  expect(sshLeashMs({ platform: "linux" }, true)).toBe(90_000);
  expect(sshLeashMs({ platform: "linux" }, false)).toBe(360_000);
  expect(sshLeashMs({ platform: "linux", setupUnfinished: true }, true)).toBe(360_000);
  expect(sshLeashMs({ platform: "darwin", setupUnfinished: true }, true)).toBe(25 * 60_000);
});
