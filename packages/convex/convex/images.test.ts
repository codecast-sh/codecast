import { expect, test, setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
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
  return { t, other, upload, post, page, file, exists };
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

test("legacy cleanup defaults to counts only and removes only distinct referenced unowned images", async () => {
  const { t, upload, file, page, exists } = await setup();
  const image = await file("image");
  const unrelated = await file("other");
  const document = await file("text", "text/html");
  const { url, storageId } = await (await upload()).json();
  await t.run(ctx => (ctx.db as any).patch(storageId, { contentType: "image/png" }));
  await page(`<img src="${image.url}"><img src="${url}"><img src="${unrelated.url}extra"><a href="${document.url}">`);
  const args = { slug: "expired", storageIds: [image.id, image.id, unrelated.id, document.id, storageId] };
  const cleanup = internal.images.removeLegacy;
  expect(await t.action(cleanup, args)).toEqual({ matched: 1, unmatched: 3, deleted: 0 });
  expect(await exists(image.id)).toBe(true);
  expect(await t.action(cleanup, { ...args, dryRun: false })).toEqual({ matched: 1, unmatched: 3, deleted: 1 });
  expect(await exists(image.id)).toBe(false);
  for (const id of [unrelated.id, document.id, storageId]) expect(await exists(id)).toBe(true);
  expect(await t.action(cleanup, args)).toEqual({ matched: 0, unmatched: 4, deleted: 0 });
});

test("legacy cleanup refuses oversized requests, missing pages, changed pages and missing HTML", async () => {
  const { t, file, page, exists } = await setup();
  const image = await file("image");
  const args = { slug: "expired", storageIds: [image.id], dryRun: false };
  await expect(t.action(internal.images.removeLegacy, args)).rejects.toThrow("Page not found");
  const htmlId = await page(`<img src="${image.url}">`);
  await expect(t.action(internal.images.removeLegacy, { ...args, storageIds: Array(101).fill(image.id) })).rejects.toThrow("100");
  expect(await t.mutation(internal.images.removeReferenced, { ...args, htmlId, pageUrls: [] }))
    .toEqual({ matched: 0, unmatched: 1, deleted: 0 });
  await expect(t.mutation(internal.images.removeReferenced, { ...args, htmlId: image.id, pageUrls: [image.url!] })).rejects.toThrow("changed");
  await t.run(ctx => ctx.storage.delete(htmlId));
  await expect(t.action(internal.images.removeLegacy, args)).rejects.toThrow("HTML missing");
  expect(await exists(image.id)).toBe(true);
});
