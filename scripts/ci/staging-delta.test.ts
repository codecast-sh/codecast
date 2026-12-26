import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../packages/cli/scripts/staging-delta.ts");
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

// Every release depends on this, so CI fails rather than skips when zstd is missing.
describe.skipIf(!process.env.CI && !Bun.which("zstd"))("staging the darwin binaries", () => {
  test("a release goes whole without a base, then as a delta that rebuilds exactly", async () => {
    const root = mkdtempSync(join(tmpdir(), "staging-delta-"));
    const published: Record<string, Uint8Array<ArrayBuffer> | string> = {};
    const server = Bun.serve({ port: 0, fetch: (r) => {
      const body = published[new URL(r.url).pathname];
      return body ? new Response(body) : new Response("", { status: 404 });
    } });
    const url = `http://localhost:${server.port}`;
    const run = async (...args: string[]) => {
      const child = Bun.spawn(["bun", script, ...args], {
        cwd: root,
        env: { ...process.env, CODECAST_PUBLIC_URL: url, CODECAST_DARWIN_BASE_DIR: join(root, "kept") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, out };
    };
    try {
      const binary = join(root, "codecast-darwin-arm64");
      const first = crypto.getRandomValues(new Uint8Array(65536));
      writeFileSync(binary, first);
      const whole = await run("pack", "codecast-darwin-arm64");
      expect(whole.code).toBe(0);
      expect(whole.out).toContain("whole,");

      published["/cli/releases/v1/codecast-darwin-arm64"] = first;
      published["/latest.json"] = JSON.stringify({ binaries: { "darwin-arm64": { url: `${url}/cli/releases/v1/codecast-darwin-arm64`, sha256: sha(first) } } });
      const second = Buffer.concat([first, Buffer.from("one more line")]);
      writeFileSync(binary, second);
      const delta = await run("pack", "codecast-darwin-arm64");
      expect(delta.out).toContain("delta against");
      expect(Bun.file(`${binary}.zst`).size).toBeLessThan(4096);

      expect((await run("unpack", `${binary}.zst`, "rebuilt")).code).toBe(0);
      expect(sha(readFileSync(join(root, "rebuilt")))).toBe(sha(second));

      // Cuts that upload and never publish must not evict the base latest.json still names.
      for (let cut = 0; cut < 5; cut++) {
        writeFileSync(binary, Buffer.concat([first, Buffer.from(`unpublished cut ${cut}`)]));
        expect((await run("pack", "codecast-darwin-arm64")).out).toContain("delta against");
      }
      writeFileSync(binary, second);
      await run("pack", "codecast-darwin-arm64");

      published["/cli/releases/v1/codecast-darwin-arm64"] = "other bytes";
      expect((await run("unpack", `${binary}.zst`, "refused")).code).not.toBe(0);
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
