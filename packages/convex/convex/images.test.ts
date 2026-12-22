import { expect, test, setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { purgeAccountPass } from "./accountDelete";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

async function setup() {
  const t = convexTest(schema, allModules);
  const account = (name: string) => t.run(async ctx => {
    const user_id = await ctx.db.insert("users", { name });
    const secret = "secret_" + name;
    const device_id = "device_" + name;
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(secret), name, created_at: 1, last_used_at: 1, device_id });
    await ctx.db.insert("devices", { user_id, device_id, label: name, platform: "darwin", last_seen: 1 });
    return { user_id, token: presentToken(secret, device_id) };
  });
  const owner = await account("Ada");
  const other = await account("Mo");
  const upload = (token = owner.token, type = "image/png", body = "new") => t.fetch("/cli/images/upload", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": type }, body,
  });
  const post = (route: string, url: string, api_token = owner.token) => t.fetch("/cli/images/" + route, {
    method: "POST", body: JSON.stringify({ api_token, url }),
  }).then(r => r.json());
  const page = (html: string) => t.run(async ctx => {
    const storage_id = await ctx.storage.store(new Blob([html], { type: "text/html" }));
    await ctx.db.insert("artifacts", {
      slug: "expired", user_id: other.user_id, title: "Page", storage_id, size: html.length,
      version: 1, created_at: 1, updated_at: 1, expires_at: 2,
    });
    return storage_id;
  });
  const file = (text: string, type = "image/png") => t.run(async ctx => {
    const id = await ctx.storage.store(new Blob([text], { type }));
    // convex-test omits contentType when storing a Blob.
    await (ctx.db as any).patch(id, { contentType: type });
    return { id, url: await ctx.storage.getUrl(id) };
  });
  const exists = (id: Id<"_storage">) => t.run(async ctx => !!await ctx.db.system.get(id));
  return { t, owner, other, upload, post, page, file, exists };
}

test("only the uploader can remove, even when another account publishes the URL", async () => {
  const { t, upload, post, page, other, exists, file } = await setup();
  expect((await upload("invalid")).status).toBe(401);
  expect((await upload(undefined, "text/html")).status).toBe(415);
  expect((await upload(undefined, "image/png", "x".repeat(5_000_001))).status).toBe(413);
  const { url, storageId } = await (await upload()).json();
  expect(storageId).toBeTruthy();
  const legacy = await file("old");
  expect((await t.fetch("/cli/images/removeLegacy", { method: "POST", body: "{}" })).status).toBe(404);
  await page(`<img src="${url}"><img src="${legacy.url}">`);
  expect(await post("owned", url)).toBe(true);
  expect(await post("owned", url, other.token)).toBe(false);
  expect((await post("remove", url, "invalid")).error).toBeTruthy();
  expect((await post("remove", url, other.token)).error).toContain("recorded uploader");
  expect((await post("remove", legacy.url!)).error).toContain("recorded uploader");
  expect((await post("remove", url + "extra")).error).toBeTruthy();
  expect(await exists(storageId)).toBe(true);
  expect(await post("remove", url)).toEqual({ storageId });
  expect(await exists(storageId)).toBe(false);
  expect(await exists(legacy.id)).toBe(true);
  expect(await post("owned", url)).toBe(false);
  expect(await t.run(ctx => ctx.db.query("image_uploads").collect())).toEqual([]);
});

test("legacy cleanup refuses oversized or malformed requests, missing pages, changed pages and missing HTML", async () => {
  const { t, file, page, exists } = await setup();
  const image = await file("image");
  const id = crypto.randomUUID();
  const args = { slug: "expired", uuids: [id], dryRun: false };
  await expect(t.action(internal.images.removeLegacy, args)).rejects.toThrow("Page not found");
  const htmlId = await page(`<img src="${image.url}">`);
  await expect(t.action(internal.images.removeLegacy, { ...args, uuids: Array(101).fill(id) })).rejects.toThrow("100");
  await expect(t.action(internal.images.removeLegacy, { ...args, uuids: ["bad"] })).rejects.toThrow("UUIDs");
  expect(await t.action(internal.images.removeLegacy, args)).toMatchObject({ notOnPage: 1, deleted: 0 });
  await expect(t.mutation(internal.images.removeReferenced, { ...args, htmlId: image.id, page: [id] })).rejects.toThrow("changed");
  await t.run(ctx => ctx.storage.delete(htmlId));
  await expect(t.action(internal.images.removeLegacy, args)).rejects.toThrow("HTML missing");
  expect(await exists(image.id)).toBe(true);
});

test("the expired page is readable and an unsupported UUID lookup is distinct from a missing file", async () => {
  const { t, page } = await setup();
  const id = crypto.randomUUID();
  // convex-test has no legacy getMetadata syscall.
  await page(`<img src="https://some-deployment.convex.cloud/api/storage/${id}">`);
  const args = { slug: "expired", uuids: [id] };
  expect(await t.action(internal.images.removeLegacy, args)).toMatchObject({ lookupFailed: 1, alreadyGone: 0, deleted: 0 });
  expect(await t.action(internal.images.removeLegacy, { ...args, dryRun: false })).toMatchObject({ refused: true, deleted: 0 });
});

test("deleting an account removes its image files and rows, including stale rows, and leaves other uploaders alone", async () => {
  const { t, owner, other, upload, exists } = await setup();
  const first = await (await upload()).json();
  const stale = await (await upload(owner.token, "image/png", "stale")).json();
  const kept = await (await upload(other.token, "image/png", "keep")).json();
  await t.run(ctx => ctx.storage.delete(stale.storageId));
  expect(await t.run(ctx => purgeAccountPass(ctx, owner.user_id))).toBe(false);
  expect(await exists(first.storageId)).toBe(false);
  expect(await exists(kept.storageId)).toBe(true);
  expect(await t.run(async ctx => (await ctx.db.query("image_uploads").collect()).map(r => r.storage_id))).toEqual([kept.storageId]);
});

test("a missing image still requires the uploader and removal clears its stale ownership row", async () => {
  const { t, upload, post, other } = await setup();
  const { storageId, url } = await (await upload()).json();
  await t.run(ctx => ctx.storage.delete(storageId));
  expect(await post("owned", url)).toBe(false);
  expect((await post("remove", url, other.token)).error).toContain("recorded uploader");
  expect(await post("remove", url)).toEqual({ storageId });
  expect(await t.run(ctx => ctx.db.query("image_uploads").collect())).toEqual([]);
});
