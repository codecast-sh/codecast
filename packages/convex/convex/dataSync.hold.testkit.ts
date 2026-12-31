// What the hold's tests share (dataSync.hold.test.ts, dataSync.holdOff.test.ts,
// dataSync.holdOlder.test.ts):
// a server with people, tokens and machines, each machine driven by the client
// every machine runs, the real syncOnce over a small adapter in place of
// convexApi.ts, with a temp home of its own.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { convexTest } from "convex-test";
import { DEVICE_BOUND_TOKEN_PREFIX, presentToken } from "@platform/auth/tokenFormat";
import { syncOnce, type DataSyncApi } from "../../cli/src/dataSync/engine";
import type { HeldApi } from "../../cli/src/dataSync/held";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

export const FOLDER = ".local/share/tool/data";
export const LABEL = "records, until lifted";
export const REFUSED = "Shared folders are paused while this machine is kept for its records";
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const homes: string[] = [];
/** For each test file's own afterEach: a hook registered here would run for the first file that loads this one only. */
export function removeHomes(): void {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
}

export type Call = "folders" | "changes" | "knownContents" | "upload" | "commit" | "catchUp";

export async function world() {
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
    const all = (table: "data_files" | "data_sync_held" | "data_folders" | "data_sync_switches"): Promise<any[]> =>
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
      switches: () => all("data_sync_switches"),
      /** What the person was told, oldest first. */
      told: (): Promise<any[]> => t.run(async (ctx) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.recipient_user_id === user && n.type === "shared_folders")),
      list: async () => (await t.query(api.dataSync.heldChanges, { api_token: plain })).rows,
      hold: (on: boolean, reason = "asked for") => t.mutation(api.dataSync.setHold, { api_token: plain, on, reason }),
      signedIn: t.withIdentity({ subject: `${user}|session` }),
    };
  };
  const text = (id: any): Promise<string | null> => t.run(async (ctx) => (await ctx.storage.get(id))?.text() ?? null);
  /** A commit without a client: what the server does with one change. After an off it comes from a machine that is level and knows the shared version. */
  const put = async (who: Awaited<ReturnType<typeof person>>, device_id: string | undefined, changes: Array<[string, string | null]>, api_token = who.plain) => {
    const sent = [];
    const off = (await who.folders())[0]?.hold_off_at;
    const at = off === undefined ? {} : { level: off, seen: Number.MAX_SAFE_INTEGER };
    for (const [rel, body] of changes) {
      const base = off === undefined ? {} : { base: (await who.file(rel))?.sha256 };
      if (body === null) { sent.push({ ...base, folder: FOLDER, rel, sha256: (await who.file(rel))?.sha256 ?? sha(""), size: 0, mtime: Date.now(), deleted: true }); continue; }
      const storage_id = await t.run((ctx) => ctx.storage.store(new Blob([body])));
      sent.push({ ...base, folder: FOLDER, rel, sha256: sha(body), size: Buffer.byteLength(body), mtime: Date.now(), deleted: false, storage_id });
    }
    return await t.mutation(api.dataSync.commit, { api_token, device_id, changes: sent, ...at });
  };
  /** The same by the backend from before the hold: it writes the fields it knows onto the row, always at a new seq, and leaves the rest. */
  const olderPut = (who: Awaited<ReturnType<typeof person>>, device_id: string, changes: Array<[string, string | null]>) => t.run(async (ctx) => {
    for (const [rel, body] of changes) {
      const last = await ctx.db.query("data_files").withIndex("by_user_seq", (q) => q.eq("user_id", who.user)).order("desc").first();
      const prev = await ctx.db.query("data_files").withIndex("by_user_folder_rel", (q) => q.eq("user_id", who.user).eq("folder", FOLDER).eq("rel", rel)).first();
      const storage_id = body === null ? undefined : await ctx.storage.store(new Blob([body]));
      const row = {
        sha256: body === null ? prev!.sha256 : sha(body), size: body === null ? 0 : Buffer.byteLength(body), mtime: Date.now(), deleted: body === null,
        storage_id, device_id, seq: Math.max((last?.seq ?? 0) + 1, Date.now()),
      };
      if (prev) await ctx.db.patch(prev._id, row);
      else await ctx.db.insert("data_files", { user_id: who.user, folder: FOLDER, rel, ...row });
      if (prev?.storage_id && prev.storage_id !== storage_id) await ctx.storage.delete(prev.storage_id);
    }
  });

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
      device: device_id,
      async declareFolders() {},
      async folders() { await at("folders"); return await t.query(api.dataSync.folders, { api_token }); },
      async changes(since, level) { await at("changes"); return await t.query(api.dataSync.changes, { api_token, since, limit, ...(level === undefined ? {} : { level }) }); },
      async catchUp(cursor) { await at("catchUp"); return await t.query(api.dataSync.catchUp, { api_token, device_id, cursor, limit }); },
      async knownContents(shas) { if (!shas.length) return []; await at("knownContents"); return await t.query(api.dataSync.knownContents, { api_token, shas }); },
      async upload(bytes) {
        await at("upload");
        await t.mutation(api.dataSync.uploadUrl, { api_token });
        return await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(bytes)])));
      },
      async caughtUp(news) { await t.mutation(api.dataSyncPicks.caughtUp, { api_token, device_id, ...news }); },
      async commit(changes, level) { await at("commit"); return await t.mutation(api.dataSync.commit, { api_token, device_id, changes: changes as any, ...level }); },
      async download(url) {
        return Buffer.from(await t.run(async (ctx) => {
          for (const r of [...await ctx.db.query("data_files").collect(), ...await ctx.db.query("data_sync_held").collect()]) {
            if (r.storage_id && (await ctx.storage.getUrl(r.storage_id)) === url) return await (await ctx.storage.get(r.storage_id))!.arrayBuffer();
          }
          throw new Error("no such content");
        }));
      },
    };
    const held: HeldApi = {
      decideHeld: (ids, take, reason) => t.mutation(api.dataSyncPicks.decideHeld, { api_token, ids: ids as any, take, reason }),
      setHold: (on, reason) => t.mutation(api.dataSync.setHold, { api_token, on, reason }),
      holdState: () => t.query(api.dataSync.holdState, { api_token }),
      heldTotals: () => t.query(api.dataSync.heldTotals, { api_token }),
      heldPage: (cursor) => t.query(api.dataSync.heldChanges, { api_token, cursor, limit }),
      heldFile: (id) => t.query(api.dataSync.heldFile, { api_token, id: id as any }),
      download: client.download,
    };
    return {
      home, stateDir, calls, held,
      /** A pass by a cast from before the comparison: it names no switch, tells nothing about its base, and keeps what it does not know of the state file. */
      olderSync: async () => {
        calls.length = 0;
        before = async () => {};
        const { catchUp: _c, caughtUp: _u, device: _d, ...rest } = client;
        const older: DataSyncApi = {
          ...rest,
          folders: async () => (await client.folders()).map(({ level_at: _l, ...f }) => f),
          changes: (since) => client.changes(since),
          commit: (changes) => client.commit(changes.map(({ base: _b, ...c }) => c)),
        };
        return await syncOnce({ home, stateDir, api: older });
      },
      loseState: () => fs.rmSync(path.join(stateDir, "state.json")),
      paths: (): string[] => (fs.readdirSync(path.join(home, FOLDER), { recursive: true }) as string[]).filter((f) => fs.statSync(abs(f)).isFile()).sort(),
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
  return { t, person, put, olderPut, text, machine };
}

/** Ana with machines a and b level on the given files, and a third machine reserved for records unless told otherwise. */
export async function level(files: Record<string, string>, reserved: string | null = LABEL) {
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

export const kinds = (rows: Array<{ rel: string; kind: string }>) => rows.map((r) => `${r.kind} ${r.rel}`).sort();
