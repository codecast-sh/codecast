import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { CLOSED_PICTURE_REMOVE_PATH, CLOSED_PICTURE_ROUTE, CLOSED_PICTURE_UPLOAD_PATH, closedPictureAddresses, closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { fetchClosed, registerImageCommand, uploadClosed } from "./imageCommand.js";
import { lookupByHash, storeUpload } from "./imageCache.js";
import { hashImageBytes } from "./imagePayload.js";
import { takePictures } from "./publishPictures.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const ADDRESS = `https://codecast.sh/i/${TOKEN}`;
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let dir: string, file: string, old: string | undefined, server: ReturnType<typeof Bun.serve>, calls: string[];
const deps = (session: string | null = "uuid-1") => ({ getCliEndpoint: () => ({ siteUrl: server.url.origin, apiToken: "test" }), detectCurrentSessionId: () => session });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "closed-picture-"));
  old = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  file = path.join(dir, "shot.png");
  fs.writeFileSync(file, png);
  calls = [];
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      calls.push(`${req.method} ${route}`);
      if (route === CLOSED_PICTURE_UPLOAD_PATH) {
        expect(req.headers.get("authorization")).toBe("Bearer test");
        expect(req.headers.get("x-codecast-session")).toBe("uuid-1");
        return Response.json({ url: ADDRESS });
      }
      if (route === CLOSED_PICTURE_ROUTE + TOKEN) {
        expect(req.url).not.toContain("test");
        expect(req.headers.get("x-api-token")).toBe("test");
        return new Response(png, { headers: { "Content-Type": "image/png" } });
      }
      if (route === CLOSED_PICTURE_REMOVE_PATH) {
        expect(await req.json()).toEqual({ api_token: "test", token: TOKEN });
        return Response.json({ removed: true });
      }
      return new Response("Not found", { status: 404 });
    },
  });
});
afterEach(() => {
  server.stop(true);
  if (old === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = old;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a closed upload names its session, and never enters or reuses the open upload cache", async () => {
  const made = await uploadClosed(deps(), file, "A chart");
  expect(made).toMatchObject({ url: ADDRESS, closed: true, markdown: `![A chart](${ADDRESS})` });
  expect(made.storageId).toBeUndefined();
  expect(lookupByHash(hashImageBytes(png))).toBeNull();

  storeUpload({ hash: hashImageBytes(png), storageId: "1", url: "https://x.test/api/storage/1" });
  const again = await uploadClosed(deps(), file);
  expect(again.url).toBe(ADDRESS);
  expect(again.openCopy).toBe("https://x.test/api/storage/1");
});

test("outside a session, for a video and for another file type nothing is sent", async () => {
  await expect(uploadClosed(deps(null), file)).rejects.toThrow("inside a codecast session");
  await expect(uploadClosed(deps(), "clip.mp4")).rejects.toThrow("pictures only");
  const svg = path.join(dir, "drawing.png");
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await expect(uploadClosed(deps(), svg)).rejects.toThrow("not an uploadable image");
  const bmp = path.join(dir, "old.bmp");
  fs.writeFileSync(bmp, Buffer.from("BM0000000000"));
  await expect(uploadClosed(deps(), bmp)).rejects.toThrow("png, jpg, webp and gif");
  expect(calls).toEqual([]);
});

test("the command uploads closed only when asked, downloads and deletes by address", async () => {
  const run = (...args: string[]) => {
    const program = new Command().exitOverride();
    registerImageCommand(program, deps());
    return program.parseAsync(["image", ...args], { from: "user" });
  };
  await run("--closed", "--url", file);
  expect(calls).toEqual([`POST ${CLOSED_PICTURE_UPLOAD_PATH}`]);
  const saved = path.join(dir, "saved.png");
  await run("get", ADDRESS, "-o", saved);
  expect(fs.readFileSync(saved)).toEqual(png);
  await run("rm", ADDRESS);
  expect(calls.at(-1)).toBe(`POST ${CLOSED_PICTURE_REMOVE_PATH}`);
  await expect(fetchClosed(deps(), "https://codecast.sh/i/" + "f".repeat(32))).rejects.toThrow("only for people in its workspace");
  await expect(fetchClosed(deps(), "https://codecast.sh/a/page")).rejects.toThrow("not a closed picture's address");
});

test("a publish stops at a closed picture, names it, and sends nothing", async () => {
  const page = { title: "Report", content: `<img src="${ADDRESS}">` } as any;
  await expect(takePictures(deps(), page)).rejects.toThrow(ADDRESS);
  const bundle = { title: "Report", files: [{ path: "index.html", content_b64: Buffer.from("ok").toString("base64") }, { path: "style.css", content_b64: Buffer.from(`a{background:url(${ADDRESS})}`).toString("base64") }] } as any;
  await expect(takePictures(deps(), bundle)).rejects.toThrow("in style.css");
  // A page's own files and other sites can end in the same shape.
  for (const src of [`img/i/${TOKEN}.png`, `./i/${TOKEN}.jpg`, `/i/${TOKEN}.png`, `../i/${TOKEN}`, `//cdn.acme.test/i/${TOKEN}`, `https://codecast.sh/i/${TOKEN}.png`]) {
    await takePictures(deps(), { title: "Report", content: `<img src="${src}">` } as any);
  }
  expect(calls).toEqual([]);
});

test("a picture comes from the picture worker where the server has one, which never gets the account's token", async () => {
  const seen: Array<{ route: string; body?: any; headers: Headers }> = [];
  const site: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      seen.push({ route, headers: req.headers, body: req.method === "POST" ? await req.json() : undefined });
      if (route === "/api/query") return Response.json({ status: "success", value: { url: `${site.url.origin}/worker`, pass: "p", reader: "r" } });
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    },
  });
  try {
    const got = await fetchClosed({ ...deps(), getCliEndpoint: () => ({ siteUrl: site.url.origin, apiToken: "test" }) }, ADDRESS);
    expect(got).toEqual({ bytes: png, mediaType: "image/png" });
    expect(seen.map((s) => s.route)).toEqual(["/api/query", "/worker"]);
    expect(seen[0].body).toEqual({ path: "closedPictures:pass", format: "json", args: { token: TOKEN, api_token: "test" } });
    expect([seen[1].headers.get("x-picture-pass"), seen[1].headers.get("x-picture-reader"), seen[1].headers.get("x-api-token"), seen[1].headers.get("authorization")]).toEqual(["p", "r", null, null]);
  } finally {
    site.stop(true);
  }
});

test("only this app's own picture addresses are recognised", () => {
  expect(closedPictureToken(ADDRESS)).toBe(TOKEN);
  expect(closedPictureToken(`/i/${TOKEN}`)).toBe(TOKEN);
  expect(closedPictureToken(`https://app.acme.test/i/${TOKEN}`, "https://app.acme.test")).toBe(TOKEN);
  for (const other of [`https://acme.test/i/${TOKEN}`, `https://codecast.sh.acme.test/i/${TOKEN}`, `https://codecast.sh/i/${TOKEN}0`, `https://codecast.sh/x/i/${TOKEN}`, `javascript:/i/${TOKEN}`, "", null]) {
    expect(closedPictureToken(other)).toBeNull();
  }
  expect(closedPictureAddresses(`![a](${ADDRESS}) <img src="${ADDRESS}"> https://acme.test/i/${TOKEN}`)).toEqual([ADDRESS]);
  for (const named of [`<img src="/i/${TOKEN}">`, `<img src=/i/${TOKEN}>`, `url(/i/${TOKEN})`, `See /i/${TOKEN}.`]) expect(closedPictureAddresses(named)).toEqual([`/i/${TOKEN}`]);
  expect(closedPictureAddresses(`See ${ADDRESS}.`)).toEqual([ADDRESS]);
});
