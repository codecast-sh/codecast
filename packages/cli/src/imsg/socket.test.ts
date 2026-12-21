import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildFixture } from "@platform/imsg/messages/fixture";
import { localBackend, type MessagesBackend } from "@platform/imsg/messages";
import { serveMessages, type MessagesService } from "@platform/imsg/service";
import { connectOurMessages, messagesSocketPath, PeerRefused } from "./socket.js";
import { localMessages } from "./run.js";
import { writeImsgSettings, imsgSettingsPath } from "./settings.js";
import { ensureImsgWriteToken } from "./writeToken.js";

// codecast's Messages client talks only to codecast's own socket, and only to codecast's signed imsg there.
// Another app's imsg on imsg's shared default (Averil's, which checks no write token) is never asked anything.

const root = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-socket-"));
const saved = { ...process.env };
// sun_path is 104 bytes; $TMPDIR on a Mac is long.
const ours = path.join("/tmp", `imsg-ours-${process.pid}.sock`);
const shared = path.join("/tmp", `imsg-shared-${process.pid}.sock`);
const calls: Record<"ours" | "shared", string[]> = { ours: [], shared: [] };
const services: MessagesService[] = [];

function recording(name: "ours" | "shared", backend: MessagesBackend): MessagesBackend {
  return new Proxy(backend, {
    get(target, key, recv) {
      const v = Reflect.get(target, key, recv);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls[name].push(String(key));
        if (key === "send") return Promise.resolve({ ok: true });
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

beforeAll(() => {
  const messages = path.join(root, "Messages");
  fs.mkdirSync(messages);
  buildFixture(messages);
  process.env.CODECAST_DIR = path.join(root, "codecast");
  process.env.IMSG_MESSAGES_DIR = messages;
  process.env.IMSG_ADDRESSBOOK_DIR = path.join(root, "AddressBook");
  process.env.CODECAST_IMSG_SOCKET = ours;
  // imsg's own default points at the other app's service: nothing of codecast's may follow it.
  process.env.IMSG_SOCKET = shared;
  writeImsgSettings({ enabled: true, enabledAt: Date.now() }, imsgSettingsPath());
  const token = ensureImsgWriteToken();
  services.push(serveMessages({ socketPath: ours, backend: recording("ours", localBackend()), writeToken: token }));
  services.push(serveMessages({ socketPath: shared, backend: recording("shared", localBackend()) }));
});

afterAll(() => {
  services.forEach((s) => s.stop());
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

const ownPeer = { peerPid: () => ({ pid: process.pid }), verifyPeer: (pid: number) => (pid === process.pid ? null : `pid ${pid} is not ours`) };

describe("codecast's Messages socket", () => {
  test("is codecast's own, under the CLI state directory, never imsg's shared default", () => {
    const prior = process.env.CODECAST_IMSG_SOCKET;
    delete process.env.CODECAST_IMSG_SOCKET;
    try {
      // IMSG_SOCKET (imsg's shared default, set in beforeAll) is ignored.
      expect(messagesSocketPath()).toBe(path.join(process.env.CODECAST_DIR!, "imsg", "service.sock"));
    } finally {
      process.env.CODECAST_IMSG_SOCKET = prior;
    }
    expect(messagesSocketPath()).toBe(ours);
  });

  test.skipIf(process.platform !== "darwin")("with another imsg on the shared socket, reads and sends still go to codecast's own service", async () => {
    calls.ours.length = 0;
    calls.shared.length = 0;
    const b = await localMessages(undefined, ownPeer);
    try {
      expect((await b.listChats({})).length).toBeGreaterThan(0);
      await b.send({ chatId: 10 } as never, { text: "hi" });
    } finally {
      b.close();
    }
    expect(calls.ours).toContain("listChats");
    expect(calls.ours).toContain("send");
    expect(calls.shared).toEqual([]);
  });

  test("a peer that is not codecast's imsg is refused, named, and asked nothing", async () => {
    calls.ours.length = 0;
    const err = await connectOurMessages({ socketPath: ours, peerPid: () => ({ pid: 4242 }), verifyPeer: () => "Averil (pid 4242) answers codecast's Messages socket but is not codecast's signed imsg" }).catch((e) => e);
    expect(err).toBeInstanceOf(PeerRefused);
    expect(String(err.message)).toContain("Averil (pid 4242)");
    expect(calls.ours).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin")("the real check: an unsigned process on the socket fails codesign and is named", async () => {
    calls.ours.length = 0;
    // This test process serves the socket, and bun is not signed as codecast's imsg.
    const err = await connectOurMessages({ socketPath: ours }).catch((e) => e);
    expect(err).toBeInstanceOf(PeerRefused);
    expect(String(err.message)).toContain(`pid ${process.pid}`);
    expect(String(err.message)).toContain("not codecast's signed imsg");
    expect(calls.ours).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin")("finds the real peer pid of a socket, and says when nothing listens", async () => {
    const { socketPeerPid } = await import("./socket.js");
    expect(socketPeerPid(ours)).toEqual({ pid: process.pid });
    expect(socketPeerPid(path.join("/tmp", `imsg-none-${process.pid}.sock`))).toEqual({ absent: true });
  });
});
