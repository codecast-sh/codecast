// The `cast imsg` verbs against @platform/imsg's fixture archive, served on a
// temp socket the way the helper's `imsg serve` serves the real one: the gate
// is asked before anything is read, a refusal reads nothing, and a send goes
// out only on an approved key, once.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildFixture } from "@platform/imsg/messages/fixture";
import { localBackend, type MessagesBackend } from "@platform/imsg/messages";
import { connectMessages, serveMessages, type MessagesService } from "@platform/imsg/service";
import { ImsgRefusal, runImsgVerb, sinceMs, type ImsgGate, type SendApproval } from "./verbs.js";
import { fileLedger } from "./run.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-imsg-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "no-contacts");
const socketPath = path.join(dir, "service.sock");

const sent: Array<{ target: unknown; body: unknown }> = [];
let failNextSend = false;
let service: MessagesService;

beforeAll(() => {
  buildFixture(dir);
  const real = localBackend();
  // Everything real but the send, which would drive Messages.app.
  const backend: MessagesBackend = { ...real, send: async (target, body) => {
    if (failNextSend) {
      failNextSend = false;
      throw new Error("Messages did not answer");
    }
    sent.push({ target, body });
  } };
  service = serveMessages({ socketPath, backend });
});
afterAll(() => service.stop());

function gate(o: { refuse?: string; approval?: SendApproval } = {}) {
  const calls: string[] = [];
  const asked: any[] = [];
  const g: ImsgGate = {
    async access() {
      calls.push("access");
      if (o.refuse) throw new ImsgRefusal(o.refuse, "NOT_PRIVATE");
    },
    async approveSend(message) {
      calls.push("send");
      asked.push(message);
      return o.approval ?? { needs_approval: "sd-1", message: "Sending needs the person's approval in sd-1." };
    },
  };
  return { g, calls, asked };
}

const ledgerFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cast-imsg-ledger-")), "sent");

async function run(verb: any, args: any, g: ImsgGate, ledger = fileLedger(ledgerFile())) {
  let opened = 0;
  const result = await runImsgVerb(verb, args, {
    backend: async () => {
      opened++;
      return connectMessages(socketPath);
    },
    gate: g,
    ledger,
  });
  return { result, opened };
}

describe("reads", () => {
  test("ls lists chats newest first with names and unread counts", async () => {
    const { g, calls } = gate();
    const { result } = await run("ls", {}, g);
    expect(calls).toEqual(["access"]);
    expect(result.chats.map((c: any) => c.id)).toEqual([10, 12, 11]);
    expect(result.chats.find((c: any) => c.id === 11)).toMatchObject({ name: "Weekend plans", group: true, unread: 2 });
    expect(result.chats.find((c: any) => c.id === 10).name).toBe("+15551230001");
  });

  test("read <who> takes an address and returns the chat oldest first", async () => {
    const { g } = gate();
    const { result } = await run("read", { who: "+1 555 123 0001" }, g);
    expect(result.chat.id).toBe(10);
    const texts = result.messages.map((m: any) => m.text);
    expect(texts[0]).toBe("hi andriana");
    expect(texts).toContain("see you at 7");
    expect(result.messages[0].from).toBe("me");
  });

  test("read <who> takes the chat guid a trigger names", async () => {
    const { g } = gate();
    const { result } = await run("read", { who: "iMessage;+;chat123" }, g);
    expect(result.chat).toMatchObject({ id: 11, name: "Weekend plans" });
    await expect(run("read", { who: "iMessage;+;nope" }, g)).rejects.toThrow("No chat iMessage;+;nope");
  });

  test("search finds text across chats", async () => {
    const { g } = gate();
    const { result } = await run("search", { query: "snacks" }, g);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ chat: 11, from: "bob@example.com", text: "who is bringing snacks" });
  });

  test("unread lists incoming unread messages", async () => {
    const { g } = gate();
    const { result } = await run("unread", {}, g);
    expect(result.messages.map((m: any) => m.text)).toEqual(["see you at 7", "who is bringing snacks", "photo", "sms hello"]);
    expect(result.messages.find((m: any) => m.text === "photo").attachments).toEqual(["IMG_0001.heic"]);
  });

  test("a refused session reads nothing", async () => {
    const { g } = gate({ refuse: "Your team can read this session." });
    let opened = 0;
    await expect(
      runImsgVerb("ls", {}, { backend: async () => (opened++, connectMessages(socketPath)), gate: g, ledger: fileLedger(ledgerFile()) }),
    ).rejects.toThrow("Your team can read this session.");
    expect(opened).toBe(0);
  });

  test("an unknown who is a refusal naming cast imsg ls", async () => {
    const { g } = gate();
    await expect(run("read", { who: "999" }, g)).rejects.toThrow('Run "cast imsg ls"');
  });
});

describe("send", () => {
  test("without approval it asks with the recipient and text and sends nothing", async () => {
    sent.length = 0;
    const { g, asked } = gate();
    const { result } = await run("send", { who: "10", text: "on my way" }, g);
    expect(result.needs_approval).toBe("sd-1");
    expect(asked[0]).toEqual({ to: "+15551230001", text: "on my way" });
    expect(sent).toEqual([]);
  });

  test("a group shows its members to the approval", async () => {
    const { g, asked } = gate();
    await run("send", { who: "Weekend plans", text: "bringing chips" }, g);
    expect(asked[0]).toEqual({ to: "Weekend plans", members: ["+15551230001", "bob@example.com"], text: "bringing chips" });
  });

  test("an approved key sends once; the same key again is refused", async () => {
    sent.length = 0;
    const ledger = fileLedger(ledgerFile());
    const { g, asked } = gate({ approval: { approved: "sd-7", key: "ci-abc" } });
    const { result } = await run("send", { who: "10", text: "on my way", approval: "sd-7" }, g, ledger);
    expect(asked[0].approval).toBe("sd-7");
    expect(result).toEqual({ sent: true, to: "+15551230001", approval: "sd-7" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ text: "on my way" });
    await expect(run("send", { who: "10", text: "on my way", approval: "sd-7" }, g, ledger)).rejects.toThrow("already used to send from this Mac");
    expect(sent).toHaveLength(1);
  });

  test("two sends racing on one approval: exactly one goes out", async () => {
    sent.length = 0;
    const ledger = fileLedger(ledgerFile());
    const { g } = gate({ approval: { approved: "sd-11", key: "ci-race" } });
    const results = await Promise.allSettled([1, 2, 3].map(() => run("send", { who: "10", text: "once", approval: "sd-11" }, g, ledger)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  test("a failed send keeps its key: a retry under the same approval cannot double-send", async () => {
    sent.length = 0;
    const ledger = fileLedger(ledgerFile());
    const { g } = gate({ approval: { approved: "sd-12", key: "ci-fail" } });
    failNextSend = true;
    await expect(run("send", { who: "10", text: "maybe", approval: "sd-12" }, g, ledger)).rejects.toThrow("may or may not have reached Messages");
    await expect(run("send", { who: "10", text: "maybe", approval: "sd-12" }, g, ledger)).rejects.toThrow("already used");
    expect(sent).toEqual([]);
  });

  test("a first message to a new address targets the address", async () => {
    sent.length = 0;
    const { g } = gate({ approval: { approved: "sd-8", key: "ci-new" } });
    await run("send", { who: "new@example.com", text: "hello" }, g);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.target)).toContain("new@example.com");
  });
});

describe("ledger", () => {
  test("a key claims once, is private to the person, and expires after 30 days", () => {
    let now = Date.now();
    const dir = ledgerFile();
    const l = fileLedger(dir, () => now);
    expect(l.claim("a")).toBe(true);
    expect(l.claim("a")).toBe(false);
    expect(fs.statSync(path.join(dir, "a")).mode & 0o777).toBe(0o600);
    now += 31 * 86_400_000;
    expect(l.claim("b")).toBe(true);
    expect(fs.existsSync(path.join(dir, "a"))).toBe(false);
    expect(() => l.claim("../x")).toThrow("malformed");
  });
});

test("sinceMs", () => {
  expect(sinceMs("2d", 10 * 86_400_000)).toBe(8 * 86_400_000);
  expect(sinceMs(undefined)).toBeUndefined();
  expect(() => sinceMs("soon")).toThrow("--since takes a span");
});
