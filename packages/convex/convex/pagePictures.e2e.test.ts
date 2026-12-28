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
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
// @ts-expect-error a plain ES module without types
import edge from "../../../infra/artifact-edge/worker.js";

setDefaultTimeout(120_000);

const png = (fill: string, size = 64) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, fill)]);
const OUTSIDE = "https://pictures.example/api/storage/00000000-0000-4000-8000-000000000000";
const stored = new Map<string, Buffer>();

let t: any;
let api_token: string;
let owner: Id<"users">;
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
    owner = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" });
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(api_token), name: "mac", created_at: 1, last_used_at: 1 });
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

function cast(args: string[], stdin = "", env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "../../cli/src/main.ts"), ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1", ...env } as unknown as NodeJS.ProcessEnv,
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
async function publish(target: string, env?: Record<string, string>) {
  const { code, out, err } = await cast(["publish", target, "--json", "--no-thumb"], "", env);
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
    await lock(first.slug);
    for (const f of [...files, ...edited]) {
      const refused = await get(f);
      expect(refused.type).not.toContain("image");
      expect(refused.bytes.includes(a) || refused.bytes.includes(b)).toBe(false);
    }
    const k = await unlock(first.slug, "open sesame");
    const unlocked = own(await read(first.slug, `?k=${k}`));
    expect(unlocked).toHaveLength(2);
    const shown = await get(unlocked[0]);
    expect(shown.bytes.equals(a)).toBe(true);
    expect(shown.cache).toBe("private, no-store");
    // The editor's preview shows them too.
    expect(await read(first.slug, `?edit=1&k=${k}`)).toContain(`picQuery="?k=${k}"`);
  });
}

const unlock = async (slug: string, password: string) => (await post("/cli/artifacts/unlock", { slug, password })).k as string;
const lock = async (slug: string) => expect((await cast(["publish", "set", slug, "--password-stdin"], "open sesame\n")).code).toBe(0);
const onePicture = async (name: string, bytes: Buffer) => (await publish(write(name, `<title>One</title><img src="${picture(bytes)}">`))).slug;

test("a copied picture's address refuses a request without a key", async () => {
  const bytes = png("k");
  const slug = await onePicture("key.html", bytes);
  await lock(slug);
  const [address] = own(await read(slug, `?k=${await unlock(slug, "open sesame")}`));
  expect((await get(address)).bytes.equals(bytes)).toBe(true);
  for (const query of ["", "?k=guess", "?meta=1", "?download=x.png"]) {
    expect((await get(address.split("?")[0] + query)).bytes.includes(bytes)).toBe(false);
  }
});

test("a picture address read while the page was open refuses on the first request after the lock", async () => {
  const bytes = png("l");
  const slug = await onePicture("later.html", bytes);
  const [address] = own(await read(slug));
  expect((await get(address)).bytes.equals(bytes)).toBe(true);
  await lock(slug);
  const refused = await get(address);
  expect(refused.bytes.includes(bytes)).toBe(false);
  expect(refused.cache).toBe("private, no-store");
});

test("the shared web cache keeps no picture of a locked page", async () => {
  const bytes = png("m");
  const slug = await onePicture("cached.html", bytes);
  await lock(slug);
  const [address] = own(await read(slug, `?k=${await unlock(slug, "open sesame")}`));
  const real = { fetch: globalThis.fetch, caches: (globalThis as any).caches };
  const kept = new Map<string, Response>();
  try {
    globalThis.fetch = ((url: string) => t.fetch(new URL(url).pathname + new URL(url).search, { method: "GET" })) as typeof fetch;
    (globalThis as any).caches = { default: {
      match: async (key: Request) => kept.get(key.url)?.clone(),
      put: async (key: string, res: Response) => void kept.set(key, res),
    } };
    const ask = (at: string) => edge.fetch(new Request(`https://a.codecast.sh${at}`), {}, undefined);
    const shown = await ask(address);
    expect(Buffer.from(await shown.arrayBuffer()).equals(bytes)).toBe(true);
    expect(shown.headers.get("Cache-Control")).toStartWith("private");
    expect(kept.size).toBe(0);
    // Without the key it may keep the refusal, never the picture.
    expect(Buffer.from(await (await ask(address.split("?")[0])).arrayBuffer()).includes(bytes)).toBe(false);
    for (const res of kept.values()) expect(Buffer.from(await res.arrayBuffer()).includes(bytes)).toBe(false);
  } finally {
    globalThis.fetch = real.fetch;
    (globalThis as any).caches = real.caches;
  }
});

for (const name of ["team.html", "team.md"]) {
  test(`${name} behind the team lock: a member sees its picture, nobody else does`, async () => {
    const { conv, member, outsider, team } = await t.run(async (ctx: any) => {
      const member = await ctx.db.insert("users", { name: "Mo", email: "mo@acme.dev" });
      const outsider = await ctx.db.insert("users", { name: "Oz", email: "oz@other.dev" });
      const team = await ctx.db.insert("teams", { name: "Clinic", invite_code: crypto.randomUUID(), created_at: 1 });
      await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "admin", joined_at: 1 });
      await ctx.db.insert("team_memberships", { user_id: member, team_id: team, role: "member", joined_at: 1 });
      const conv = await ctx.db.insert("conversations", {
        user_id: owner, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
        message_count: 0, is_private: false, status: "active", team_id: team, team_visibility: "full",
      });
      return { conv, member, outsider, team };
    });
    const as = (user: string) => t.withIdentity({ subject: `${user}|session` });
    await as(owner).mutation(api.managedDevices.setTeamPolicy, { team_id: team, policy: { regulated_data: true } });
    const bytes = png("t");
    const url = picture(bytes);
    const { slug } = await publish(write(name, name.endsWith(".md") ? `![x](${url})` : `<title>Team</title><img src="${url}">`), { CODECAST_SESSION_ID: conv });
    expect((await row(slug)).team_gate).toBe(team);

    const { m } = await as(member).query(api.artifacts.ownerUnlock, { slug });
    const [address] = own(await read(slug, `?m=${m}`));
    const shown = await get(address);
    expect(shown.bytes.equals(bytes)).toBe(true);
    expect(shown.cache).toBe("private, no-store");

    expect(await as(outsider).query(api.artifacts.ownerUnlock, { slug })).toBeNull();
    expect(own(await read(slug))).toEqual([]);
    for (const query of ["", "?m=guess"]) {
      const refused = await get(address.split("?")[0] + query);
      expect(refused.status).toBe(404);
      expect(refused.bytes.includes(bytes)).toBe(false);
    }
    // Someone who left the team keeps the address, and it stops answering.
    await t.run(async (ctx: any) => {
      for (const r of await ctx.db.query("team_memberships").collect()) if (r.user_id === member) await ctx.db.delete(r._id);
    });
    expect((await get(address)).status).toBe(404);
  });
}

const shows = async (address: string, bytes: Buffer) => (await get(address)).bytes.equals(bytes);

test("a picture's bare address stays a link in markdown, and no key shows in a page's words", async () => {
  const bytes = png("w");
  const url = picture(bytes);
  const links = [`Full size: ${url}.`, url, `<${url}>`, `**${url}**`, `[${url}](${url})`, `| a |\n|--|\n| ${url} |`];
  const md = await publish(write("words.md", [`# Words`, ...links, `\`${url}\``].join("\n\n")));
  const html = await publish(write("words.html", `<title>W</title><a title="a > b" href="${url}">${url}</a><script>var s = "${url}";</script><p>${url}</p>`));
  /** What a reader sees: the page's text without its tags and scripts. */
  const words = (page: string) => page.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<(?:"[^"]*"|[^">])*>/g, " ");
  const anchors = (page: string) => [...page.matchAll(/<a (?:title="a > b" )?href="([^"]*\/_pic\/[^"]*)">([^<]*)<\/a>/g)];
  for (const [slug, count, printed] of [[md.slug, links.length, links.length + 1], [html.slug, 1, 2]] as const) {
    const open = anchors(await read(slug));
    expect(open).toHaveLength(count);
    for (const [, href, shown] of open) expect(shown).toBe(href);
    expect(own(words(await read(slug)))).toHaveLength(printed);

    await lock(slug);
    const k = await unlock(slug, "open sesame");
    const page = await read(slug, `?k=${k}`);
    const locked = anchors(page);
    expect(locked).toHaveLength(count);
    for (const [, href, shown] of locked) {
      expect(href).toBe(`${shown}?k=${k}`);
      expect(await shows(own(`"${href}"`)[0], bytes)).toBe(true);
    }
    expect(own(words(page))).toHaveLength(printed);
    expect(words(page)).not.toContain(k);
    expect(words(page)).not.toContain("&lt;");
  }
  expect(await read(html.slug, `?k=${await unlock(html.slug, "open sesame")}`)).toMatch(/var s = "[^"]*\/_pic\/[^"]*\?k=/);
});

test("an agent reading a page over MCP gets picture addresses it can open", async () => {
  const bytes = png("r");
  const { slug } = await publish(write("agent.md", `![swatch](${picture(bytes)})`));
  const site = process.env.CONVEX_SITE_URL;
  process.env.CONVEX_SITE_URL = origin;
  try {
    const res = await t.fetch("/cli/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${api_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_page", arguments: { page: slug } } }),
    });
    const { text } = (await res.json()).result.structuredContent;
    expect(await shows(own(text)[0], bytes)).toBe(true);
  } finally {
    if (site === undefined) delete process.env.CONVEX_SITE_URL;
    else process.env.CONVEX_SITE_URL = site;
  }
});

test("a folder's pages, stylesheet, script and data file all show the page's own copy, from the root and from a subfolder", async () => {
  const bytes = png("c");
  const url = picture(bytes);
  write("site/index.html", `<title>Site</title><link rel="stylesheet" href="css/a.css"><script src="app.js"></script><img src="${url}">`);
  write("site/sub/two.html", `<title>Two</title><script src="../app.js"></script><img src="${url}">`);
  write("site/css/a.css", `body{background:url(${url})}`);
  write("site/app.js", `document.querySelector("img").src = new URL("${url}").href;`);
  write("site/data.json", JSON.stringify({ cover: url }));
  write("site/art.svg", `<svg xmlns="http://www.w3.org/2000/svg"><image href="${url}"/></svg>`);
  const { slug } = await publish(path.join(home, "site"));
  expect((await row(slug)).kind).toBe("bundle");
  const files = ["/", "/sub/two.html", "/css/a.css", "/app.js", "/data.json", "/art.svg"];
  // An absolute address is the same picture whichever page loads the script or the data.
  const addresses = async (query = "") => Promise.all(files.map(async (f) => {
    const text = await read(slug, f + query);
    expect(text).not.toContain(url);
    const found = own(text);
    expect([f, found.length]).toEqual([f, 1]);
    return found[0];
  }));
  for (const at of await addresses()) expect(await shows(at, bytes)).toBe(true);

  // Locked, each file hands its reader the key, and an address without it opens nothing.
  await lock(slug);
  const k = await unlock(slug, "open sesame");
  for (const at of await addresses(`?k=${k}`)) {
    expect(at).toContain(`?k=${k}`);
    expect(await shows(at, bytes)).toBe(true);
    expect(await shows(at.split("?")[0], bytes)).toBe(false);
  }

  // Two keys: SVG is XML, which takes no bare "&".
  expect((await cast(["publish", "set", slug, "--email-gate"])).code).toBe(0);
  const { e } = await post("/cli/artifacts/email-unlock", { slug, email: "mo@acme.dev" });
  const art = await read(slug, `/art.svg?k=${k}&e=${e}`);
  expect(art).toContain(`?k=${k}&amp;e=${e}"`);
  expect(await shows(own(art)[0].replace("&amp;", "&"), bytes)).toBe(true);
  expect(await shows(own(await read(slug, `/app.js?k=${k}&e=${e}`))[0], bytes)).toBe(true);
});

test("a folder whose only page is in a subfolder shows its picture", async () => {
  const bytes = png("e");
  write("deep/docs/page.html", `<title>Deep</title><img src="${picture(bytes)}">`);
  write("deep/notes.txt", "x");
  const { slug } = await publish(path.join(home, "deep"));
  const [at] = own(await read(slug, "/"));
  expect(await shows(at, bytes)).toBe(true);
});

test("a folder past the inline budget still sends the files that name a picture where the server can edit them", async () => {
  const bytes = png("f");
  const url = picture(bytes);
  const MB = 1024 * 1024;
  write("heavy/index.html", "<title>Heavy</title>");
  write("heavy/data.json", JSON.stringify({ cover: url, pad: "x".repeat(2 * MB) }));
  write("heavy/other.bin", Buffer.alloc(3 * MB));
  write("heavy/huge.json", JSON.stringify({ cover: url, pad: "x".repeat(5 * MB) }));
  const { slug, err } = await publish(path.join(home, "heavy"));
  expect(err).toContain("uploading other.bin");
  expect(err).toContain(`picture not copied into the page: ${url} (huge.json is 5.0MB, too large to point at a copy)`);
  expect(await shows(own(JSON.parse(await read(slug, "/data.json")).cover)[0], bytes)).toBe(true);
  expect(JSON.parse(await read(slug, "/huge.json")).cover).toBe(url);
});

for (const [name, show] of [
  ["saved.html", (at: string) => `<title>Saved</title><img src="${at}">`],
  ["saved.md", (at: string) => `![swatch](${at})\n`],
] as const) {
  test(`${name}: republished from its published source it is told which picture is missing, and the original address brings it back`, async () => {
    const bytes = png("s");
    const url = picture(bytes);
    const { slug } = await publish(write(name, show(url)));
    const source = await read(slug, "?src=raw");
    const missing = await publish(write(name, source + "\nmore\n"));
    expect(missing).toMatchObject({ slug, version: 2 });
    expect(missing.err).toMatch(/the page names _pic\/[0-9a-f]{32}\.png, a picture of an already published page that is not here/);
    expect(await shows(own(await read(slug))[0], bytes)).toBe(false);

    const back = write(name, source.replace(/_pic\/[0-9a-f]{32}\.png/, url) + "\nmore\n");
    const fixed = await publish(back);
    expect(fixed).toMatchObject({ slug, version: 3 });
    expect(fixed.err).not.toContain("picture");
    expect(await shows(own(await read(slug))[0], bytes)).toBe(true);
    // Nothing changed since, so no new version: from the file, after a rollback to it, or from a save in the editor.
    expect(await publish(back)).toMatchObject({ version: 3, unchanged: true });
    const text = fs.readFileSync(back, "utf-8");
    expect(await publish(write(name, `${text}\nlater\n`))).toMatchObject({ version: 4 });
    expect((await cast(["publish", "rollback", slug, "3"])).code).toBe(0);
    const again = await publish(write(name, text));
    expect(again).toMatchObject({ version: 5, unchanged: true });
    expect(await post("/cli/artifacts/edit", { slug, key: again.manage_url.split("#o=")[1], content: await read(slug, "?src=raw") })).toMatchObject({ version: 5 });
  });
}

test("an address after an escaped newline is copied, and one in a form that is not copied is named", async () => {
  const bytes = png("n");
  const [url, slashed, bare, noted] = [picture(bytes), picture(bytes), picture(bytes), picture(bytes)];
  write("said/index.html", `<title>Said</title><script>var s = ${JSON.stringify(`Look:\n${url}\nthere`)};</script>`);
  write("said/data.json", `{"a":${JSON.stringify(`Look:\n${url}`)},"b":"${slashed.replaceAll("/", "\\/")}","c":"${bare.replace("http:", "")}"}`);
  write("said/notes.md", `![x](${noted})`);
  const { slug, err } = await publish(path.join(home, "said"));
  for (const file of ["/", "/data.json"]) {
    const text = await read(slug, file);
    expect(text).not.toContain(url);
    expect(await shows(/\\n(https?:[^\s"\\]+)/.exec(text)![1].replace(/^https?:\/\/[^/]+/, ""), bytes)).toBe(true);
  }
  expect(err).not.toContain(url);
  expect(err).toContain(`${slashed.replaceAll("/", "\\/")} (it is not written as a plain https:// address)`);
  expect(err).toContain(`${bare.replace("http:", "")} (it is not written`);
  expect(err).toContain(`${noted} (addresses in notes.md are left as written)`);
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
