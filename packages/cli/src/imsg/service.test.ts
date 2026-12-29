import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildFixture } from "@platform/imsg/messages/fixture";
import { disableMessages, enableMessages, ensureMessagesService, formatMessagesStatus, readGrants, readServiceState } from "./service.js";
import { serveMessages } from "@platform/imsg/service";
import { localBackend } from "@platform/imsg/messages";
import { readImsgSettings } from "./settings.js";
import { isPidAlive } from "../workspace/chrome.js";
import { setupWindowArgs, HELPER_TCC_SERVICES } from "../computer/permissions.js";


describe("the Messages service", () => {
  const saved = { ...process.env };
  let root = "";
  let app = "";
  let settingsFile = "";

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-svc-"));
    // Every path imsg would read on the real Mac points into the sandbox, so
    // nothing here touches chat.db, the TCC database or Contacts.
    const messages = path.join(root, "Messages");
    fs.mkdirSync(messages);
    buildFixture(messages);
    process.env.CODECAST_DIR = path.join(root, "codecast");
    process.env.IMSG_MESSAGES_DIR = messages;
    process.env.IMSG_TCC_DB = path.join(root, "no-tcc.db");
    process.env.IMSG_ADDRESSBOOK_DIR = path.join(root, "AddressBook");
    // sun_path is 104 bytes; $TMPDIR on a Mac is long.
    process.env.CODECAST_IMSG_SOCKET = path.join("/tmp", `imsg-svc-${process.pid}.sock`);
    settingsFile = path.join(root, "codecast", "imsg.json");

    // A helper bundle whose executable is the fake service.
    app = path.join(root, "codecast computer.app");
    fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
    const exe = path.join(app, "Contents/MacOS/codecast-computer");
    fs.writeFileSync(exe, `#!/bin/bash\nexec "${process.execPath}" "${path.join(import.meta.dir, "__fixtures__/fakeMessagesHelper.ts")}" "$@"\n`, { mode: 0o755 });
  });

  afterAll(async () => {
    await disableMessages({ settingsFile, print: () => {}, stopWaitMs: 2_000 });
    process.env = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const helper = () => ({ appPath: app, executablePath: path.join(app, "Contents/MacOS/codecast-computer") });
  // The downloaded imsg, as fetch.ts reports it (fetch.test.ts covers the download itself).
  const imsg = async () => ({ ok: true as const, path: "/downloaded/imsg", downloaded: false });

  test("does nothing while Messages is off on this Mac, and downloads nothing", async () => {
    let fetched = 0;
    const result = await ensureMessagesService({ settingsFile, helper, imsg: async () => (fetched++, imsg()), route: "direct" });
    expect(result).toMatchObject({ ok: false, off: true });
    expect(fetched).toBe(0);
    expect(readServiceState()).toBeNull();
  });

  test.skipIf(process.platform !== "darwin")("enable writes the setting, starts the service, opens setup and reports the grants from the service", async () => {
    const lines: string[] = [];
    const opened: string[] = [];
    const status = await enableMessages({ settingsFile, helper, imsg, route: "direct", version: "1.0.0", print: (l) => lines.push(l), openWindow: (p) => void opened.push(p), peer: { verifyPeer: () => null } });

    expect(readImsgSettings(settingsFile).enabled).toBe(true);
    expect(status.service).toMatchObject({ ok: true, started: true, socketPath: process.env.CODECAST_IMSG_SOCKET });
    // The fixture archive is readable, so the service reports the archive grant;
    // Automation reads a TCC database that is not there.
    expect(status.fullDiskAccess).toBe("granted");
    expect(status.automation).toBe("unknown");
    expect(status.servedBy).toBeUndefined();
    expect(opened).toEqual([app]);
    expect(lines.join("\n")).toContain("Full Disk Access (read your messages): granted");
    expect(lines.join("\n")).toContain("Automation for Messages (send): unknown");

    const state = readServiceState()!;
    expect(isPidAlive(state.pid)).toBe(true);

    // A second call finds the live one.
    const again = await ensureMessagesService({ settingsFile, helper, imsg, route: "direct", version: "1.0.0" });
    expect(again).toMatchObject({ ok: true, started: false, pid: state.pid });

    // The daemon's check every minute leaves the 188 MB file of a running service unread,
    // unless the file is gone.
    let read = 0;
    const counted = async () => (read++, imsg());
    const ask = (imsgOnDisk: () => boolean) => ensureMessagesService({ settingsFile, helper, imsg: counted, imsgOnDisk, route: "direct", version: "1.0.0" });
    expect(await ask(() => true)).toMatchObject({ ok: true, started: false, pid: state.pid });
    expect(read).toBe(0);
    expect(await ask(() => false)).toMatchObject({ ok: true, started: false, pid: state.pid });
    expect(read).toBe(1);
  }, 30_000);

  test.skipIf(process.platform !== "darwin")("a service from another release is replaced", async () => {
    const before = readServiceState()!;
    const result = await ensureMessagesService({ settingsFile, helper, imsg, route: "direct", version: "1.0.1", stopWaitMs: 3_000 });
    expect(result).toMatchObject({ ok: true, started: true });
    expect(isPidAlive(before.pid)).toBe(false);
    expect(readServiceState()!.version).toBe("1.0.1");
  }, 30_000);

  test.skipIf(process.platform !== "darwin")("disable turns it off and stops the service", async () => {
    const pid = readServiceState()!.pid;
    const lines: string[] = [];
    const status = await disableMessages({ settingsFile, print: (l) => lines.push(l), stopWaitMs: 3_000 });
    expect(status.enabled).toBe(false);
    expect(readImsgSettings(settingsFile).enabled).toBe(false);
    expect(isPidAlive(pid)).toBe(false);
    expect(readServiceState()).toBeNull();
    expect(lines[0]).toContain("Messages is off on this Mac");
  }, 30_000);

  test.skipIf(process.platform !== "darwin")("no verified imsg download: refused, and the helper is never started", async () => {
    fs.writeFileSync(path.join(root, "codecast", "imsg.json"), JSON.stringify({ enabled: true }));
    let materialized = 0;
    const result = await ensureMessagesService({
      settingsFile, route: "direct",
      helper: () => (materialized++, helper()),
      imsg: async () => ({ ok: false, reason: "the downloaded imsg hashed to x, not the y this cast pins; refusing it" }),
    });
    expect(result).toEqual({ ok: false, reason: "the downloaded imsg hashed to x, not the y this cast pins; refusing it" });
    expect(materialized).toBe(0);
    expect(readServiceState()).toBeNull();
    fs.writeFileSync(path.join(root, "codecast", "imsg.json"), JSON.stringify({ enabled: false }));
  });
});

describe("the helper's setup window and reset", () => {
  test("shows the Messages rows only when Messages is on", () => {
    expect(setupWindowArgs(undefined, false)).toEqual(["--permissions"]);
    expect(setupWindowArgs(undefined, true)).toEqual(["--permissions", "--messages"]);
    expect(setupWindowArgs("accessibility", true)).toEqual(["--permission", "accessibility"]);
  });

  test("reset clears the Messages grants too", () => {
    expect([...HELPER_TCC_SERVICES]).toEqual(["Accessibility", "ScreenCapture", "SystemPolicyAllFiles", "AppleEvents"]);
  });

  test("names a socket another program answers, and says its grants are not codecast computer's", () => {
    const lines = formatMessagesStatus({ enabled: true, service: { ok: true, socketPath: "/s", pid: 1, started: false }, fullDiskAccess: "unknown", automation: "unknown", servedBy: "sh.averil.app", setupOpened: false });
    expect(lines.join("\n")).toContain("answered by sh.averil.app");
    expect(lines.join("\n")).toContain("Full Disk Access (read your messages): unknown while sh.averil.app answers");
    expect(lines.join("\n")).toContain("Turn on codecast computer under System Settings");
  });
});

describe("reading the grants through the socket", () => {
  // The peer check is socket.test.ts's; here any in-process server passes it.
  const anyPeer = { peerPid: () => ({ pid: process.pid }), verifyPeer: () => null };
  // Another app's imsg can read the archive with its own Full Disk Access: that must never read as codecast computer's grant.
  const serveAs = (client: string, archiveOk: boolean) => {
    const socketPath = path.join("/tmp", `imsg-grants-${process.pid}-${client.length}-${archiveOk}.sock`);
    const backend = localBackend();
    const service = serveMessages({ socketPath, backend: { ...backend, async health() {
      return { ...(await backend.health()), client, archive: archiveOk ? { ok: true as const, chats: 1, messages: 1, lastAt: null, accounts: [] } : { ok: false as const, reason: "EPERM" }, automation: "granted" as const };
    } } });
    return { socketPath, stop: service.stop };
  };

  test("another app answering reports codecast computer's grants as unknown, naming the app", async () => {
    const s = serveAs("com.eaiden.desktop", true);
    try {
      expect(await readGrants(s.socketPath, 2_000, anyPeer)).toEqual({ fullDiskAccess: "unknown", automation: "unknown", servedBy: "com.eaiden.desktop" });
    } finally {
      s.stop();
    }
  });

  test("codecast computer answering reports its own grants", async () => {
    const granted = serveAs("sh.codecast.computer", true);
    const off = serveAs("sh.codecast.computer", false);
    try {
      expect(await readGrants(granted.socketPath, 2_000, anyPeer)).toEqual({ fullDiskAccess: "granted", automation: "granted" });
      expect((await readGrants(off.socketPath, 2_000, anyPeer)).fullDiskAccess).toBe("off");
      const refused = await readGrants(granted.socketPath, 2_000, { peerPid: () => ({ pid: 4242 }), verifyPeer: () => "pid 4242 is not codecast's signed imsg" });
      expect(refused).toMatchObject({ fullDiskAccess: "unknown", automation: "unknown" });
      expect(refused.peerProblem).toContain("pid 4242 is not codecast's signed imsg");
    } finally {
      granted.stop();
      off.stop();
    }
  });
});
