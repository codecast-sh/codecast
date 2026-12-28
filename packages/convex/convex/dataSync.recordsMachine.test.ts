// What a machine kept for its records is owed, whatever carries it out: another
// machine's deletion of a shared file goes no further than the server's list,
// and the machine's own token moves no files. This file leans on nothing of the
// hold's own code or fixtures, so taking the hold out turns it red.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { convexTest } from "convex-test";
import { DEVICE_BOUND_TOKEN_PREFIX, presentToken } from "@platform/auth/tokenFormat";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

const FOLDER = ".local/share/tool/data";
const file = (rel: string, body: string) => ({ folder: FOLDER, rel, sha256: createHash("sha256").update(body).digest("hex"), size: body.length, mtime: 1, deleted: false });

/** A person with one shared file on the server, a machine kept for its records, and a token for each kind of caller. */
async function shared() {
  const t = convexTest(schema, allModules);
  const bound = `${DEVICE_BOUND_TOKEN_PREFIX}${"1".repeat(64)}`;
  await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken("plain"), name: "cli", created_at: 1, last_used_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(bound), name: "cli", created_at: 1, last_used_at: 1, device_id: "kept" } as any);
    for (const device_id of ["laptop", "other", "kept"]) {
      await ctx.db.insert("devices", { user_id, device_id, label: device_id, platform: "linux", last_seen: 1, status: "offline" } as any);
    }
  });
  await t.mutation(api.dataSync.declareFolders, { api_token: "plain", folders: [{ path: FOLDER }] });
  const storage_id = await t.run((ctx) => ctx.storage.store(new Blob(["one"])));
  await t.mutation(api.dataSync.commit, { api_token: "plain", device_id: "laptop", changes: [{ ...file("a.txt", "one"), storage_id }] });
  const reserve = () => t.run(async (ctx) => {
    const kept = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "kept")!;
    await ctx.db.patch(kept._id, { reserved_for: "records, until lifted" });
  });
  return { t, reserve, own: presentToken(bound, "kept") };
}

test("with a machine kept for its records, a deletion reaches no other machine and is on the list", async () => {
  const { t, reserve } = await shared();
  await reserve();
  await t.mutation(api.dataSync.commit, { api_token: "plain", device_id: "laptop", changes: [{ ...file("a.txt", "one"), deleted: true }] });
  // Another machine, from the start: nothing tells it to delete the file.
  const { rows } = await t.query(api.dataSync.changes, { api_token: "plain", since: 0 });
  expect(rows.filter((r) => r.deleted)).toEqual([]);
  // And the server still has the file and its bytes.
  const row = await t.run(async (ctx) => (await ctx.db.query("data_files").collect())[0]!);
  expect(row).toMatchObject({ rel: "a.txt", deleted: false });
  expect(await t.run(async (ctx) => (await ctx.storage.get(row.storage_id!))?.text())).toBe("one");
  expect((await t.query(api.dataSync.heldChanges, { api_token: "plain" })).rows).toMatchObject([{ folder: FOLDER, rel: "a.txt", kind: "deleted", device_id: "laptop" }]);
});

test("a token bound to a machine kept for its records is refused, and works before that", async () => {
  const { t, reserve, own } = await shared();
  expect((await t.query(api.dataSync.changes, { api_token: own, since: 0 })).rows).toHaveLength(1);
  await reserve();
  await expect(t.query(api.dataSync.changes, { api_token: own, since: 0 })).rejects.toThrow();
  await expect(t.mutation(api.dataSync.commit, { api_token: own, device_id: "kept", changes: [{ ...file("a.txt", "one"), deleted: true }] })).rejects.toThrow();
  expect(await t.run((ctx) => ctx.db.query("data_files").collect())).toMatchObject([{ rel: "a.txt", deleted: false }]);
});
