import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildFixture } from "../messages/fixture";
import { localBackend, type MessagesBackend } from "../messages/backend";
import { envWriteToken, serveMessages, type MessagesService } from "./server";
import { connectMessages } from "./client";
import { WRITE_METHODS } from "./protocol";

// A service started with a write token reads for every client and sends,
// reacts and copies files only for one presenting the token.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-write-gate-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "none");
const socketPath = path.join(dir, "s.sock");
const sent: unknown[] = [];
let service: MessagesService;

beforeAll(() => {
  buildFixture(dir);
  const backend: MessagesBackend = { ...localBackend(), send: async (_t, body) => void sent.push(body), react: async () => void sent.push("react"), copyAttachment: async () => void sent.push("copy") };
  service = serveMessages({ socketPath, backend, writeToken: "secret-1" });
});
afterAll(() => service.stop());

test("the write methods are send, react and copyAttachment", () => {
  expect([...WRITE_METHODS].sort()).toEqual(["copyAttachment", "react", "send"]);
});

test("without the token: reads work, every write is refused", async () => {
  const c = await connectMessages(socketPath);
  try {
    expect((await c.listChats()).length).toBeGreaterThan(0);
    await expect(c.send({ kind: "chat", guid: "x" } as any, { text: "hi" })).rejects.toThrow("sends only for the app that runs it");
    await expect(c.react(10, "love" as any)).rejects.toThrow("refused");
    await expect(c.copyAttachment({ path: "/etc/hosts" }, path.join(dir, "out"))).rejects.toThrow("refused");
    expect(sent).toEqual([]);
  } finally {
    c.close();
  }
});

test("the token comes from the file IMSG_WRITE_TOKEN_FILE names, and an unreadable one opens no writes", () => {
  const file = path.join(dir, "token");
  fs.writeFileSync(file, "from-file\n", { mode: 0o600 });
  expect(envWriteToken({ IMSG_WRITE_TOKEN_FILE: file, IMSG_WRITE_TOKEN: "argv" })).toBe("from-file");
  expect(envWriteToken({ IMSG_WRITE_TOKEN: "plain" })).toBe("plain");
  expect(envWriteToken({})).toBeUndefined();
  const missing = envWriteToken({ IMSG_WRITE_TOKEN_FILE: path.join(dir, "absent") });
  expect(missing).toStartWith("unreadable:");
  expect(envWriteToken({ IMSG_WRITE_TOKEN_FILE: path.join(dir, "absent") })).not.toBe(missing);
});

test("a wrong token is refused; the right one sends", async () => {
  const wrong = await connectMessages(socketPath, { writeToken: "nope" });
  const right = await connectMessages(socketPath, { writeToken: "secret-1" });
  try {
    await expect(wrong.send({ kind: "chat", guid: "x" } as any, { text: "hi" })).rejects.toThrow("refused");
    await right.send({ kind: "chat", guid: "x" } as any, { text: "hi" });
    expect(sent).toEqual([{ text: "hi" }]);
  } finally {
    wrong.close();
    right.close();
  }
});
