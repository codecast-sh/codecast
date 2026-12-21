// The watcher against a real Messages service serving a fixture archive on a
// temp socket: a new incoming row posts exactly one envelope with no body, a
// row from me posts nothing, the watermark survives a restart, and turning
// Messages off clears it. Never the person's own socket or chat.db.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { buildFixture, T0 } from "@platform/imsg/messages/fixture";
import { localBackend } from "@platform/imsg/messages";
import { serveMessages, type MessagesService } from "@platform/imsg/service";
import { createImsgWatch, MISSING_CHAT_TRIES, PEER_REFUSED_BACKOFF_MS, type ImsgEnvelope, type ImsgWatch } from "./watch";

let dir: string;
let service: MessagesService;
let socketPath: string;
let stateFile: string;
let savedDir: string | undefined;
const watches: ImsgWatch[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-watch-"));
  buildFixture(dir);
  savedDir = process.env.IMSG_MESSAGES_DIR;
  process.env.IMSG_MESSAGES_DIR = dir;
  socketPath = path.join(dir, "s.sock");
  stateFile = path.join(dir, "state", "imsg-watch.json");
  service = serveMessages({ socketPath, backend: localBackend() });
});

afterEach(() => {
  for (const w of watches.splice(0)) w.stop();
  service.stop();
  if (savedDir === undefined) delete process.env.IMSG_MESSAGES_DIR;
  else process.env.IMSG_MESSAGES_DIR = savedDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const ns = (ms: number) => (ms - 978_307_200_000) * 1e6;

function insertMessage(id: number, o: { chat: number; handle: number; text: string; fromMe?: boolean }) {
  const db = new Database(path.join(dir, "chat.db"));
  db.prepare("insert into message (ROWID, guid, text, handle_id, service, date, is_from_me) values (?, ?, ?, ?, 'iMessage', ?, ?)").run(id, `g${id}`, o.text, o.fromMe ? 0 : o.handle, ns(T0 + id * 1000), o.fromMe ? 1 : 0);
  db.prepare("insert into chat_message_join values (?, ?, ?)").run(o.chat, id, ns(T0 + id * 1000));
  db.close();
}

function watch(posted: ImsgEnvelope[], enabled = () => true) {
  const w = createImsgWatch({ socketPath, stateFile, enabled, pollMs: 60_000, peerPid: () => ({ pid: process.pid }), verifyPeer: () => null, post: async (e) => void posted.push(structuredClone(e)) });
  watches.push(w);
  return w;
}

describe("imsg watch", () => {
  test("first start sets the watermark at the archive's end, then posts one bodiless envelope per new incoming text", async () => {
    const posted: ImsgEnvelope[] = [];
    const w = watch(posted);
    await w.tick();
    expect(posted).toEqual([]);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf-8"))).toEqual({ afterId: 110 });

    insertMessage(200, { chat: 11, handle: 2, text: "secret snack plans" });
    insertMessage(201, { chat: 10, handle: 1, text: "my own reply", fromMe: true });
    await w.tick();
    expect(posted).toEqual([
      { message_guid: "g200", chat_id: 11, chat_guid: "iMessage;+;chat123", is_group: true, from: "bob@example.com", at: T0 + 200_000 },
    ]);
    expect(JSON.stringify(posted)).not.toMatch(/secret|snack|Weekend/);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf-8"))).toEqual({ afterId: 201 });

    await w.tick();
    expect(posted).toHaveLength(1);
  });

  test("the watermark survives a restart, and a failed post is retried", async () => {
    const first: ImsgEnvelope[] = [];
    const a = watch(first);
    await a.tick();
    a.stop();

    insertMessage(300, { chat: 10, handle: 1, text: "while you were away" });
    let fail = true;
    const second: ImsgEnvelope[] = [];
    const b = createImsgWatch({
      socketPath, stateFile, enabled: () => true, pollMs: 60_000, peerPid: () => ({ pid: process.pid }), verifyPeer: () => null,
      post: async (e) => {
        if (fail) throw new Error("offline");
        second.push(e);
      },
    });
    watches.push(b);
    await b.tick();
    expect(second).toEqual([]);
    fail = false;
    await b.tick();
    expect(second.map((e) => [e.message_guid, e.from, e.chat_guid])).toEqual([["g300", "+15551230001", "iMessage;-;+15551230001"]]);
  });

  test("a row whose chat is not there yet waits for it, then is skipped out loud", async () => {
    const posted: ImsgEnvelope[] = [];
    const lines: string[] = [];
    const w = createImsgWatch({ socketPath, stateFile, enabled: () => true, pollMs: 60_000, peerPid: () => ({ pid: process.pid }), verifyPeer: () => null, post: async (e) => void posted.push(e), log: (l) => lines.push(l) });
    watches.push(w);
    await w.tick();
    insertMessage(400, { chat: 99, handle: 1, text: "orphan" });
    for (let i = 0; i < MISSING_CHAT_TRIES - 1; i++) await w.tick();
    expect(JSON.parse(fs.readFileSync(stateFile, "utf-8"))).toEqual({ afterId: 110 });
    insertMessage(401, { chat: 10, handle: 1, text: "after the orphan" });
    await w.tick();
    expect(lines.some((l) => l.includes("skipped archive row 400"))).toBe(true);
    expect(posted.map((e) => e.message_guid)).toEqual(["g401"]);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf-8"))).toEqual({ afterId: 401 });
  });

  test("a missing service is quiet and logged once; off clears the watermark", async () => {
    const lines: string[] = [];
    const missing = createImsgWatch({ socketPath: path.join(dir, "none.sock"), stateFile, enabled: () => true, pollMs: 60_000, peerPid: () => ({ absent: true as const }), post: async () => {}, log: (l) => lines.push(l) });
    watches.push(missing);
    await missing.tick();
    await missing.tick();
    expect(lines.filter((l) => l.includes("no Messages service"))).toHaveLength(1);

    let on = true;
    const w = watch([], () => on);
    await w.tick();
    expect(fs.existsSync(stateFile)).toBe(true);
    on = false;
    await w.tick();
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  test("a refused peer is checked again only after a growing wait", async () => {
    let t = 1_000_000;
    let checks = 0;
    const lines: string[] = [];
    const w = createImsgWatch({
      socketPath, stateFile, enabled: () => true, pollMs: 60_000, now: () => t,
      peerPid: () => ({ pid: 4242 }),
      verifyPeer: async () => (checks++, "Averil (pid 4242) answers codecast's Messages socket but is not codecast's signed imsg"),
      post: async () => {}, log: (l) => lines.push(l),
    });
    watches.push(w);
    await w.tick();
    expect(checks).toBe(1);
    for (let i = 0; i < 4; i++) { t += 1_000; await w.tick(); }
    expect(checks).toBe(1);
    t += PEER_REFUSED_BACKOFF_MS;
    await w.tick();
    expect(checks).toBe(2);
    t += PEER_REFUSED_BACKOFF_MS;
    await w.tick();
    expect(checks).toBe(2);
    t += PEER_REFUSED_BACKOFF_MS;
    await w.tick();
    expect(checks).toBe(3);
    expect(lines.filter((l) => l.includes("Averil (pid 4242)"))).toHaveLength(1);
  });
});
