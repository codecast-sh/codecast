import { describe, test, expect } from "bun:test";
import { isRemoteTarget, altTextFor, singleValueLines } from "./imageCommand.js";

describe("isRemoteTarget", () => {
  test("http(s) URLs are remote, paths are not", () => {
    expect(isRemoteTarget("https://example.com/a.png")).toBe(true);
    expect(isRemoteTarget("HTTP://example.com/a.png")).toBe(true);
    expect(isRemoteTarget("/tmp/shot.png")).toBe(false);
    expect(isRemoteTarget("shot.png")).toBe(false);
    expect(isRemoteTarget("file:///tmp/shot.png")).toBe(false);
  });
});

describe("altTextFor", () => {
  test("uses the basename without extension", () => {
    expect(altTextFor("/tmp/screens/login-page.png")).toBe("login-page");
    expect(altTextFor("shot.JPG")).toBe("shot");
  });
  test("derives from URL path, falling back to 'image'", () => {
    expect(altTextFor("https://example.com/img/chart%20one.png")).toBe("chart one");
    expect(altTextFor("https://example.com/")).toBe("image");
  });
});

describe("shareCallFrame", () => {
  test("sends the frame's own bytes with the recording, never a storage id, and builds the markdown from the URL returned", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { shareCallFrame } = await import("./imageCommand.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-frame-"));
    const file = path.join(dir, "cl-42_2m11s_screen.png");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    fs.writeFileSync(file, png);
    const posts: Array<[string, any]> = [];
    const out = await shareCallFrame(async (route, body) => (posts.push([route, body]), { url: "https://img/x" }), file, "rec1", "cl-42@2:11, Ana's screen");
    expect(posts).toEqual([["/cli/calls/frame-share", { recording_id: "rec1", image_base64: png.toString("base64") }]]);
    expect(out).toEqual({ url: "https://img/x", markdown: "![cl-42@2:11, Ana's screen](https://img/x)" });
    await expect(shareCallFrame(async () => ({}), file, "rec1", "a")).rejects.toThrow(/no image URL/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("singleValueLines", () => {
  const images = [
    { url: "https://x/a", markdown: "![a](https://x/a)" },
    { url: "https://x/b", markdown: "![b](https://x/b)" },
  ];
  test("one value per file, in order, nothing else", () => {
    expect(singleValueLines(images, "url")).toEqual(["https://x/a", "https://x/b"]);
    expect(singleValueLines(images, "markdown")).toEqual(["![a](https://x/a)", "![b](https://x/b)"]);
  });
});

test("cast image rm evicts hash and path, and an identical upload gets a new link", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Command } = await import("commander");
  const { registerImageCommand, uploadOne } = await import("./imageCommand.js");
  const { lookupByHash, lookupByPath, storeUpload } = await import("./imageCache.js");
  const { hashImageBytes } = await import("./imagePayload.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-rm-"));
  const old = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  const file = path.join(dir, "shot.png");
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const hash = hashImageBytes(png);
  let count = 0;
  let live = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      if (route === "/cli/images/upload") {
        expect(req.headers.get("authorization")).toBe("Bearer test");
        expect(req.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await req.arrayBuffer())).toEqual(png);
        live = "https://example.test/api/storage/" + ++count;
        return Response.json({ storageId: String(count), url: live });
      }
      const body = await req.json();
      expect(body.api_token).toBe("test");
      if (route === "/cli/images/owned") return Response.json(body.url === live);
      expect(route).toBe("/cli/images/remove");
      expect(body.url).toBe(live);
      live = "";
      return Response.json({ storageId: String(count) });
    },
  });
  const deps = { getCliEndpoint: () => ({ siteUrl: server.url.origin, apiToken: "test" }), detectCurrentSessionId: () => null };
  try {
    fs.writeFileSync(file, png);
    storeUpload({ hash, absPath: file, storageId: "old", url: "https://example.test/legacy" });
    const first = await uploadOne(deps, file);
    expect(first.storageId).toBe("1");
    expect((await uploadOne(deps, file)).deduped).toBe(true);
    const program = new Command().exitOverride();
    registerImageCommand(program, deps);
    await program.parseAsync(["image", "rm", first.url], { from: "user" });
    expect(live).toBe("");
    expect(lookupByHash(hash)).toBeNull();
    expect(lookupByPath(file)).toBeNull();
    expect((await uploadOne(deps, file)).storageId).toBe("2");
  } finally {
    server.stop(true);
    if (old === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
