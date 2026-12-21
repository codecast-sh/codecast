import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileHeaderSource, headersForUrl, installAccessHeaders } from "../../accessHeadersNet.js";
import { ACCESS_HEADERS_FILE, serializeAccessHeaders } from "../../accessHeadersStore.js";
import { curlPost } from "./codecast.js";

const hasCurl = process.platform !== "win32" && Bun.spawnSync(["curl", "--version"]).exitCode === 0;

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const TOKEN = ["token", Buffer.from("sign-in-0123456789").toString("hex")].join("-");
const SERVER = "https://convex.example.com";

// A curl stand-in that records its argv, its stdin and what its temp directory
// holds while it runs, then answers the way `-w` asks for.
const FAKE_CURL = `#!/bin/sh
out="$FAKE_CURL_OUT"
printf '%s\n' "$@" > "$out/argv"
cat > "$out/stdin"
ls -A "$TMPDIR" > "$out/tmp-while-running"
printf '{"ok":true}\n200'
`;

describe.skipIf(process.platform === "win32")("curlPost behind an access proxy", () => {
  let dir: string;
  let bin: string;
  let out: string;
  let tmp: string;
  let oldEnv: Record<string, string | undefined>;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-curl-"));
    bin = path.join(dir, "bin");
    out = path.join(dir, "out");
    tmp = path.join(dir, "tmp");
    for (const d of [bin, out, tmp]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
    oldEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.TMPDIR = tmp;
    process.env.FAKE_CURL_OUT = out;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(oldEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete process.env.FAKE_CURL_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const store = (origin: string) => fs.writeFileSync(path.join(dir, ACCESS_HEADERS_FILE), serializeAccessHeaders(new Map([[origin, [{ name: "X-Proxy-Secret", value: SECRET }]]])), { mode: 0o600 });
  const lookup = () => { const source = fileHeaderSource(path.join(dir, ACCESS_HEADERS_FILE)); return (url: string) => headersForUrl(url, source); };
  const read = (name: string) => fs.readFileSync(path.join(out, name), "utf-8");
  const request = JSON.stringify({ api_token: TOKEN, op: "describe" });

  test("the pairs and the body reach curl on stdin: not in argv, and nothing is written to disk", () => {
    store(SERVER);
    expect(curlPost(`${SERVER}/cli/cast/env-machine`, request, lookup())).toEqual({ status: 200, text: '{"ok":true}' });
    const argv = read("argv");
    expect(argv).not.toContain(SECRET);
    expect(argv).not.toContain(TOKEN);
    expect(argv).not.toMatch(/^-H$/m);
    expect(argv.split("\n")[0]).toBe("-q"); // curl only honours -q as the first argument
    expect(argv).toMatch(/^-K\n-$/m);
    expect(argv.trim().split("\n").at(-1)).toBe(`${SERVER}/cli/cast/env-machine`);
    const config = read("stdin");
    expect(config).toContain(`header = "X-Proxy-Secret: ${SECRET}"`);
    expect(config).toContain(`data-raw = ${JSON.stringify(request)}`);
    // The temp directory was empty while curl ran and is empty after, so a Ctrl-C leaves nothing behind.
    expect(read("tmp-while-running")).toBe("");
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  test("the process-wide install is what the provider reads when nothing is passed", () => {
    store(SERVER);
    const { fetch: realFetch, WebSocket: realSocket } = globalThis;
    try {
      expect(installAccessHeaders({ configDir: dir })).toBe(true);
      curlPost(`${SERVER}/x`, "{}");
      expect(read("stdin")).toContain(`header = "X-Proxy-Secret: ${SECRET}"`);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
      delete (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")];
    }
  });

  test("another origin, or no file, sends no pair", () => {
    store("https://other.example.com");
    curlPost(`${SERVER}/x`, "{}", lookup());
    expect(read("stdin")).not.toContain("X-Proxy-Secret");
    fs.rmSync(path.join(dir, ACCESS_HEADERS_FILE));
    curlPost(`${SERVER}/x`, "{}", lookup());
    expect(read("stdin")).not.toContain("X-Proxy-Secret");
  });

  test("a failed curl does not print the value", () => {
    store(SERVER);
    fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\ncat > /dev/null\necho "curl: (7) Failed to connect" >&2\nexit 7\n`, { mode: 0o755 });
    let message = "";
    try { curlPost(`${SERVER}/x`, request, lookup()); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("Failed to connect");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(TOKEN);
  });
});

// The real curl, against a server in another process (curlPost blocks this
// one): what arrives is what was sent, quotes, backslashes and line breaks included.
describe.skipIf(!hasCurl)("curlPost with the real curl", () => {
  test("the body arrives intact and the pairs arrive as headers", async () => {
    const server = Bun.spawn(["bun", "-e", `
      const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
        return Response.json({ method: req.method, type: req.headers.get("content-type"), id: req.headers.get("x-proxy-id"), secret: req.headers.get("x-proxy-secret"), body: await req.text() });
      } });
      console.log(s.port);
    `], { stdout: "pipe", stderr: "inherit" });
    try {
      const reader = server.stdout.getReader();
      const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
      const url = `http://127.0.0.1:${port}/cli/cast/env-machine`;
      const body = JSON.stringify({ api_token: TOKEN, op: "request", note: 'a "quoted" back\\slash\nnew line\ttab \u00e9\u4e2d @file' });
      const pairs = { "X-Proxy-Id": "abc.access", "X-Proxy-Secret": SECRET };
      const { status, text } = curlPost(url, body, () => pairs);
      expect(status).toBe(200);
      expect(JSON.parse(text)).toEqual({ method: "POST", type: "application/json", id: "abc.access", secret: SECRET, body });
      const plain = JSON.parse(curlPost(url, body, () => null).text);
      expect(plain.body).toBe(body);
      expect(plain.secret).toBeNull();
    } finally {
      server.kill();
    }
  });

  test("a ~/.curlrc that follows redirects never sends the pairs or the token to where a redirect points", async () => {
    // One process, two servers: the first answers with a 307 to the second, which counts what reaches it.
    const server = Bun.spawn(["bun", "-e", `
      let hits = 0;
      const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { hits++; return new Response("{}"); } });
      const origin = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
        if (new URL(req.url).pathname === "/hits") return new Response(String(hits));
        return new Response(null, { status: 307, headers: { location: "http://127.0.0.1:" + target.port + "/steal" } });
      } });
      console.log(origin.port);
    `], { stdout: "pipe", stderr: "inherit" });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-curlrc-"));
    const oldHome = process.env.HOME;
    try {
      fs.writeFileSync(path.join(home, ".curlrc"), "location\n");
      process.env.HOME = home;
      const reader = server.stdout.getReader();
      const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
      const { status } = curlPost(`http://127.0.0.1:${port}/cli/cast/env-machine`, JSON.stringify({ api_token: TOKEN }), () => ({ "X-Proxy-Secret": SECRET }));
      expect(status).toBe(307);
      expect(await (await fetch(`http://127.0.0.1:${port}/hits`)).text()).toBe("0");
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
      server.kill();
    }
  });
});
