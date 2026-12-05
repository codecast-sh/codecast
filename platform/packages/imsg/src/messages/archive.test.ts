import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildFixture, T0 } from "./fixture";

// A small archive in the shape Messages.app writes, so every query is
// exercised without Full Disk Access. The columns are the ones chat.db has.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "no-contacts");
const ns = (ms: number) => (ms - 978_307_200_000) * 1e6;

let db: typeof import("./archive");

beforeAll(async () => {
  buildFixture(dir);
  db = await import("./archive");
});

describe("chats", () => {
  test("list newest first, with unread counts and members", () => {
    const chats = db.listChats();
    expect(chats.map((c) => c.id)).toEqual([10, 12, 11]);
    const direct = chats.find((c) => c.id === 10)!;
    expect(direct.isGroup).toBe(false);
    expect(direct.unread).toBe(1);
    expect(direct.handles.map((h) => h.address)).toEqual(["+15551230001"]);
    const group = chats.find((c) => c.id === 11)!;
    expect(group.isGroup).toBe(true);
    expect(group.name).toBe("Weekend plans");
    expect(group.unread).toBe(2);
    expect(group.handles.length).toBe(2);
  });
  test("empty chats are left out; filters work", () => {
    expect(db.listChats().some((c) => c.id === 13)).toBe(false);
    expect(db.listChats({ kind: "group" }).map((c) => c.id)).toEqual([11]);
    expect(db.listChats({ unreadOnly: true }).map((c) => c.id)).toEqual([10, 12, 11]);
    expect(db.listChats({ sinceMs: T0 + 250_000 }).map((c) => c.id)).toEqual([10, 12]);
  });
  test("by address, by name, my accounts", () => {
    expect(db.chatsWithAddress("+15551230001").map((c) => c.id)).toEqual([10, 11]);
    expect(db.chatsNamed("weekend").map((c) => c.id)).toEqual([11]);
    expect(db.myAddresses().sort()).toEqual(["+15550009999", "me@example.com"]);
    expect(db.canonicalAddress("(555) 123-0001")).toBe("+15551230001");
    expect(db.canonicalAddress("Bob@Example.com")).toBe("bob@example.com");
  });
});

describe("messages", () => {
  test("watermark pages follow row ids when iCloud imports older dates", () => {
    const original = db.db().query<{ date: number }, []>("select date from message where ROWID = 100").get()!.date;
    const writer = new Database(path.join(dir, "chat.db"));
    try {
      writer.query("update message set date = ? where ROWID = 100").run(ns(T0 + 999_999));
      const first = db.listMessages({ afterId: 99, limit: 1 });
      expect(first.map(m => m.id)).toEqual([100]);
      expect(db.listMessages({ afterId: 100, limit: 1 }).map(m => m.id)).toEqual([101]);
    } finally {
      writer.query("update message set date = ? where ROWID = 100").run(original);
      writer.close();
    }
  });
  test("a conversation decodes archived bodies and folds tapbacks in", () => {
    const rows = db.listMessages({ chatId: 10 }).reverse();
    expect(rows.map((m) => m.id)).toEqual([100, 101, 102, 110]);
    expect(rows[1]!.text).toBe("hello from the archive 👋");
    expect(rows[1]!.readAt).toBe(T0 + 61_000);
    expect(rows[0]!.tapbacks).toEqual([{ kind: "love", emoji: "❤️", fromMe: false, from: "+15551230001", at: T0 + 130_000 }]);
    // A like that was then removed leaves nothing.
    expect(rows[2]!.tapbacks).toEqual([]);
    expect(rows[2]!.isRead).toBe(false);
    expect(rows[3]!.editedAt).toBe(T0 + 401_000);
    expect(rows[3]!.replyToGuid).toBe("g102");
  });
  test("group events and attachments", () => {
    const rows = db.listMessages({ chatId: 11 }, (a) => (a === "bob@example.com" ? "Bob" : a ?? "?")).reverse();
    expect(rows[1]!.event).toBe('Bob named the group "Weekend plans"');
    expect(rows[1]!.text).toBeNull();
    expect(rows[2]!.attachments).toHaveLength(1);
    expect(rows[2]!.attachments[0]!.name).toBe("IMG_0001.heic");
    expect(rows[2]!.attachments[0]!.path).toContain("IMG_0001.heic");
    expect(db.listMessages({ withAttachments: true }).map((m) => m.id)).toEqual([108]);
  });
  test("unread across chats, search, from, since, mine", () => {
    expect(db.listMessages({ unreadOnly: true }).map((m) => m.id)).toEqual([109, 108, 106, 102]);
    expect(db.listMessages({ query: "HELLO" }).map((m) => m.id)).toEqual([109, 101]);
    expect(db.listMessages({ query: "hello", from: "+15551230001" }).map((m) => m.id)).toEqual([101]);
    expect(db.listMessages({ query: "hello", sinceMs: T0 + 250_000 }).map((m) => m.id)).toEqual([109]);
    expect(db.listMessages({ fromMe: true }).map((m) => m.id)).toEqual([110, 100]);
  });
  test("after a watermark, oldest first, without tapback rows", () => {
    expect(db.listMessages({ afterId: 101 }).map((m) => m.id)).toEqual([102, 106, 107, 108, 109, 110]);
    expect(db.lastMessageId()).toBe(110);
  });
  test("one by id or guid; counts", () => {
    expect(db.getMessage(102)!.text).toBe("see you at 7");
    expect(db.messageByGuid("g106")!.chatId).toBe(11);
    expect(db.getMessage(9999)).toBeNull();
    expect(db.counts()).toMatchObject({ chats: 4, messages: 11, handles: 3, lastAt: T0 + 400_000 });
  });
  test("apple dates both ways", () => {
    expect(db.appleToMs(0)).toBeNull();
    expect(db.appleToMs(ns(T0))).toBe(T0);
    expect(db.appleToMs((T0 - 978_307_200_000) / 1000)).toBe(T0);
  });
  test("tapbacks as events after a watermark: adds and removals, in row order", () => {
    const events = db.reactionsAfter(100);
    expect(events.map((e) => [e.id, e.kind, e.added, e.fromMe, e.targetGuid])).toEqual([
      [103, "love", true, false, "g100"],
      [104, "like", true, true, "g102"],
      [105, "like", false, true, "g102"],
    ]);
    expect(events[0]!.from).toBe("+15551230001");
    expect(events[0]!.chatId).toBe(10);
    expect(db.reactionsAfter(104).map((e) => e.id)).toEqual([105]);
    expect(db.reactionsAfter(100, { chatId: 11 })).toEqual([]);
  });
});
