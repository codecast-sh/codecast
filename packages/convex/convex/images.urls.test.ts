import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { IMAGE_URLS_PER_QUERY } from "@codecast/shared/files";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

// Apps already open send every image of a session in one query and ask again
// for the ids an answer leaves out. Convex refuses an answer of more than 1,024
// fields, so the server answers in part and those retries finish the list.
test("a request for more images than one answer carries is answered in part, and asking again finishes it", async () => {
  const t = convexTest(schema, allModules);
  const { user, ids } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@images.dev" } as any);
    const ids = [];
    for (let i = 0; i < 1100; i++) ids.push(await ctx.storage.store(new Blob([String(i)])));
    return { user, ids };
  });
  const viewer = t.withIdentity({ subject: `${user}|session` });

  let left = ids;
  let rounds = 0;
  while (left.length && rounds < 10) {
    rounds++;
    const urls = (await viewer.query(api.images.getImageUrls, { storageIds: left }))!;
    expect(Object.keys(urls).length).toBeLessThanOrEqual(IMAGE_URLS_PER_QUERY);
    expect(Object.values(urls).every((url) => typeof url === "string")).toBe(true);
    left = left.filter((id) => !(id in urls));
  }
  expect(left).toEqual([]);
  expect(rounds).toBe(3);
});
