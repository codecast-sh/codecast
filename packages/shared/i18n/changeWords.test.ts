// Every word a change is said in has a Chinese answer: where it stands, and what its screens on web and phone say. A
// screen that gains a sentence gains its answer in catalogs/zh-CN/changes.ts, or in the domain that already owns it.
// Run: cd packages/shared && bun test ./i18n/changeWords.test.ts
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { STAGE_LABEL, STAGE_STANDS, UNREAD_LINE } from "../changeLifecycle";
import { getCatalog, translate } from "./index";

const PACKAGES = join(import.meta.dir, "../..");
const catalog = getCatalog("zh-CN");
const unanswered = (said: Iterable<string>) => [...new Set(said)].filter((s) => !(s in catalog)).sort();
const read = (path: string) => readFileSync(join(PACKAGES, path), "utf8");
/** The quoted strings a pattern's first group finds, unescaped. */
const quoted = (source: string, at: RegExp) => [...source.matchAll(at)].map((m) => m[1]!.slice(1, -1).replace(/\\(.)/g, "$1"));
const STRING = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;

test("each stage, and each place a change can stand, is answered", () => {
  const lifecycle = read("shared/changeLifecycle/lifecycle.ts");
  const nows = [...quoted(lifecycle, new RegExp(`\\bword: (${STRING})`, "g")), ...quoted(lifecycle, new RegExp(`\\bresult\\([^,()]+, "\\w+", (${STRING})`, "g"))];
  // What the pattern reads is still how the file is written.
  expect(nows).toEqual(expect.arrayContaining(["checking", "landing", "ready to land", "live"]));
  expect(unanswered([...nows, ...Object.values(STAGE_LABEL), ...Object.values(STAGE_STANDS), ...Object.values(UNREAD_LINE)])).toEqual([]);
  expect(unanswered(["waits for approval", "asks a person", "someone's call", "with a person", "stopped by someone"])).toEqual([]);
});

const SCREENS = [
  "web/components/changes", "web/components/consequential/changeLedgers.ts", "web/lib/changes", "web/lib/prMerge.ts", "web/app/share/change",
  "mobile/components/changes", "mobile/components/pr", "mobile/lib/changeScreen.ts", "mobile/app/changes.tsx", "mobile/app/change",
];
const sources = (path: string): string[] =>
  statSync(join(PACKAGES, path)).isDirectory() ? readdirSync(join(PACKAGES, path)).flatMap((name) => sources(join(path, name))) : /\.tsx?$/.test(path) && !/test|fixtures|catalogue/.test(path) ? [path] : [];

test("each sentence the change screens say is answered", () => {
  const files = SCREENS.flatMap(sources);
  expect(files.length).toBeGreaterThan(30);
  const missing = files.flatMap((f) => unanswered(quoted(read(f), new RegExp(`\\b(?:t|tActive)\\((${STRING})`, "g"))).map((s) => `${f}: ${s}`));
  expect(missing).toEqual([]);
});

test("a count and a name keep their place", () => {
  expect(translate("zh-CN", "{count, plural, one {Show # more change} other {Show # more changes}}", { count: 12 })).toBe("再显示 12 个变更");
  expect(translate("zh-CN", "#{number} is not merged", { number: 12 })).toBe("#12 未合并");
});
