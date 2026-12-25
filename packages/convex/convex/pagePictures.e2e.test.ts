// A published page's pictures are locked with the page. The real `cast publish`
// runs as a process against a local server that answers with the real routes
// (under convex-test) and hands out `cast image` pictures at /api/storage/<uuid>.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const png = (fill: string, size = 64) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, fill)]);
const OUTSIDE = "https://pictures.example/api/storage/00000000-0000-4000-8000-000000000000";
const stored = new Map<string, Buffer>();

let t: any;
let api_token: string;
let server: http.Server;
let origin: string;
let home: string;

/** A picture at an address of its own, as `cast image` leaves it. */
function picture(bytes: Buffer): string {
  const id = crypto.randomUUID();
  stored.set(id, bytes);
  return `${origin}/api/storage/${id}`;
}

beforeAll(async () => {
  t = convexTest(schema, allModules);
  api_token = "tok_pictures";
  await t.run(async (ctx: any) => {
    const user_id = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" });
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(api_token), name: "mac", created_at: 1, last_used_at: 1 });
  });
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const held = req.url!.match(/^\/api\/storage\/(.+)$/);
    if (held) {
      const bytes = stored.get(held[1]);
      return void res.writeHead(bytes ? 200 : 404).end(bytes);
    }
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "authorization"]) if (req.headers[h]) headers[h] = String(req.headers[h]);
    const answer = await t.fetch(req.url, { method: req.method, headers, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) });
    res.writeHead(answer.status, { "Content-Type": answer.headers.get("content-type") ?? "text/plain" }).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-page-pictures-"));
  const dir = path.join(home, ".codecast");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: api_token, convex_url: origin }));
});
afterAll(() => {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function cast(args: string[], stdin = ""): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "../../cli/src/main.ts"), ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), NO_COLOR: "1" } as unknown as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(stdin);
    let out = "", err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}
async function publish(target: string) {
  const { code, out, err } = await cast(["publish", target, "--json", "--no-thumb"]);
  if (code !== 0) throw new Error(`publish failed: ${err}${out}`);
  return { ...JSON.parse(out), err } as { slug: string; version: number; unchanged?: boolean; manage_url: string; err: string };
}
function write(name: string, text: string | Buffer): string {
  const file = path.join(home, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
const get = async (address: string) => {
  const res = await t.fetch(address, { method: "GET" });
  return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), bytes: Buffer.from(await res.arrayBuffer()) };
};
const post = async (route: string, body: Record<string, unknown>) =>
  (await t.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const read = async (slug: string, query = "") => (await get(`/cli/a/${slug}${query}`)).bytes.toString();
/** The addresses of the page's own pictures, as its reader's browser asks for them. */
const own = (html: string) => [...html.matchAll(/https?:\/\/[^\s"'()<>]+(\/cli\/a\/[^\s"'()<>]*\/_pic\/[^\s"'()<>]+)/g)].map((m) => m[1]);
const row = (slug: string) => t.run((ctx: any) => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first());

for (const [name, kind, show] of [
  ["page.html", "html", (urls: string[]) => `<!doctype html><html><head><title>Swatches</title></head><body>${urls.map((u) => `<img src="${u}">`).join("")}</body></html>`],
  ["page.md", "markdown", (urls: string[]) => `# Swatches\n\n${urls.map((u) => `![swatch](${u})`).join("\n\n")}\n`],
] as const) {
  test(`${name}: its pictures are its own files, and a lock added later closes them`, async () => {
    const [a, b] = [png("a"), png("b")];
    const urls = [picture(a), picture(b)];
    const file = write(name, show([...urls, OUTSIDE]));
    const first = await publish(file);
    expect(first.err).not.toContain("not copied");

    const open = await read(first.slug);
    expect(open).toContain(OUTSIDE);
    for (const url of urls) expect(open).not.toContain(url);
    const files = own(open);
    expect(files).toHaveLength(2);
    expect(await Promise.all(files.map(async (f) => { const g = await get(f); return [g.status, g.type, g.bytes.toString("hex")]; })))
      .toEqual([[200, "image/png", a.toString("hex")], [200, "image/png", b.toString("hex")]]);
    // The originals and the person's own file are left as they were.
    for (const url of urls) expect((await fetch(url)).status).toBe(200);
    expect(fs.readFileSync(file, "utf-8")).toContain(urls[0]);

    // A viewer comments, then the page is published again: the same bytes, then new ones.
    await post("/cli/artifacts/comment", { slug: first.slug, author_name: "Mo", comments: [{ text: "Blue" }] });
    expect(await publish(file)).toMatchObject({ slug: first.slug, version: 1, unchanged: true });
    write(name, show([...urls, OUTSIDE]) + "\nmore\n");
    expect(await publish(file)).toMatchObject({ slug: first.slug, version: 2 });
    const after = await row(first.slug);
    expect(after.kind ?? "html").toBe(kind);
    const comments = JSON.parse(await read(first.slug, "?meta=1")).comments;
    expect(comments.map((c: any) => c.text)).toEqual(["Blue"]);
    // A copy of version 1 still open in a tab keeps its pictures.
    expect((await get(files[0])).bytes.equals(a)).toBe(true);

    // An edit in the browser keeps the pictures.
    const source = await read(first.slug, "?src=raw");
    expect(await post("/cli/artifacts/edit", { slug: first.slug, key: first.manage_url.split("#o=")[1], content: `${source}\nedited\n` })).toMatchObject({ version: 3 });
    const edited = own(await read(first.slug));
    expect(edited).toHaveLength(2);
    expect((await get(edited[1])).bytes.equals(b)).toBe(true);
    // So does going back to an earlier version.
    expect((await cast(["publish", "rollback", first.slug, "1"])).code).toBe(0);
    expect((await get(own(await read(first.slug))[0])).bytes.equals(a)).toBe(true);

    // Locked: a stranger gets no picture, whoever has the password gets each.
    expect((await cast(["publish", "set", first.slug, "--password-stdin"], "open sesame\n")).code).toBe(0);
    for (const f of [...files, ...edited]) {
      const refused = await get(f);
      expect(refused.type).not.toContain("image");
      expect(refused.bytes.includes(a) || refused.bytes.includes(b)).toBe(false);
    }
    const { k } = await post("/cli/artifacts/unlock", { slug: first.slug, password: "open sesame" });
    const unlocked = own(await read(first.slug, `?k=${k}`));
    expect(unlocked).toHaveLength(2);
    const shown = await get(unlocked[0]);
    expect(shown.bytes.equals(a)).toBe(true);
    expect(shown.cache).toBe("private, no-store");
    // The editor's preview shows them too.
    expect(await read(first.slug, `?edit=1&k=${k}`)).toContain(`picQuery="?k=${k}"`);
  });
}

test("a folder's page and its stylesheet both show the page's own copy", async () => {
  const bytes = png("c");
  const url = picture(bytes);
  write("site/index.html", `<title>Site</title><link rel="stylesheet" href="css/a.css"><img src="${url}">`);
  write("site/css/a.css", `body{background:url(${url})}`);
  const { slug } = await publish(path.join(home, "site"));
  const [file] = own(await read(slug, "/"));
  expect((await get(file)).bytes.equals(bytes)).toBe(true);
  const relative = (await read(slug, "/css/a.css")).match(/url\((.+)\)/)![1];
  expect((await get(new URL(relative, `https://x/cli/a/${slug}/css/a.css`).pathname)).bytes.equals(bytes)).toBe(true);
  expect((await row(slug)).kind).toBe("bundle");
});

test("a picture that is gone is named, keeps its address, and the publish succeeds", async () => {
  const gone = `${origin}/api/storage/${crypto.randomUUID()}`;
  const here = picture(png("d"));
  const { slug, err } = await publish(write("gone.html", `<title>Gone</title><img src="${gone}"><img src="${here}">`));
  expect(err).toContain(`picture not copied into the page: ${gone} (fetch failed: HTTP 404)`);
  expect(err).not.toContain(here);
  const html = await read(slug);
  expect(html).toContain(gone);
  expect(own(html)).toHaveLength(1);
});

test("pictures past the page's size limit keep their address and are named; big ones go up as raw files", async () => {
  // Seven of 3.8 MB: six fit in 24 MB.
  const urls = Array.from({ length: 7 }, (_, i) => picture(png(String(i), 3.8 * 1024 * 1024)));
  const { slug, err } = await publish(write("big.html", `<title>Big</title>${urls.map((u) => `<img src="${u}">`).join("")}`));
  expect(err).toContain(`picture not copied into the page: ${urls[6]} (its 3.8MB would take the page past the 24.0MB limit)`);
  const html = await read(slug);
  expect(own(html)).toHaveLength(6);
  expect(html).toContain(urls[6]);
});

test("a single page carries nothing but its pictures", async () => {
  const send = (files: unknown[]) => post("/cli/artifacts/publish", { api_token, title: "T", content: "<p>x</p>", files });
  expect((await send([{ path: "other.html", content_b64: "eA==" }])).error).toContain("only its pictures");
  expect((await send([{ path: `_pic/${"0".repeat(32)}.html`, content_b64: "eA==" }])).error).toContain("only its pictures");
});
