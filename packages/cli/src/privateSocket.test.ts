import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { listenPrivately } from "./privateSocket.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "private-socket-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test("the socket is this user's alone as soon as it exists, and the umask is left as it was", async () => {
  const before = process.umask();
  const server = net.createServer((s) => s.end("ok"));
  const at = path.join(dir, "s");
  const up = listenPrivately(server, at);
  expect(process.umask()).toBe(before);
  if (fs.existsSync(at)) expect(fs.statSync(at).mode & 0o777).toBe(0o600);
  await up;
  expect(fs.statSync(at).mode & 0o777).toBe(0o600);
  const answer = await new Promise<string>((resolve) => net.connect(at).on("data", (d) => resolve(String(d))));
  expect(answer).toBe("ok");
  server.close();
});

test("a path that cannot be bound rejects", async () => {
  await expect(listenPrivately(net.createServer(), path.join(dir, "missing", "s"))).rejects.toThrow();
});
