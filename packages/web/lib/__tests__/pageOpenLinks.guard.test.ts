import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// A published page runs on its own origin and cannot see the app's sign-in.
// Opened at a bare /a/<slug>, it treats a signed-in reader, its own owner
// included, as a stranger: their comments post as "anonymous", show unread to
// them, and never reach the page's agent (ct-112306). Every in-app link to a
// page goes through pageOpenUrl (lib/publishedPageUrls), which signs the
// reader in on the way. This fails on a link that hands out the bare address.
const ROOT = join(import.meta.dir, "..", "..");
const DIRS = ["components", "app"];
// Public pages a signed-out reader lands on, and the relay itself.
const SKIP = [/^app\/\(marketing\)\//, /^app\/artifacts\/auth\//];
const BARE = /href=\{\s*`\/a\/\$\{|href=\{?\s*["']\/a\/|window\.open\(\s*`\/a\/\$\{/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("in-app links to a published page", () => {
  test("go through pageOpenUrl, never a bare /a/<slug>", () => {
    const offenders: string[] = [];
    for (const dir of DIRS) {
      for (const file of files(join(ROOT, dir))) {
        const rel = relative(ROOT, file);
        if (SKIP.some((re) => re.test(rel))) continue;
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
          // PublishedPagePill takes the page's address and opens it through pageOpenUrl itself.
          if (BARE.test(line) && !line.includes("<PublishedPagePill")) offenders.push(`${rel}:${i + 1}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
