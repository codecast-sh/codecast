import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// A published page runs on its own origin and cannot see the app's sign-in.
// Opened at a bare /a/<slug>, it treats a signed-in reader, its own owner
// included, as a stranger: their comments post as "anonymous", show unread to
// them, and never reach the page's agent (ct-112306). An in-app link to a page
// goes through pageOpenUrl (lib/publishedPageUrls), which signs the reader in
// on the way. A source scan sees two forms of the bare address: a literal
// /a/<slug> anywhere, and a page row's server-sent `url` in the files that
// render page rows. A page address held in some other field (a decision's
// evidence link, say) is a runtime value no scan can tell from any other URL.
const ROOT = join(import.meta.dir, "..", "..");
// Files that draw a page row (artifacts.listForWeb's `a`) and so hold its
// bare `a.url`: it may be copied or forwarded, never opened.
const PAGE_ROW_FILES = ["components/artifacts/ArtifactCard.tsx"];
const OPENS_ROW_URL = /href=\{\s*a\.url\s*\}|window\.open\(\s*a\.url\b/;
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

  test("a page row's own url is never what a gallery card opens", () => {
    const offenders: string[] = [];
    for (const rel of PAGE_ROW_FILES) {
      readFileSync(join(ROOT, rel), "utf8").split("\n").forEach((line, i) => {
        if (OPENS_ROW_URL.test(line)) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
