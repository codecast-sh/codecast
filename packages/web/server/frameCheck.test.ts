import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { ASKS_AT_ONCE, ASKS_PER_CALLER, checkFraming, createFrameCheck, framingVerdict, headersAt, publicAddresses } from "./frameCheck";

const APP = "https://codecast.sh";
const v = (h: Record<string, string>, page = "https://example.com/x", app = APP) => framingVerdict(new Headers(h), page, app);

describe("framingVerdict", () => {
  test("no headers allows", () => expect(v({})).toBe("allows"));
  test("X-Frame-Options DENY refuses", () => expect(v({ "x-frame-options": "DENY" })).toBe("refuses"));
  test("SAMEORIGIN refuses another origin, allows its own", () => {
    expect(v({ "x-frame-options": "SAMEORIGIN" })).toBe("refuses");
    expect(v({ "x-frame-options": "sameorigin" }, "https://codecast.sh/a")).toBe("allows");
  });
  test("ALLOW-FROM is ignored", () => expect(v({ "x-frame-options": "ALLOW-FROM https://x.com" })).toBe("allows"));
  test("frame-ancestors overrides X-Frame-Options", () => {
    expect(v({ "x-frame-options": "DENY", "content-security-policy": "frame-ancestors *" })).toBe("allows");
    expect(v({ "content-security-policy": "default-src 'self'; frame-ancestors 'none'" })).toBe("refuses");
    expect(v({ "content-security-policy": "frame-ancestors 'self'" })).toBe("refuses");
  });
  test("host sources", () => {
    expect(v({ "content-security-policy": "frame-ancestors https://*.codecast.sh" }, undefined, "https://local.codecast.sh")).toBe("allows");
    expect(v({ "content-security-policy": "frame-ancestors https://*.codecast.sh" })).toBe("refuses");
    expect(v({ "content-security-policy": "frame-ancestors codecast.sh" })).toBe("allows");
    expect(v({ "content-security-policy": "frame-ancestors https:" })).toBe("allows");
  });
  test("every policy must allow", () => {
    expect(v({ "content-security-policy": "frame-ancestors *, frame-ancestors 'none'" })).toBe("refuses");
  });
  test("a policy without frame-ancestors does not restrict", () => {
    expect(v({ "content-security-policy": "script-src 'self'" })).toBe("allows");
  });
});

describe("only public addresses are asked", () => {
  const at = (url: string, addrs: string[] = []) => publicAddresses(new URL(url), async () => addrs);

  test("an address inside a network is refused in every spelling", async () => {
    for (const host of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[64:ff9b::a00:1]", "[2002:7f00:1::]", "[fe90::1]", "[fd00::1]", "2130706433", "localhost", "postgres"]) {
      expect([host, await at(`http://${host}/`, ["127.0.0.1"])]).toEqual([host, null]);
    }
  });

  test("a name is refused when any of its addresses is internal", async () => {
    expect(await at("https://example.com/", ["93.184.216.34", "::ffff:10.0.0.1"])).toBeNull();
    expect(await at("https://example.com/", [])).toBeNull();
    expect(await at("https://example.com/", ["93.184.216.34"])).toEqual(["93.184.216.34"]);
    expect(await at("https://example.com/", ["2606:2800:220:1::1", "93.184.216.34"])).toEqual(["93.184.216.34", "2606:2800:220:1::1"]);
  });

  test("a local server receives no request", async () => {
    let hits = 0;
    const server = createServer((_q, r) => { hits++; r.end(); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    try {
      for (const host of ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"]) expect(await checkFraming(`http://${host}:${port}/`, APP)).toBe("unknown");
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  });

  test("the request goes to the address that was checked and keeps the host name", async () => {
    let host = "";
    const server = createServer((q, r) => { host = q.headers.host ?? ""; r.setHeader("x-frame-options", "DENY"); r.end("body"); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await headersAt(new URL(`http://name.invalid:${port}/`), ["127.0.0.1"]);
      expect([res.status, res.headers.get("x-frame-options"), host]).toEqual([200, "DENY", `name.invalid:${port}`]);
    } finally {
      server.close();
    }
  });

  test("a server that switches protocols ends the request", async () => {
    const server = createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    try {
      const asked = headersAt(new URL(`http://name.invalid:${port}/`), ["127.0.0.1"]).then((r) => `answered ${r.status}`, () => "rejected");
      expect(await Promise.race([asked, Bun.sleep(3000).then(() => "pending")])).toBe("rejected");
    } finally {
      server.close();
    }
  });
});

describe("how much one caller may have asked", () => {
  const ask = (n: number) => new URLSearchParams({ u: `https://s${n}.example/`, o: APP });

  test("a caller past the limit gets unknown with no request, a held answer still answers, and others are not held up", async () => {
    let time = 0;
    let sent = 0;
    const answer = createFrameCheck(async () => (sent++, "allows"), () => time);
    for (let n = 0; n < ASKS_PER_CALLER; n++) expect((await answer(ask(n), "a")).verdict).toBe("allows");
    expect((await answer(ask(999), "a")).verdict).toBe("unknown");
    expect(sent).toBe(ASKS_PER_CALLER);
    expect((await answer(ask(0), "a")).verdict).toBe("allows");
    expect((await answer(ask(999), "b")).verdict).toBe("allows");
    time += 10 * 60_000;
    expect((await answer(ask(1000), "a")).verdict).toBe("allows");
  });

  test("only so many sites are asked at once", async () => {
    let release = () => {};
    const gate = new Promise<void>((ok) => (release = ok));
    const answer = createFrameCheck(async () => (await gate, "allows"));
    const held = Array.from({ length: ASKS_AT_ONCE }, (_, n) => answer(ask(n), `c${n}`));
    expect((await answer(ask(500), "late")).verdict).toBe("unknown");
    release();
    expect((await Promise.all(held)).every((r) => r.verdict === "allows")).toBe(true);
    expect((await answer(ask(500), "late")).verdict).toBe("allows");
  });
});
