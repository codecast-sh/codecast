// A ring carries the stamp of the server that sent it. The app is bound to one
// server, so a ring from another is ended before ringLive or the answer touch a
// server, naming the server; a ring from this one (matched on the stamp it
// reported) or from an older server (no stamp) is answered as before.
// The fixture runs in its own process: it mocks react-native and the bridge.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { withStamp } from "../serverList";
import { callServerVerdict, foreignCallNotice } from "./callServer";

const DEFAULT = "https://convex.codecast.sh";
const A = "https://a.example.com";
const list = {
  defaultNs: "default",
  defaultStamp: "convex.codecast.sh",
  servers: [
    { url: A, webOrigin: null, ns: "a", stamp: "internal.a.test" },
    { url: "https://b.example.com", webOrigin: null, ns: "b", stamp: "internal.b.test" },
    { url: "https://c.example.com", webOrigin: null, ns: "c" },
  ],
};

test("a call is this server's, another known server's, or nobody's", () => {
  expect(callServerVerdict("internal.a.test", list, DEFAULT, A)).toEqual({ kind: "here" });
  expect(callServerVerdict(undefined, list, DEFAULT, A)).toEqual({ kind: "here" });
  expect(callServerVerdict("internal.b.test", list, DEFAULT, A)).toEqual({ kind: "foreign", host: "b.example.com" });
  expect(callServerVerdict("convex.codecast.sh", list, DEFAULT, A)).toEqual({ kind: "foreign", host: "convex.codecast.sh" });
  expect(foreignCallNotice("b.example.com")).toBe("Call from b.example.com. Switch to that server to answer");
});

test("a stamp no server owns waits for the servers that have not reported, and only then is foreign", () => {
  // C never reported a stamp: the ring may be its own.
  expect(callServerVerdict("who.example.org", list, DEFAULT, A)).toEqual({ kind: "unverified", host: "who.example.org" });
  const reported = { ...list, servers: list.servers.map((s) => ({ ...s, stamp: s.stamp ?? "internal.c.test" })) };
  expect(callServerVerdict("who.example.org", reported, DEFAULT, A)).toEqual({ kind: "foreign", host: "who.example.org" });
});

test("a ring whose stamp two servers go by is ended as foreign, never answered here", () => {
  const twin = { ...list, servers: [
    { url: A, webOrigin: null, ns: "a", stamp: "127.0.0.1:3210" },
    { url: "https://b.example.com", webOrigin: null, ns: "b", stamp: "127.0.0.1:3210" },
  ] };
  expect(callServerVerdict("127.0.0.1:3210", twin, DEFAULT, A)).toEqual({ kind: "foreign", host: "127.0.0.1:3210" });
  // An added server that holds the build's own stamp does not make codecast.sh's ring its own.
  const spoof = { ...list, servers: [{ url: A, webOrigin: null, ns: "a", stamp: "convex.codecast.sh" }] };
  expect(callServerVerdict("convex.codecast.sh", spoof, DEFAULT, A)).toEqual({ kind: "foreign", host: "convex.codecast.sh" });
  // ...and one that reports it now is refused it, so codecast.sh's ring is foreign here as well.
  const refused = withStamp({ defaultNs: "default", defaultStamp: "convex.codecast.sh", servers: [{ url: A, webOrigin: null, ns: "a" }] }, A, "convex.codecast.sh", DEFAULT);
  expect(callServerVerdict("convex.codecast.sh", refused, DEFAULT, A)).toEqual({ kind: "foreign", host: "convex.codecast.sh" });
});

test("the bridge ends another server's ring before any server hears of it", async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./fixtures/callKitServer.mjs", import.meta.url))], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)), stdout: "pipe", stderr: "pipe", timeout: 60_000,
  });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ status, output: stdout + stderr }).toMatchObject({ status: 0 });
}, 65_000);
