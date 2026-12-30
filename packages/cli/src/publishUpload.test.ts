import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadMediaFile } from "./publishUpload";

test("overlapping publishers create once and the loser rechecks before reuse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "media-"));
  const file = join(dir, "song.mp3");
  writeFileSync(file, "sample");
  let signs = 0;
  let writes = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const conditions: (string | null)[] = [];
  const asked: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL("/media/song.mp3", req.url).href;
      if (req.method === "POST") {
        asked.push((await req.json()).create_only);
        if (++signs === 2) release();
        await both;
        return Response.json(writes ? { url, exists: true } : { url, exists: false, upload_url: url });
      }
      conditions.push(req.headers.get("if-none-match"));
      await req.arrayBuffer();
      if (writes && req.headers.get("if-none-match") === "*") return new Response(null, { status: 412 });
      writes++;
      return new Response(null);
    },
  });
  try {
    const deps = { getCliEndpoint: () => ({ siteUrl: server.url.origin, apiToken: "test" }), detectCurrentSessionId: () => null };
    const upload = () => uploadMediaFile(deps, file, "song.mp3");
    const results = await Promise.all([upload(), upload()]);
    expect(conditions).toEqual(["*", "*"]);
    expect(asked).toEqual([true, true, true]);
    expect(writes).toBe(1);
    expect(signs).toBe(3);
    expect(results.map(r => r.existed).sort()).toEqual([false, true]);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
