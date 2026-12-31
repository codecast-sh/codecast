// r2-put.ts against a local server that fails its first calls, as R2 did for a GitHub runner on Dec 31.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: Array<() => void> = [];
afterEach(() => { for (const undo of made.splice(0)) undo(); });

/** R2 with `failures` broken PUTs before it takes one. `held` is the size of an object already there. */
async function run(o: { failures: number; held?: number; ifAbsent?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "r2-put-"));
  const file = join(dir, "bin");
  writeFileSync(file, "signed");
  let puts = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.method === "HEAD") return o.held === undefined ? new Response(null, { status: 404 }) : new Response(null, { headers: { "content-length": String(o.held), etag: '"x"' } });
      return ++puts <= o.failures ? new Response("no", { status: 400 }) : new Response(null, { headers: { etag: '"x"' } });
    },
  });
  made.push(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "r2-put.ts"), "bucket", `a/bin=${file}`, ...(o.ifAbsent ? ["--if-absent"] : [])], {
    env: { ...process.env, R2_ENDPOINT: `http://localhost:${server.port}`, AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key", R2_PUT_WAITS_MS: "1,1,1" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, puts };
}

test("an upload that breaks is tried again", async () => {
  const r = await run({ failures: 2 });
  expect(r).toMatchObject({ code: 0, puts: 3 });
  expect(r.out).toContain("uploaded a/bin (6 bytes");
  expect(r.err).toContain("trying again in");
});

test("one that never goes through fails after four tries, naming the object", async () => {
  const r = await run({ failures: 99 });
  expect(r).toMatchObject({ code: 1, puts: 4 });
  expect(r.err.trim().split("\n").at(-1)).toStartWith("a/bin: ");
});

test("an object there with another size is refused at once, and one of the same size is left", async () => {
  const other = await run({ failures: 0, held: 5, ifAbsent: true });
  expect(other).toMatchObject({ code: 1, puts: 0 });
  expect(other.err).toContain("a/bin: already exists with 5 bytes, expected 6");
  expect(other.err).not.toContain("trying again");
  expect(await run({ failures: 0, held: 6, ifAbsent: true })).toMatchObject({ code: 0, puts: 0 });
});
