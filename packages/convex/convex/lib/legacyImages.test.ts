import { expect, test } from "bun:test";
import { cleanupImages, pageUuids, type LegacyStorage } from "./legacyImages";

const origin = "https://storage.example";
const url = (id: string) => origin + "/api/storage/" + id;
const [image, other, document, missing, owned, outside] = Array.from({ length: 6 }, () => crypto.randomUUID());

test("only whole storage addresses on this deployment count, once each", () => {
  const html = [url(image), url(image), url(other) + "more", url(outside) + "/tail",
    url(document).replace(origin, "https://other.example"), url(missing) + "?component=x",
    "https://else.example/" + url(owned)].map(src => `<img src="${src}">`).join("");
  expect(pageUuids(html, origin)).toEqual([image]);
});

function fixture() {
  const files = new Map<string, string>([[image, "image/png"], [other, "image/jpeg"], [document, "text/html"], [owned, "image/webp"]]);
  const storage: LegacyStorage = {
    async getUrl(id) { return files.has(id) ? url(id) : null; },
    async getMetadata(id) { return files.has(id) ? { storageId: id, contentType: files.get(id)! } : null; },
    async delete(id) { files.delete(id); },
  };
  const run = (dryRun: boolean) => cleanupImages(storage, async id => id === owned, origin,
    [image, other, document, missing, owned], [image, image, document, owned, outside, missing], dryRun);
  return { files, storage, run };
}

test("dry run counts distinct files by reason, including unlisted images, and real deletion verifies the result", async () => {
  const { files, run } = fixture();
  const expected = { matched: 1, unmatched: 4, notOnPage: 1, notImage: 1, hasOwner: 1, alreadyGone: 1,
    lookupFailed: 0, otherImages: 1, refused: false };
  expect(await run(true)).toEqual({ ...expected, deleted: 0, stillResolve: null });
  expect(files.size).toBe(4);
  expect(await run(false)).toEqual({ ...expected, deleted: 1, stillResolve: 0 });
  expect([...files.keys()]).toEqual([other, document, owned]);
  expect(await run(true)).toMatchObject({ matched: 0, alreadyGone: 2 });
});

test("one failed lookup blocks every deletion, even after a good match", async () => {
  const { files, storage, run } = fixture();
  const getUrl = storage.getUrl;
  storage.getUrl = async id => {
    if (id === document) throw new Error(id);
    return getUrl(id);
  };
  expect(await run(true)).toMatchObject({ lookupFailed: 1, alreadyGone: 1, matched: 1 });
  expect(await run(false)).toMatchObject({ refused: true, lookupFailed: 1, deleted: 0 });
  expect(files.size).toBe(4);
});

test("a mismatch fails closed, and a delete that leaves a working URL is reported", async () => {
  const { storage, run } = fixture();
  const getUrl = storage.getUrl;
  storage.getUrl = async id => id === image ? url(other) : getUrl(id);
  expect(await run(false)).toMatchObject({ refused: true, lookupFailed: 1, deleted: 0 });
  storage.getUrl = getUrl;
  storage.delete = async () => {};
  expect(await run(false)).toMatchObject({ stillResolve: 1, deleted: 0 });
  storage.delete = async id => { throw new Error(id); };
  await expect(run(false)).rejects.toThrow(/^Image deletion or verification failed. No changes were saved.$/);
});
