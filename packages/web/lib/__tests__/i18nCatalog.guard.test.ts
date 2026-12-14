import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getCatalog } from "@codecast/shared/i18n";

// I18N CALL GUARD.
//
// Every literal `t("…")` / `tActive("…")` in a file that uses the interface
// language hooks must name a sentence the zh-CN catalog answers. A call whose
// sentence has no answer shows English to a person who chose Chinese, and
// nothing else fails: the key is a string, not an identifier. This catches the
// typo, the reworded source and the forgotten catalog entry before they ship.
// (The catalog's own answers are checked by packages/shared/i18n/i18n.test.ts.)

const REPO = path.resolve(import.meta.dir, "..", "..", "..", "..");
const SKIP = new Set(["node_modules", ".git", ".codecast", "dist", "_generated", "__tests__", "__fixtures__", "fixtures"]);
const ROOTS = [
  "packages/web/app",
  "packages/web/components",
  "packages/web/hooks",
  "packages/web/lib",
  "packages/mobile/app",
  "packages/mobile/components",
];
// `t(` or `tActive(` starting an expression, followed by a plain string literal.
const CALL = /(?<![\w$.])(?:t|tActive)\(\s*(?:"((?:[^"\\\n]|\\.)+)"|'((?:[^'\\\n]|\\.)+)')/g;
const USES_I18N = /hooks\/useI18n|@codecast\/shared\/i18n/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec|mount|guard|stories)\.(ts|tsx)$/.test(name) && !/\.[cm]?[jt]s\.d$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("i18n calls", () => {
  test("every literal t(…) in web and mobile source has a zh-CN answer", () => {
    const catalog = getCatalog("zh-CN");
    const missing: string[] = [];
    for (const root of ROOTS) {
      for (const file of walk(path.join(REPO, root))) {
        const source = readFileSync(file, "utf8");
        if (!USES_I18N.test(source)) continue;
        for (const m of source.matchAll(CALL)) {
          const key = (m[1] ?? m[2] ?? "").replace(/\\(["'\\])/g, "$1");
          if (key && !Object.prototype.hasOwnProperty.call(catalog, key)) {
            missing.push(`${path.relative(REPO, file)}: ${JSON.stringify(key)}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
