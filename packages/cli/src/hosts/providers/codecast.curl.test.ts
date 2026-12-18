import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileHeaderSource, headersForUrl, installAccessHeaders } from "../../accessHeadersNet.js";
import { ACCESS_HEADERS_FILE, serializeAccessHeaders } from "../../accessHeadersStore.js";
import { curlPost } from "./codecast.js";

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const SERVER = "https://convex.example.com";

// A curl stand-in that records its argv and the header file it was handed
// (while the file still exists), then answers the way `-w` asks for.
const FAKE_CURL = `#!/bin/sh
out="$FAKE_CURL_OUT"
printf '%s\\n' "$@" > "$out/argv"
cat > "$out/stdin"
while [ $# -gt 0 ]; do
  if [ "$1" = "-H" ]; then
    case "$2" in @*) f="\${2#@}"; cp "$f" "$out/header-file"; ls -ld "$f" "$(dirname "$f")" > "$out/modes";; esac
  fi
  shift
done
printf '{"ok":true}\\n200'
`;

describe.skipIf(process.platform === "win32")("curlPost behind an access proxy", () => {
  let dir: string;
  let bin: string;
  let out: string;
  let oldPath: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-curl-"));
    bin = path.join(dir, "bin");
    out = path.join(dir, "out");
    fs.mkdirSync(bin);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.FAKE_CURL_OUT = out;
  });
  afterEach(() => {
    process.env.PATH = oldPath;
    delete process.env.FAKE_CURL_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const store = (origin: string) => fs.writeFileSync(path.join(dir, ACCESS_HEADERS_FILE), serializeAccessHeaders(new Map([[origin, [{ name: "X-Proxy-Secret", value: SECRET }]]])), { mode: 0o600 });
  const lookup = () => { const source = fileHeaderSource(path.join(dir, ACCESS_HEADERS_FILE)); return (url: string) => headersForUrl(url, source); };
  const read = (name: string) => fs.readFileSync(path.join(out, name), "utf-8");

  test("the pairs for the server's origin go in a private temp file that is gone afterwards, never in argv", () => {
    store(SERVER);
    expect(curlPost(`${SERVER}/cli/cast/env-machine`, "{}", lookup())).toEqual({ status: 200, text: '{"ok":true}' });
    expect(read("argv")).not.toContain(SECRET);
    expect(read("argv")).toMatch(/^-H\n@.+\/headers$/m);
    expect(read("header-file")).toBe(`X-Proxy-Secret: ${SECRET}\n`);
    expect(read("modes")).toMatch(/^-rw-------/m);
    const file = read("argv").split("\n").find((l) => l.startsWith("@/"))!.slice(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  test("the process-wide install is what the provider reads when nothing is passed", () => {
    store(SERVER);
    const { fetch: realFetch, WebSocket: realSocket } = globalThis;
    try {
      expect(installAccessHeaders({ configDir: dir })).toBe(true);
      curlPost(`${SERVER}/x`, "{}");
      expect(read("header-file")).toBe(`X-Proxy-Secret: ${SECRET}\n`);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
      delete (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")];
    }
  });

  test("another origin, or no file, sends nothing extra", () => {
    store("https://other.example.com");
    curlPost(`${SERVER}/x`, "{}", lookup());
    expect(read("argv")).not.toMatch(/^@\//m);
    expect(fs.existsSync(path.join(out, "header-file"))).toBe(false);
    fs.rmSync(path.join(dir, ACCESS_HEADERS_FILE));
    curlPost(`${SERVER}/x`, "{}", lookup());
    expect(fs.existsSync(path.join(out, "header-file"))).toBe(false);
  });

  test("a failed curl still removes the file and does not print the value", () => {
    store(SERVER);
    fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$@" > "$FAKE_CURL_OUT/argv"\necho "curl: (7) Failed to connect" >&2\nexit 7\n`, { mode: 0o755 });
    let message = "";
    try { curlPost(`${SERVER}/x`, "{}", lookup()); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("Failed to connect");
    expect(message).not.toContain(SECRET);
    const file = read("argv").split("\n").find((l) => l.startsWith("@/"))!.slice(1);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });
});
