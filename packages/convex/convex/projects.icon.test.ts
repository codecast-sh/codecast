import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { PROJECT_ICON_MAX_BYTES } from "@codecast/shared/contracts/projectIcon";

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const outsider = await ctx.db.insert("users", { name: "Eve", email: "eve@example.com" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, workspace: `user:${user}`, title: "Icons", status: "active", created_at: now, updated_at: now } as any);
    return { user, outsider, project };
  });
  const as = t.withIdentity({ subject: ids.user });
  const eve = t.withIdentity({ subject: ids.outsider });
  // convex-test records a stored blob's size but not its type, which the real
  // upload endpoint records from the request's Content-Type: set it the same way.
  const upload = (bytes: number, type: string) => t.run(async (ctx: any) => {
    const id = await ctx.storage.store(new Blob([new Uint8Array(bytes)], { type }));
    await ctx.db.patch(id, { contentType: type });
    return String(id);
  });
  const icon = async () => (await t.run((ctx) => ctx.db.get(ids.project)))!.icon;
  return { t, as, eve, upload, icon, ...ids };
}

describe("projects.webUpdate icon", () => {
  test("a person who can open the project sets a glyph and its color, an emoji, and clears it", async () => {
    const { as, icon, project } = await seed();
    await as.mutation(api.projects.webUpdate, { id: project, icon: "glyph:flame", color: "orange" });
    expect(await icon()).toBe("glyph:flame");
    await as.mutation(api.projects.webUpdate, { id: project, icon: "emoji:🚀" });
    expect(await icon()).toBe("emoji:🚀");
    await as.mutation(api.projects.webUpdate, { id: project, icon: "" });
    expect(await icon()).toBeUndefined();
  });

  test("someone who cannot open the project cannot change its icon", async () => {
    const { eve, icon, project } = await seed();
    await expect(eve.mutation(api.projects.webUpdate, { id: project, icon: "glyph:star" })).rejects.toThrow(/Project not found/);
    expect(await icon()).toBeUndefined();
  });

  test("a string that is not an icon is refused and nothing is stored", async () => {
    const { as, icon, project } = await seed();
    for (const bad of ["glyph:fire", "rocket", "svg:<svg onload=alert(1)>", "data:image/svg+xml;base64,AAAA", "img:not-an-id", "emoji:abc"]) {
      await expect(as.mutation(api.projects.webUpdate, { id: project, icon: bad })).rejects.toThrow();
    }
    expect(await icon()).toBeUndefined();
  });

  test("a run of symbols or hidden characters is refused as an emoji, one emoji of any shape is kept", async () => {
    const { as, icon, project } = await seed();
    const hidden = String.fromCodePoint(0x1f680, 0xe0068, 0xe0069, 0xe007f);
    for (const bad of ["→".repeat(16), "⬛".repeat(16), "🚀".repeat(8), hidden]) {
      await expect(as.mutation(api.projects.webUpdate, { id: project, icon: `emoji:${bad}` })).rejects.toThrow();
    }
    expect(await icon()).toBeUndefined();
    const england = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
    for (const good of ["👨‍👩‍👧", "👍🏽", "1️⃣", "🇬🇪", england]) {
      await as.mutation(api.projects.webUpdate, { id: project, icon: `emoji:${good}` });
      expect(await icon()).toBe(`emoji:${good}`);
    }
  });

  test("an uploaded raster image under the cap is kept, in every allowed type", async () => {
    const { as, upload, icon, project } = await seed();
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      const id = await upload(2048, type);
      await as.mutation(api.projects.webUpdate, { id: project, icon: `img:${id}` });
      expect(await icon()).toBe(`img:${id}`);
    }
  });

  test("an SVG, a non-image, an oversized file and an object that is not there are refused", async () => {
    const { as, upload, icon, project } = await seed();
    const svg = await upload(300, "image/svg+xml");
    const html = await upload(300, "text/html");
    const big = await upload(PROJECT_ICON_MAX_BYTES + 1, "image/png");
    for (const id of [svg, html, big]) {
      await expect(as.mutation(api.projects.webUpdate, { id: project, icon: `img:${id}` })).rejects.toThrow(/icon/i);
    }
    await expect(as.mutation(api.projects.webUpdate, { id: project, icon: `img:${"a".repeat(32)}` })).rejects.toThrow();
    expect(await icon()).toBeUndefined();
  });

  test("a refused image is not deleted: the id may be someone else's attachment", async () => {
    const { t, as, upload, project } = await seed();
    const big = await upload(PROJECT_ICON_MAX_BYTES + 1, "image/png");
    await expect(as.mutation(api.projects.webUpdate, { id: project, icon: `img:${big}` })).rejects.toThrow();
    expect(await t.run((ctx: any) => ctx.storage.getUrl(big))).toBeTruthy();
  });
});

describe("projects.webCreate icon", () => {
  test("a new project takes a valid icon and refuses a bad one", async () => {
    const { as, t } = await seed();
    const made = await as.mutation(api.projects.webCreate, { title: "New", workspace: "personal", icon: "glyph:cloud" });
    expect((await t.run((ctx) => ctx.db.get(made.id)))!.icon).toBe("glyph:cloud");
    await expect(as.mutation(api.projects.webCreate, { title: "Bad", workspace: "personal", icon: "svg:<x>" })).rejects.toThrow();
  });
});
