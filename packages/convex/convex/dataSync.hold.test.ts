// The hold on shared data folders (lib/dataSyncHold.ts), driven by the client
// every machine runs: the real syncOnce over a small adapter in place of
// convexApi.ts, with a temp home per machine.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { convexTest } from "convex-test";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { DEVICE_BOUND_TOKEN_PREFIX, presentToken } from "@platform/auth/tokenFormat";
import { convexDataSyncApi } from "../../cli/src/dataSync/convexApi";
import { syncOnce, type DataSyncApi } from "../../cli/src/dataSync/engine";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { commit } from "./dataSync";
import { isRecordsReservation } from "./deviceRouting";
import { allModules } from "./testModules.testkit";

const FOLDER = ".local/share/tool/data";
const LABEL = "records, until lifted";
const REFUSED = "Shared folders are paused while this machine is kept for its records";
const HOUR = 60 * 60 * 1000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const homes: string[] = [];
let clock: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  clock?.mockRestore();
  clock = undefined;
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

type Call = "folders" | "changes" | "knownContents" | "upload" | "commit";

async function world() {
  const t = convexTest(schema, allModules);
  let tokens = 0;
  const person = async (name: string) => {
    const user = await t.run((ctx) => ctx.db.insert("users", { name } as any));
    /** An api token; one with a device is bound to it, as `cast hosts` mints them. */
    const token = async (device?: string) => {
      const secret = `${device ? DEVICE_BOUND_TOKEN_PREFIX : ""}${String(++tokens).padStart(64, "0")}`;
      await t.run(async (ctx) => { await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(secret), name: "cli", created_at: 1, last_used_at: 1, device_id: device } as any); });
      return device ? presentToken(secret, device) : secret;
    };
    const plain = await token();
    const device = (device_id: string, reserved_for?: string) =>
      t.run((ctx) => ctx.db.insert("devices", { user_id: user, device_id, label: `Label ${device_id}`, platform: "linux", last_seen: 1, status: "offline", reserved_for } as any));
    const all = (table: "data_files" | "data_sync_held" | "data_folders"): Promise<any[]> =>
      t.run(async (ctx) => (await (ctx.db.query(table) as any).collect()).filter((r: any) => r.user_id === user));
    return {
      user, token, plain, device,
      reserve: async (device_id: string, reserved_for: string | undefined) => t.run(async (ctx) => {
        const row = (await ctx.db.query("devices").collect()).find((d) => d.user_id === user && d.device_id === device_id)!;
        await ctx.db.patch(row._id, { reserved_for });
      }),
      declare: (folder = FOLDER) => t.mutation(api.dataSync.declareFolders, { api_token: plain, folders: [{ path: folder }] }),
      file: async (rel: string) => (await all("data_files")).find((r) => r.rel === rel),
      files: () => all("data_files"),
      held: () => all("data_sync_held"),
      folders: () => all("data_folders"),
      list: async () => (await t.query(api.dataSync.heldChanges, { api_token: plain })).rows,
      hold: (on: boolean, reason = "asked for") => t.mutation(api.dataSync.setHold, { api_token: plain, on, reason }),
      signedIn: t.withIdentity({ subject: `${user}|session` }),
    };
  };
  const text = (id: any): Promise<string | null> => t.run(async (ctx) => (await ctx.storage.get(id))?.text() ?? null);
  /** A commit without a client: what the server does with one change. */
  const put = async (who: Awaited<ReturnType<typeof person>>, device_id: string | undefined, changes: Array<[string, string | null]>, api_token = who.plain) => {
    const sent = [];
    for (const [rel, body] of changes) {
      if (body === null) { sent.push({ folder: FOLDER, rel, sha256: (await who.file(rel))?.sha256 ?? sha(""), size: 0, mtime: Date.now(), deleted: true }); continue; }
      const storage_id = await t.run((ctx) => ctx.storage.store(new Blob([body])));
      sent.push({ folder: FOLDER, rel, sha256: sha(body), size: Buffer.byteLength(body), mtime: Date.now(), deleted: false, storage_id });
    }
    return await t.mutation(api.dataSync.commit, { api_token, device_id, changes: sent });
  };

  /** One machine: its own home, the real client, a page of three unless told otherwise. */
  const machine = (api_token: string, device_id: string, limit: number | undefined = 3) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `hold-${device_id}-`));
    homes.push(home);
    const stateDir = path.join(home, ".codecast", "data-sync");
    const abs = (rel: string) => path.join(home, FOLDER, rel);
    const calls: Call[] = [];
    let before: (call: Call) => Promise<unknown> = async () => {};
    const at = async (call: Call) => {
      calls.push(call);
      if (calls.length > 2000) throw new Error("the pass does not end");
      await before(call);
    };
    const client: DataSyncApi = {
      async declareFolders() {},
      async folders() { await at("folders"); return await t.query(api.dataSync.folders, { api_token }); },
      async changes(since) { await at("changes"); return await t.query(api.dataSync.changes, { api_token, since, limit }); },
      async knownContents(shas) { if (!shas.length) return []; await at("knownContents"); return await t.query(api.dataSync.knownContents, { api_token, shas }); },
      async upload(bytes) {
        await at("upload");
        await t.mutation(api.dataSync.uploadUrl, { api_token });
        return await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(bytes)])));
      },
      async commit(changes) { await at("commit"); return await t.mutation(api.dataSync.commit, { api_token, device_id, changes: changes as any }); },
      async download(url) {
        return Buffer.from(await t.run(async (ctx) => {
          for (const r of await ctx.db.query("data_files").collect()) {
            if (r.storage_id && (await ctx.storage.getUrl(r.storage_id)) === url) return await (await ctx.storage.get(r.storage_id))!.arrayBuffer();
          }
          throw new Error("no such content");
        }));
      },
    };
    return {
      stateDir, calls,
      sync: async (hook?: (call: Call) => Promise<unknown>) => {
        calls.length = 0;
        before = hook ?? (async () => {});
        return await syncOnce({ home, stateDir, api: client });
      },
      write(rel: string, body: string, age = 10_000) {
        fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
        fs.writeFileSync(abs(rel), body);
        const when = new Date(Date.now() - age);
        fs.utimesSync(abs(rel), when, when);
      },
      rm: (rel: string) => fs.rmSync(abs(rel)),
      read: (rel: string) => (fs.existsSync(abs(rel)) ? fs.readFileSync(abs(rel), "utf8") : null),
      state: () => fs.readFileSync(path.join(stateDir, "state.json"), "utf8"),
      conflicts: (): string[] => {
        const root = path.join(stateDir, "conflicts");
        if (!fs.existsSync(root)) return [];
        return (fs.readdirSync(root, { recursive: true }) as string[]).map((f) => path.join(root, f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, "utf8"));
      },
    };
  };
  return { t, person, put, text, machine };
}

/** Ana with machines a and b level on the given files, and a third machine reserved for records unless told otherwise. */
async function level(files: Record<string, string>, reserved: string | null = LABEL) {
  const w = await world();
  const ana = await w.person("Ana");
  await ana.declare();
  const a = w.machine(ana.plain, "a");
  const b = w.machine(ana.plain, "b");
  for (const [rel, body] of Object.entries(files)) a.write(rel, body);
  await a.sync();
  await b.sync();
  await a.sync();
  await ana.device("kept", reserved ?? undefined);
  return { ...w, ana, a, b };
}

const kinds = (rows: Array<{ rel: string; kind: string }>) => rows.map((r) => `${r.kind} ${r.rel}`).sort();

test("isRecordsReservation reads a purpose that starts with \"records\"", () => {
  for (const reserved_for of ["records", "  Records, until lifted", "RECORDS: x"]) expect(isRecordsReservation({ reserved_for })).toBe(true);
  for (const reserved_for of ["recording", "off", "keeps records", "ci: pool", "", null, undefined]) expect(isRecordsReservation({ reserved_for })).toBe(false);
  expect(isRecordsReservation(null)).toBe(false);
});

describe("while the hold is on", () => {
  test("1. a new file reaches the other machines", async () => {
    const { a, b, ana } = await level({ "old.txt": "old" });
    a.write("dir/new.txt", "new");
    await a.sync();
    await b.sync();
    expect(b.read("dir/new.txt")).toBe("new");
    expect((await ana.file("dir/new.txt")).is_new).toBe(true);
    expect(await ana.held()).toEqual([]);
  });

  test("2. a deletion and a rename remove nothing elsewhere, and are on the list", async () => {
    const { a, b, ana } = await level({ "gone.txt": "one", "from.txt": "two" });
    a.rm("gone.txt");
    a.rm("from.txt");
    a.write("to.txt", "two");
    await a.sync();
    await b.sync();
    expect([b.read("gone.txt"), b.read("from.txt"), b.read("to.txt")]).toEqual(["one", "two", "two"]);
    expect(kinds(await ana.list())).toEqual(["deleted from.txt", "deleted gone.txt"]);
    expect(await ana.file("gone.txt")).toMatchObject({ deleted: false, on_hold: true });
  });

  test("3. a change overwrites nothing elsewhere and is on the list with its bytes", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one" });
    const before = await ana.file("x.txt");
    a.write("x.txt", "two");
    await a.sync();
    await b.sync();
    expect(b.read("x.txt")).toBe("one");
    expect(await ana.list()).toMatchObject([{ folder: FOLDER, rel: "x.txt", kind: "changed", device_id: "a", device_label: null, sha256: sha("two"), size: 3, lapsed_at: null, several_devices: false }]);
    expect(await text((await ana.held())[0].storage_id)).toBe("two");
    expect(await ana.file("x.txt")).toEqual({ ...before, on_hold: true });
  });

  test("4. an old base plus a local change does not overwrite a newer server version", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one" }, null);
    a.write("x.txt", "two");
    await a.sync();
    await ana.reserve("kept", LABEL);
    b.write("x.txt", "other");
    await b.sync();
    const row = await ana.file("x.txt");
    expect([row.sha256, await text(row.storage_id)]).toEqual([sha("two"), "two"]);
    expect(b.read("x.txt")).toBe("other");
    expect(kinds(await ana.list())).toEqual(["changed x.txt"]);
  });

  test("5. a mixed batch succeeds: the new files arrive, the rest is listed", async () => {
    const { a, b, ana, put } = await level({ "same.txt": "same", "changed.txt": "one", "deleted.txt": "del", "tomb.txt": "tomb" }, null);
    a.rm("tomb.txt");
    await a.sync();
    await b.sync();
    await ana.reserve("kept", LABEL);
    const answer = await put(ana, "a", [["new.txt", "new"], ["changed.txt", "two"], ["deleted.txt", null], ["same.txt", "same"], ["tomb.txt", "back"], ["never.txt", null]]);
    expect(answer.seqs).toHaveLength(6);
    await b.sync();
    expect(["new.txt", "changed.txt", "deleted.txt", "same.txt", "tomb.txt"].map((f) => b.read(f))).toEqual(["new", "one", "del", "same", null]);
    expect(kinds(await ana.list())).toEqual(["changed changed.txt", "changed tomb.txt", "deleted deleted.txt"]);
    expect(await ana.file("never.txt")).toBeUndefined();
    expect((await ana.folders())[0]).toMatchObject({ files: 4, bytes: 4 + 3 + 3 + 3 });
  });

  test("6. the reserved machine keeps every file, and its state file stays byte for byte the same", async () => {
    const { a, ana, machine } = await level({ "x.txt": "one", "y.txt": "two" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    await ana.reserve("kept", LABEL);
    a.write("new.txt", "new");
    await a.sync();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    const state = kept.state();
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    expect(kept.calls).toEqual(["folders"]);
    expect(kept.state()).toBe(state);
    expect([kept.read("y.txt"), kept.read("new.txt")]).toEqual(["mine", null]);
    expect(await ana.held()).toEqual([]);
  });

  test.each(["changes", "knownContents", "commit"] as Call[])("6. a hold that begins in the middle of a pass, before %s, deletes and commits nothing", async (moment) => {
    const { a, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    if (moment === "changes") {
      a.rm("z.txt");
      await a.sync();
    }
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    const [state, files] = [kept.state(), await ana.files()];
    await expect(kept.sync(async (call) => { if (call === moment) await ana.reserve("kept", LABEL); })).rejects.toThrow(REFUSED);
    expect([kept.read("x.txt"), kept.read("y.txt"), kept.read("z.txt")]).toEqual([null, "mine", "three"]);
    expect(kept.state()).toBe(state);
    expect(await ana.files()).toEqual(files);
    expect(await ana.held()).toEqual([]);
  });

  test.each([["an unbound token", undefined], ["a token bound to a device that is gone", "gone"]])("7. on the reserved machine, %s gets new files and passes on nothing else", async (_name, bound) => {
    const { a, b, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three", "w.txt": "four" }, null);
    // It sends the reserved machine's id with each commit, as the client does.
    const kept = machine(await ana.token(bound), "kept");
    await kept.sync();
    await kept.sync();
    await ana.reserve("kept", LABEL);
    a.write("new.txt", "new");
    a.rm("z.txt");
    a.write("w.txt", "changed");
    await a.sync();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    await kept.sync();
    await b.sync();
    expect(["new.txt", "z.txt", "w.txt", "y.txt"].map(kept.read)).toEqual(["new", "three", "four", "mine"]);
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
    expect((await ana.list()).filter((r) => r.device_id === "kept").map((r) => [r.kind, r.rel, r.device_label]).sort()).toEqual([["changed", "y.txt", "Label kept"], ["deleted", "x.txt", "Label kept"]]);
  });

  test("8. old rows on more than two pages, none of them new, do not make a pass loop, and a new row after them arrives", async () => {
    const { t, ana, a, machine } = await level({ "keep.txt": "keep" });
    const seq = (await ana.file("keep.txt")).seq;
    await t.run(async (ctx) => {
      for (let i = 0; i < DATA_SYNC_PAGE * 2 + 50; i++) {
        await ctx.db.insert("data_files", { user_id: ana.user, folder: FOLDER, rel: `old/${i}`, sha256: sha(`${i}`), size: 1, mtime: 1, deleted: true, seq: seq + 1 + i });
      }
    });
    const c = machine(ana.plain, "c", undefined);
    const first = await c.sync();
    expect([c.calls, first.pulled]).toEqual([["folders", "changes"], 0]);
    a.write("new.txt", "new");
    await a.sync();
    expect((await c.sync()).pulled).toBe(1);
    expect(c.calls).toEqual(["folders", "changes"]);
    expect(c.read("new.txt")).toBe("new");
  });

  test.each(["commit", "declareFolders"] as const)("9. noted by %s alone, it stays on without the label and without the device", async (by) => {
    for (const lift of ["label", "device"] as const) {
      const { t, ana, a, b, put } = await level({ "x.txt": "one" });
      if (by === "commit") await put(ana, "a", [["x.txt", "one"]]);
      else await ana.declare();
      if (lift === "label") await ana.reserve("kept", undefined);
      else await t.run(async (ctx) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.delete(d._id); });
      a.rm("x.txt");
      await a.sync();
      await b.sync();
      expect(b.read("x.txt")).toBe("one");
      expect(kinds(await ana.list())).toEqual(["deleted x.txt"]);
      // A folder added later carries it too.
      await ana.declare(".local/share/tool/more");
      expect((await ana.folders()).map((f) => f.hold_since !== undefined)).toEqual([true, true]);
    }
  });

  test("10. the refused machine after its label is gone: what is missing or changed there is listed, and it changes nothing at home", async () => {
    const { a, b, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    a.rm("z.txt");
    await a.sync();
    await ana.reserve("kept", LABEL);
    await ana.declare();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    await ana.reserve("kept", undefined);
    await kept.sync();
    await b.sync();
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
    expect(["y.txt", "z.txt"].map(kept.read)).toEqual(["mine", "three"]);
    expect(kinds(await ana.list())).toEqual(["changed y.txt", "deleted x.txt"]);
  });

  test("20. a folder that was unmounted and is mounted again leaves nothing open", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "d/y.txt": "two" });
    a.rm("x.txt");
    a.rm("d/y.txt");
    await a.sync();
    expect((await ana.files()).map((f) => f.on_hold)).toEqual([true, true]);
    a.write("x.txt", "one");
    a.write("d/y.txt", "two");
    await a.sync();
    await b.sync();
    expect(["x.txt", "d/y.txt"].map(b.read)).toEqual(["one", "two"]);
    const list = await ana.list();
    expect(kinds(list)).toEqual(["deleted d/y.txt", "deleted x.txt"]);
    expect(list.every((r) => r.lapsed_at !== null)).toBe(true);
    expect((await ana.files()).map((f) => f.on_hold)).toEqual([undefined, undefined]);
  });

  test("21. two machines that change the same file both keep their version, and both entries say so", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one", "y.txt": "alone" });
    a.write("x.txt", "from a");
    a.write("y.txt", "only a");
    b.write("x.txt", "from b");
    await a.sync();
    await b.sync();
    expect((await ana.list()).map((r) => [r.rel, r.device_id, r.several_devices]).sort()).toEqual([["x.txt", "a", true], ["x.txt", "b", true], ["y.txt", "a", false]]);
    expect((await Promise.all((await ana.held()).map((h) => text(h.storage_id)))).sort()).toEqual(["from a", "from b", "only a"]);
  });

  test("22. a machine that is behind gets neither an old deletion nor an old change", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "y.txt": "two" }, null);
    a.rm("x.txt");
    a.write("y.txt", "changed");
    await a.sync();
    await ana.reserve("kept", LABEL);
    await b.sync();
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
  });

  test("23. a file deleted and created again with other content is held", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.rm("x.txt");
    await a.sync();
    a.write("x.txt", "other");
    await a.sync();
    await b.sync();
    expect(b.read("x.txt")).toBe("one");
    expect((await ana.list()).map((r) => [r.kind, r.lapsed_at !== null]).sort()).toEqual([["changed", false], ["deleted", true]]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
  });

  test("24. a new file meets another file at its path that was never sent: the newer one stays, the other is kept", async () => {
    // (a) The arriving one is newer.
    const one = await level({ "old.txt": "old" });
    one.b.write("n.txt", "local", 60_000);
    one.a.write("n.txt", "arriving", 10_000);
    await one.a.sync();
    await one.b.sync();
    expect([one.b.read("n.txt"), one.b.conflicts()]).toEqual(["arriving", ["local"]]);
    expect(await one.ana.held()).toEqual([]);
    // (b) The local one is newer.
    const two = await level({ "old.txt": "old" });
    two.a.write("n.txt", "arriving", 60_000);
    two.b.write("n.txt", "local", 10_000);
    await two.a.sync();
    await two.b.sync();
    expect([two.b.read("n.txt"), two.b.conflicts()]).toEqual(["local", ["arriving"]]);
    expect((await two.ana.list()).map((r) => [r.kind, r.device_id, r.sha256])).toEqual([["changed", "b", sha("local")]]);
  });
});

describe("the held list", () => {
  test("16. a file that changes every minute leaves its first version plus one an hour, and every deletion", async () => {
    const { ana, put, text } = await level({ "x.txt": "one" });
    const start = Date.now();
    let now = start;
    clock = spyOn(Date, "now").mockImplementation(() => now);
    for (let m = 0; m < 180; m++) {
      now = start + m * 60_000;
      await put(ana, "a", [["x.txt", `a${m}`]]);
      if (m % 30 === 0) await put(ana, "b", [["x.txt", `b${m}`]]);
    }
    const versions = async (device: string) => Promise.all((await ana.held()).filter((h) => h.device_id === device && h.kind === "changed").map((h) => text(h.storage_id)));
    // Entries begin at minute 0, 1, 61 and 121: the hour runs from the entry's start, not from its latest version.
    expect(await versions("a")).toEqual(["a0", "a60", "a120", "a179"]);
    expect(await versions("b")).toEqual(["b0", "b60", "b120", "b150"]);
    // A change after a deletion is an entry of its own, and no deletion is ever replaced.
    for (const [i, body] of [null, "c1", null, "c2", "c3"].entries()) {
      now = start + 180 * 60_000 + i * 1000;
      await put(ana, "a", [["x.txt", body]]);
    }
    expect((await versions("a")).slice(4)).toEqual(["c1", "c3"]);
    expect((await ana.held()).filter((h) => h.kind === "deleted")).toHaveLength(2);
    expect(now - start).toBeGreaterThan(3 * HOUR);
  });

  test("17. a replaced version's bytes go, unless a file or another held version names them", async () => {
    const { ana, put, text, t } = await level({ "x.txt": "server", "y.txt": "server y" });
    const idOf = async (body: string) => (await ana.held()).find((h) => h.sha256 === sha(body))!.storage_id;
    await put(ana, "a", [["x.txt", "first"]]);
    await put(ana, "a", [["x.txt", "dropped"]]);
    const dropped = await idOf("dropped");
    // Another file, another machine: both name the same stored bytes, by content.
    await put(ana, "a", [["x.txt", "shared"]]);
    const shared = await idOf("shared");
    const again = (rel: string, device_id: string) => t.mutation(api.dataSync.commit, { api_token: ana.plain, device_id, changes: [{ folder: FOLDER, rel, sha256: sha("shared"), size: 6, mtime: 1, deleted: false }] });
    await again("y.txt", "a");
    await again("x.txt", "b");
    await put(ana, "a", [["x.txt", "last"]]);
    expect([await text(dropped), await text(shared)]).toEqual([null, "shared"]);
    // A live file names them.
    await put(ana, "a", [["live.txt", "live"]]);
    const live = (await ana.file("live.txt")).storage_id;
    await t.mutation(api.dataSync.commit, { api_token: ana.plain, device_id: "a", changes: [{ folder: FOLDER, rel: "x.txt", sha256: sha("live"), size: 4, mtime: 1, deleted: false }] });
    await put(ana, "a", [["x.txt", "after"]]);
    expect(await text(live)).toBe("live");
    // Always readable: the first version and the server's own.
    expect(await text(await idOf("first"))).toBe("first");
    expect(await text((await ana.file("x.txt")).storage_id)).toBe("server");
  });

  test("19. the totals match the list after new entries, a replacement and a deletion", async () => {
    const { t, ana, put } = await level({ "x.txt": "one", "y.txt": "two" });
    const matches = async (entries: number) => {
      const held = await ana.held();
      expect(held).toHaveLength(entries);
      expect(await t.query(api.dataSync.heldTotals, { api_token: ana.plain })).toEqual({ entries, bytes: held.reduce((n, h) => n + h.size, 0) });
    };
    await matches(0);
    await put(ana, "a", [["x.txt", "first"], ["y.txt", "yy"]]);
    await matches(2);
    await put(ana, "a", [["x.txt", "second version"]]);
    await matches(3);
    await put(ana, "a", [["x.txt", "third"]]);
    await matches(3);
    await put(ana, "a", [["x.txt", null]]);
    await matches(4);
    // Lapsed entries count on, and so does a server version kept after the off.
    await put(ana, "a", [["x.txt", "one"]]);
    await matches(4);
    await ana.hold(false);
    await put(ana, "a", [["y.txt", "replaces two"]]);
    await matches(5);
  });

  test("26. a commit reads a few entries of a path, however many lapsed deletions and changed versions it has", async () => {
    const { t, ana, put } = await level({ "x.txt": "server" });
    await ana.declare();
    const long = 300;
    /** Runs one commit of x.txt and counts the held rows it reads. Without a filter, what a query hands back is all it read. */
    const reads = async (device_id: string, body: string | null) => {
      const storage_id = body === null ? undefined : await t.run((ctx) => ctx.storage.store(new Blob([body])));
      const change = { folder: FOLDER, rel: "x.txt", sha256: sha(body ?? "server"), size: body?.length ?? 0, mtime: 1, deleted: body === null, storage_id };
      return await t.run(async (ctx) => {
        let n = 0;
        const counted = (q: any): any => new Proxy(q, {
          get: (target, key) => {
            if (key === "filter") throw new Error("a filter reads rows it does not hand back");
            if (key === "withIndex" || key === "order") return (...a: any[]) => counted(target[key](...a));
            return async (...a: any[]) => {
              const got = await target[key](...a);
              n += Array.isArray(got) ? got.length : got ? 1 : 0;
              return got;
            };
          },
        });
        const db = new Proxy(ctx.db, {
          get: (target: any, key) => {
            if (key === "query") return (table: string) => (table === "data_sync_held" ? counted(target.query(table)) : target.query(table));
            return typeof target[key] === "function" ? target[key].bind(target) : target[key];
          },
        });
        await (commit as any)._handler({ ...ctx, db, auth: { getUserIdentity: async () => null } }, { api_token: ana.plain, device_id, changes: [change] });
        return n;
      });
    };
    const rounds: Array<[string, string | null]> = [["a", "a new"], ["a", "a newer"], ["a", null], ["a", "a back"], ["b", null], ["b", "b back"], ["c", "server"]];
    const short: number[] = [];
    for (const [device, body] of rounds) short.push(await reads(device, body));

    // The same path after weeks: every kind of entry in the hundreds, the deletions all of one content.
    await t.run(async (ctx) => {
      const storage_id = await ctx.storage.store(new Blob(["old"]));
      for (let i = 0; i < long; i++) {
        const row = { user_id: ana.user, folder: FOLDER, rel: "x.txt", size: 3, mtime: 1, at: i, window_at: i };
        for (const device_id of ["a", "b"]) {
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "deleted", sha256: sha("server"), lapsed_at: i });
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "changed", sha256: sha("old"), storage_id });
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "replaced", sha256: sha("old"), storage_id });
        }
      }
    });
    for (const [i, [device, body]] of rounds.entries()) {
      const n = await reads(device, body);
      expect(n).toBeLessThanOrEqual(6);
      expect(n).toBeLessThanOrEqual(short[i] + 3);
    }
    // And they are still the right rows: the last commit brought the path back, so no deletion is open.
    expect((await ana.held()).filter((h) => h.kind === "deleted" && h.lapsed_at === undefined)).toEqual([]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
    await put(ana, "a", [["x.txt", null]]);
    expect((await ana.held()).filter((h) => h.kind === "deleted" && h.lapsed_at === undefined)).toHaveLength(1);
  });

  test("it is read page by page, newest first, not by another person and not by the reserved machine", async () => {
    const { t, ana, person, put } = await level({ "1": "a", "2": "b", "3": "c" });
    for (const rel of ["1", "2", "3"]) await put(ana, "a", [[rel, null]]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await t.query(api.dataSync.heldChanges, { api_token: ana.plain, cursor, limit: 2 });
      seen.push(...page.rows.map((r: any) => r.rel));
      cursor = page.cursor;
    } while (cursor);
    expect([...seen].sort()).toEqual(["1", "2", "3"]);
    const at = new Map((await ana.held()).map((h) => [h.rel, h.at]));
    expect(seen.map((r) => at.get(r)!)).toEqual([...at.values()].sort((x, y) => y - x));
    expect((await t.query(api.dataSync.heldChanges, { api_token: (await person("Ben")).plain })).rows).toEqual([]);
    await expect(t.query(api.dataSync.heldChanges, { api_token: await ana.token("kept") })).rejects.toThrow(REFUSED);
  });
});

describe("after the hold is switched off", () => {
  test("11. a machine with an old position gets the new files from the hold and everything after the off, nothing else", async () => {
    const start = { "c0": "one", "d0": "one", "c1": "one", "d1": "one", "c2": "one", "d2": "one", "still": "one" };
    const { a, b, ana, machine } = await level(start, null);
    // b was away since before the hold; kept is refused during it.
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    a.write("n0", "before");
    a.write("c0", "before");
    a.rm("d0");
    await a.sync();
    await ana.reserve("kept", LABEL);
    for (let i = 0; i < 8; i++) a.write(`held/n${i}`, `hold ${i}`);
    a.write("c1", "hold");
    a.rm("d1");
    await a.sync();
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    for (let i = 0; i < 8; i++) a.write(`after/n${i}`, `after ${i}`);
    a.write("c2", "after");
    a.rm("d2");
    await a.sync();
    for (const m of [b, kept]) {
      const report = await m.sync();
      expect(report).toMatchObject({ pulled: 17, deletedHere: 1, pushed: 0, conflicts: [] });
      expect(["n0", "c0", "d0", "c1", "d1", "c2", "d2", "still"].map(m.read)).toEqual([null, "one", "one", "one", "one", "after", null, "one"]);
      for (let i = 0; i < 8; i++) expect([m.read(`held/n${i}`), m.read(`after/n${i}`)]).toEqual([`hold ${i}`, `after ${i}`]);
      expect(m.calls.filter((c) => c === "changes")).toHaveLength(6);
      expect((await m.sync()).pulled).toBe(0);
    }
  });

  test("11. more than two full pages, live rows and deletions mixed: every row that is due once, in order, and no empty page that says there is more", async () => {
    const { t, ana } = await level({ "x.txt": "one" });
    await ana.hold(false);
    const offSeq = (await ana.folders())[0].hold_off_seq;
    const due: number[] = [];
    await t.run(async (ctx) => {
      const row = (seq: number, more: object) => ctx.db.insert("data_files", { user_id: ana.user, folder: FOLDER, rel: `r/${seq}`, sha256: sha(`${seq}`), size: 1, mtime: 1, deleted: false, seq, ...more });
      for (let i = 1; i <= DATA_SYNC_PAGE * 3; i++) {
        const isNew = i % 2 === 0;
        await row(offSeq - i, isNew ? { is_new: true } : { deleted: i % 3 === 0 });
        await row(offSeq + i, { deleted: i % 3 === 0 });
        if (isNew) due.push(offSeq - i);
        due.push(offSeq + i);
      }
    });
    const got: number[] = [];
    for (let since = 0, more = true, pages = 0; more; pages++) {
      expect(pages).toBeLessThan(10);
      const page = await t.query(api.dataSync.changes, { api_token: ana.plain, since });
      expect(page.rows.length).toBeGreaterThan(0);
      got.push(...page.rows.map((r) => r.seq));
      since = page.rows.at(-1)!.seq;
      more = page.more;
    }
    expect(got).toEqual(due.sort((x, y) => x - y));
  });

  test("12. a new deletion and a new change travel as usual, and held bytes outlive the row they were held against", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" });
    a.write("x.txt", "held");
    await a.sync();
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    a.write("x.txt", "after");
    a.rm("y.txt");
    await a.sync();
    await b.sync();
    expect(["x.txt", "y.txt", "z.txt"].map(b.read)).toEqual(["after", null, "three"]);
    const held = (await ana.held()).find((h) => h.sha256 === sha("held"));
    expect(await text(held.storage_id)).toBe("held");
    // Replaced once more, by a version after the off: that one is not kept, the held one still is.
    b.write("x.txt", "again");
    await b.sync();
    expect(await text(held.storage_id)).toBe("held");
    expect((await ana.held()).filter((h) => h.sha256 === sha("after"))).toEqual([]);
  });

  test("13. off wins over the label: nothing turns the hold on again, and only the reserved machine's own token stays refused", async () => {
    const { t, a, b, ana, person, put, machine } = await level({ "x.txt": "one", "y.txt": "two" });
    const ben = await person("Ben");
    await ben.declare();
    const bens = await ben.folders();
    const bound = await ana.token("kept");
    await ana.declare();
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(t.mutation(api.dataSync.setHold, { api_token: ana.plain, on: false })).rejects.toThrow("needs a reason");
      await expect(t.mutation(api.dataSync.setHold, { api_token: ana.plain, on: false, reason: "  " })).rejects.toThrow("needs a reason");
      await expect(t.mutation(api.dataSync.setHold, { on: false, reason: "x" })).rejects.toThrow("Authentication");
      expect(await t.mutation(api.dataSync.setHold, { api_token: bound, on: false, reason: `  because\n of ${"x".repeat(300)}` })).toEqual({ on: false, changed: true });
      const [row] = await ana.folders();
      expect(row).toMatchObject({ hold_off_by: ana.user, hold_device: "kept", hold_off_seq: Math.max(...(await ana.files()).map((f) => f.seq)) });
      expect(row.hold_reason).toStartWith("because of xxx");
      expect(row.hold_reason).toHaveLength(200);
      expect([row.hold_since, row.hold_on_by]).toEqual([undefined, undefined]);
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("data_sync_hold"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe(`data_sync_hold off by=${ana.user} device=kept at=${new Date(row.hold_off_at).toISOString()} reason=${JSON.stringify(row.hold_reason)}`);
      // Asked again it changes nothing, the seq least of all: what was written since is still on its way.
      await put(ana, "a", [["later.txt", "later"]]);
      expect(await ana.hold(false)).toEqual({ on: false, changed: false });
      expect((await ana.folders())[0].hold_off_seq).toBe(row.hold_off_seq);

      // The label still stands.
      await ana.declare();
      a.rm("x.txt");
      await a.sync();
      await b.sync();
      expect(b.read("x.txt")).toBeNull();
      await ana.declare(".local/share/tool/more");
      for (const f of await ana.folders()) expect(f).toMatchObject({ hold_off_at: row.hold_off_at, hold_off_seq: row.hold_off_seq });
      expect((await ana.folders()).some((f) => f.hold_since !== undefined)).toBe(false);
      const five = [
        () => t.query(api.dataSync.folders, { api_token: bound }),
        () => t.query(api.dataSync.changes, { api_token: bound, since: 0 }),
        () => t.query(api.dataSync.knownContents, { api_token: bound, shas: [] }),
        () => t.mutation(api.dataSync.uploadUrl, { api_token: bound }),
        () => t.mutation(api.dataSync.commit, { api_token: bound, changes: [] }),
      ];
      for (const call of five) await expect(call()).rejects.toThrow(REFUSED);
      await ana.reserve("kept", undefined);
      for (const call of five) await call();
      await machine(bound, "kept").sync();

      // On again, from a browser: no reason needed, no machine known.
      expect(await ana.signedIn.mutation(api.dataSync.setHold, { on: true })).toEqual({ on: true, changed: true });
      for (const f of await ana.folders()) {
        expect(f).toMatchObject({ hold_on_by: ana.user, hold_device: "unknown" });
        expect([typeof f.hold_since, f.hold_off_at, f.hold_off_by, f.hold_off_seq, f.hold_reason]).toEqual(["number", undefined, undefined, undefined, undefined]);
      }
      a.rm("y.txt");
      await a.sync();
      await b.sync();
      expect(b.read("y.txt")).toBe("two");
      expect(await ben.folders()).toEqual(bens);
    } finally {
      log.mockRestore();
    }
    await expect(t.mutation(api.dataSync.setHold, { api_token: (await person("Cleo")).plain, on: true, reason: "x" })).rejects.toThrow("no shared folder");
  });

  test("18. a new file from the hold that is changed while it is off is not passed on as new by a second hold, and an unchanged one is", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.write("n.txt", "new");
    a.write("m.txt", "stays new");
    await a.sync();
    await ana.hold(false);
    a.write("n.txt", "changed");
    a.write("off.txt", "written while off");
    await a.sync();
    await ana.hold(true);
    await b.sync();
    expect(["n.txt", "m.txt", "off.txt"].map(b.read)).toEqual([null, "stays new", "written while off"]);
    await ana.hold(false);
    await b.sync();
    expect(b.read("n.txt")).toBeNull();
  });

  test.each(["edit", "deletion"] as const)("25. a machine that was never sent a version replaces it with its %s: the version is kept on the list", async (how) => {
    const { a, b, ana, text } = await level({ "x.txt": "v1" }, null);
    b.write("x.txt", "v2");
    await b.sync();
    await b.sync();
    await ana.reserve("kept", LABEL);
    await ana.declare();
    // a's one round during the hold: it is not sent v2, and it has nothing of its own to report.
    expect(await a.sync()).toMatchObject({ pulled: 0, pushed: 0 });
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    await a.sync();
    expect(a.read("x.txt")).toBe("v1");
    if (how === "edit") a.write("x.txt", "from v1");
    else a.rm("x.txt");
    await a.sync();
    // b's file equals its base, so the client replaces it without a conflict copy.
    await b.sync();
    expect([b.read("x.txt"), b.conflicts()]).toEqual([how === "edit" ? "from v1" : null, []]);
    expect(await ana.list()).toMatchObject([{ rel: "x.txt", kind: "replaced", device_id: "b", sha256: sha("v2"), size: 2, lapsed_at: null }]);
    const lost = (await ana.held()).find((h) => h.sha256 === sha("v2"));
    expect(await text(lost.storage_id)).toBe("v2");
    // Once per path: the next write replaces a version every machine was sent.
    b.write("x.txt", "more");
    await b.sync();
    expect(await ana.held()).toHaveLength(1);
    expect(await text(lost.storage_id)).toBe("v2");
  });

  test("a held deletion still lapses when its file comes back after the off, also with a write in between", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.rm("x.txt");
    await a.sync();
    await ana.hold(false);
    b.rm("x.txt");
    await b.sync();
    expect(await ana.file("x.txt")).toMatchObject({ deleted: true, on_hold: true });
    b.write("x.txt", "back");
    await b.sync();
    expect((await ana.file("x.txt")).on_hold).toBeUndefined();
    expect((await ana.list()).filter((r) => r.kind === "deleted").map((r) => r.lapsed_at !== null)).toEqual([true]);
  });
});

describe("everyone else", () => {
  test("14. a person without such a machine syncs exactly as before, also beside one who has it", async () => {
    const w = await level({ "x.txt": "ana" });
    await w.ana.declare();
    const ben = await w.person("Ben");
    await ben.device("kept", "ci: pool");
    await ben.declare();
    const a = w.machine(ben.plain, "a");
    const b = w.machine(ben.plain, "b");
    a.write("x.txt", "one");
    a.write("y.txt", "two");
    expect(await a.sync()).toMatchObject({ pushed: 2 });
    expect(await b.sync()).toMatchObject({ pulled: 2 });
    b.write("x.txt", "changed");
    b.rm("y.txt");
    expect(await b.sync()).toMatchObject({ pushed: 2 });
    expect(await a.sync()).toMatchObject({ pulled: 1, deletedHere: 1 });
    expect(["x.txt", "y.txt"].map(a.read)).toEqual(["changed", null]);
    const { seqs } = await w.put(ben, undefined, [["z.txt", "three"], ["never.txt", null]]);
    const files = await ben.files();
    expect(seqs).toEqual(files.slice(-2).map((f) => f.seq));
    // The rows hold the fields they always held and nothing else.
    expect(files.map(({ _id, _creationTime, user_id, storage_id, mtime, seq, ...r }) => ({ ...r, stored: !!storage_id }))).toEqual([
      { folder: FOLDER, rel: "x.txt", sha256: sha("changed"), size: 7, deleted: false, device_id: "b", stored: true },
      { folder: FOLDER, rel: "y.txt", sha256: sha("two"), size: 0, deleted: true, device_id: "b", stored: false },
      { folder: FOLDER, rel: "z.txt", sha256: sha("three"), size: 5, deleted: false, stored: true },
      { folder: FOLDER, rel: "never.txt", sha256: sha(""), size: 0, deleted: true, stored: false },
    ]);
    const all = await w.t.query(api.dataSync.changes, { api_token: ben.plain, since: 0 });
    expect(all.rows.map((r) => r.seq)).toEqual(files.map((f) => f.seq).sort((x, y) => x - y));
    expect(Object.keys((await ben.folders())[0]).sort()).toEqual(["_creationTime", "_id", "bytes", "created_at", "files", "path", "updated_at", "user_id"]);
    expect(await w.ana.held()).toEqual([]);
  });
});

test("15. the refusal reaches the terminal with its sentence", async () => {
  const { t, ana } = await level({ "x.txt": "one" });
  const bound = await ana.token("kept");
  const thrown: any = await t.query(api.dataSync.folders, { api_token: bound }).catch((e) => e);
  expect(thrown.data).toBe(REFUSED);
  // What the server sends for it, through the client `cast datasync` uses. The command prints the error's message.
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(JSON.stringify({
    status: "error", errorMessage: `[Request ID: 1] Server Error\nUncaught ConvexError: ${thrown.message}\n    at handler (../convex/dataSync.ts:1:1)`, errorData: thrown.data, logLines: [],
  }), { status: 560 })) as any);
  try {
    const shown: any = await convexDataSyncApi({ convexUrl: "https://example.convex.cloud", apiToken: bound, deviceId: "kept" }).folders().catch((e) => e);
    expect(shown.message.split("\n")[1]).toBe(`Uncaught ConvexError: ${REFUSED}`);
    expect(shown.data).toBe(REFUSED);
  } finally {
    fetched.mockRestore();
  }
});
