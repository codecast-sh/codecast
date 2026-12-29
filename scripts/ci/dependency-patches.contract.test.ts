import { describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// @ts-expect-error plain node script, no types
import { replaceFile } from "../../patches/convexAuthFiles.mjs";

const PATCHES = join(import.meta.dir, "../../patches");
const inTemp = (run: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "dependency-patches-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

describe("a dependency patch changes only the checkout it runs in", () => {
  test("a second name of a patched file keeps its content, through the whole postinstall script", () => {
    inTemp((dir) => {
      const upstream: Record<string, string> = {
        "src/server/oauth/callback.ts": "validate(\n  new URLSearchParams(params),\n);\n",
        "dist/server/oauth/callback.js": "validate(as, new URLSearchParams(params), state);\n",
        "src/server/implementation/refreshTokens.ts": "export const REFRESH_TOKEN_REUSE_WINDOW_MS = 10 * 1000; // 10 seconds\n",
        "dist/server/implementation/refreshTokens.js": "export const REFRESH_TOKEN_REUSE_WINDOW_MS = 10 * 1000; // 10 seconds\n",
        "dist/server/cookies.js": "const o = {\n    secure: true,\n    partitioned: true,\n};\n",
      };
      const installed = join(dir, "node_modules/@convex-dev/auth");
      for (const [rel, text] of Object.entries(upstream)) {
        for (const root of [join(dir, "elsewhere"), installed]) mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(dir, "elsewhere", rel), text);
        linkSync(join(dir, "elsewhere", rel), join(installed, rel));
      }
      const run = () => Bun.spawnSync(["bash", join(PATCHES, "convex-auth-iss-fix.sh")], { cwd: dir, env: process.env });
      const first = run();
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      const patched = Object.keys(upstream).map((rel) => readFileSync(join(installed, rel), "utf8"));
      Object.entries(upstream).forEach(([rel, text], i) => {
        expect(patched[i], rel).not.toBe(text);
        expect(readFileSync(join(dir, "elsewhere", rel), "utf8"), rel).toBe(text);
        expect(readdirSync(dirname(join(installed, rel))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      });
      // Run again over what it patched, it changes nothing.
      expect(run().stdout.toString()).toBe("");
      expect(Object.keys(upstream).map((rel) => readFileSync(join(installed, rel), "utf8"))).toEqual(patched);
    });
  }, 30_000);

  test("the replaced file keeps its mode, and a symlink to it stays a symlink", () => {
    inTemp((dir) => {
      writeFileSync(join(dir, "real"), "old");
      chmodSync(join(dir, "real"), 0o755);
      symlinkSync("real", join(dir, "link"));
      replaceFile(join(dir, "link"), "new");
      expect(readFileSync(join(dir, "real"), "utf8")).toBe("new");
      expect(statSync(join(dir, "real")).mode & 0o777).toBe(0o755);
      expect(readdirSync(dir, { withFileTypes: true }).find((e) => e.name === "link")!.isSymbolicLink()).toBe(true);
    });
  });

  test("no patch script writes files itself: the shared helper does", () => {
    for (const name of readdirSync(PATCHES).filter((f) => /\.(mjs|js|ts|sh)$/.test(f) && f !== "convexAuthFiles.mjs")) {
      expect(readFileSync(join(PATCHES, name), "utf8"), name).not.toMatch(/writeFile|appendFile|createWriteStream|Bun\.write|sed -i/);
    }
  });
});
