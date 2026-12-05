import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildFixture } from "../messages/fixture";

// A server on the fixture archive, a client over the socket, and every
// method round tripped: what the app runs and what the CLI talks to.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-service-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "none");
const socketPath = path.join(dir, "s.sock");

let stop: () => void;
let client: import("./client").ServiceClient;
const largeName = "Alex 👋 ".repeat(100_000);

beforeAll(async () => {
  buildFixture(dir);
  const { localBackend } = await import("../messages/backend");
  const { serveMessages } = await import("./server");
  const { connectMessages } = await import("./client");
  const service = serveMessages({ socketPath, backend: {
    ...localBackend(),
    async findContacts(text) {
      if (text === "wait") return new Promise(() => {});
      return [{ name: largeName, first: null, last: null, organization: null, addresses: ["+15555550123"] }];
    },
  } });
  stop = service.stop;
  client = await connectMessages(socketPath);
});

afterAll(() => {
  client.close();
  stop();
});

describe("service", () => {
  test("large unicode replies survive socket backpressure and concurrent requests", async () => {
    const replies = await Promise.all([client.findContacts("large"), client.getChat(10), client.findContacts("large")]);
    expect((replies[0] as import("../messages/contacts").Contact[])[0]!.name).toBe(largeName);
    expect((replies[1] as import("../messages/archive").Chat).id).toBe(10);
    expect((replies[2] as import("../messages/contacts").Contact[])[0]!.name).toBe(largeName);
  });

  test("a service that never answers cannot hang a CLI forever", async () => {
    const { connectMessages } = await import("./client");
    const impatient = await connectMessages(socketPath, { requestTimeoutMs: 30 });
    try {
      await expect(impatient.findContacts("wait")).rejects.toThrow("did not answer findContacts in time");
    } finally {
      impatient.close();
    }
  });

  test("the socket is private and reads through", async () => {
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    const chats = await client.listChats();
    expect(chats.map((c) => c.id)).toEqual([10, 12, 11]);
    const messages = await client.listMessages({ chatId: 10 });
    expect(messages.find((m) => m.id === 101)!.text).toBe("hello from the archive 👋");
    expect(await client.lastMessageId()).toBe(110);
    expect((await client.getChat(11))!.name).toBe("Weekend plans");
    expect(await client.getChat(999)).toBeNull();
  });
  test("health says it came over the socket", async () => {
    const h = await client.health();
    expect(h.via).toBe("service");
    expect(h.archive.ok).toBe(true);
  });
  test("many calls in flight at once keep their ids", async () => {
    const results = await Promise.all([10, 11, 12, 10, 11].map((id) => client.getChat(id)));
    expect(results.map((c) => c!.id)).toEqual([10, 11, 12, 10, 11]);
  });
  test("an error crosses as an error", async () => {
    await expect(client.copyAttachment({ path: null }, path.join(dir, "x"))).rejects.toThrow("never downloaded");
    await expect(client.target(null, "not an address")).rejects.toThrow("not a phone number");
  });
  test("a file is copied by the side that can read it", async () => {
    const [m] = await client.listMessages({ withAttachments: true });
    const dest = path.join(dir, "copied.heic");
    await client.copyAttachment(m!.attachments[0]!, dest);
    expect(fs.readFileSync(dest, "utf8")).toBe("not really a picture");
  });
  test("no service is a typed miss", async () => {
    const { tryConnect } = await import("./client");
    expect(await tryConnect(path.join(dir, "nope.sock"))).toBeNull();
  });
});
