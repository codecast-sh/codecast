// Reports interface localization progress by directory (excluding app/(marketing)).
//
//   bun scripts/i18n-coverage.ts
//   bun scripts/i18n-coverage.ts components/sidebar
//   bun scripts/i18n-coverage.ts --missing components/settings

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getCatalog } from "@codecast/shared/i18n";

const WEB = path.resolve(import.meta.dir, "..");
const SKIP = new Set(["node_modules", "__tests__", "__fixtures__", "fixtures"]);
const ATTR = /\b(?:placeholder|title|alt|aria-label|aria-description|label|description|tooltip|hint|subtitle)\s*=\s*(?:"([^"\n]*[A-Za-z]{2,}[^"\n]*)"|\{["']([^"'\n]*[A-Za-z]{2,}[^"'\n]*)["']\})/g;
const TEXT = />([^<>{}`\n]*[A-Za-z]{2,}[^<>{}`\n]*)</g;
const T_CALL = /\b(?:t|tActive)\(\s*(?:"([^"\\\n]+)"|'([^'\\\n]+)')/g;
const NOT_COPY = /^(?:true|false|null|undefined|[A-Z]{1,3}|[-–—+×•·|:/.,%#\d\s]+)$/;

type Area = { files: number; wrapped: number; raw: number; missing: Map<string, number> };

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith(".tsx") && !/\.(test|mount|stories)\.tsx$/.test(name)) out.push(full);
  }
  return out;
}

function areaOf(file: string): string {
  const parts = path.relative(WEB, file).split(path.sep);
  return parts.length > 2 ? parts.slice(0, -1).join("/") : parts.join("/");
}

const rawArgs = process.argv.slice(2);
const listMissing = rawArgs.includes("--missing");
const filters = rawArgs.filter((a) => a !== "--missing").map((a) => a.replace(/\/$/, ""));
const catalog = getCatalog("zh-CN");
const areas = new Map<string, Area>();

for (const file of walk(path.join(WEB, "components")).concat(walk(path.join(WEB, "app")))) {
  const area = areaOf(file).replace(/\\/g, "/");
  if (area.startsWith("app/(")) continue;
  if (filters.length && !filters.some((f) => area.includes(f))) continue;
  const source = readFileSync(file, "utf8");
  const entry = areas.get(area) ?? { files: 0, wrapped: 0, raw: 0, missing: new Map() };
  entry.files += 1;

  for (const m of source.matchAll(T_CALL)) {
    const key = m[1] ?? m[2] ?? "";
    if (key && Object.prototype.hasOwnProperty.call(catalog, key)) entry.wrapped += 1;
    else if (key) entry.missing.set(`t("${key}")`, (entry.missing.get(`t("${key}")`) ?? 0) + 1);
  }

  for (const m of source.matchAll(TEXT)) {
    const text = m[1].replace(/\s+/g, " ").trim();
    if (!NOT_COPY.test(text)) {
      entry.raw += 1;
      entry.missing.set(text, (entry.missing.get(text) ?? 0) + 1);
    }
  }
  for (const m of source.matchAll(ATTR)) {
    const text = (m[1] ?? m[2] ?? "").replace(/\s+/g, " ").trim();
    if (text) {
      entry.raw += 1;
      entry.missing.set(text, (entry.missing.get(text) ?? 0) + 1);
    }
  }
  areas.set(area, entry);
}

let files = 0;
let wrapped = 0;
let raw = 0;
const rows = [...areas].sort((a, b) => (b[1].wrapped + b[1].raw) - (a[1].wrapped + a[1].raw));
console.log("wrapped     raw  files   pct  directory");
for (const [area, e] of rows) {
  files += e.files;
  wrapped += e.wrapped;
  raw += e.raw;
  const total = e.wrapped + e.raw;
  if (total === 0) continue;
  const pct = `${Math.round((100 * e.wrapped) / total)}%`.padStart(4);
  console.log(`${String(e.wrapped).padStart(7)}  ${String(e.raw).padStart(6)}  ${String(e.files).padStart(5)}  ${pct}  ${area}`);
  if (listMissing && e.missing.size) {
    for (const [text] of [...e.missing].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
      console.log(`                                ${text}`);
    }
  }
}
const grandTotal = wrapped + raw;
console.log("───────  ──────  ─────  ────");
console.log(`${String(wrapped).padStart(7)}  ${String(raw).padStart(6)}  ${String(files).padStart(5)}  ${String(grandTotal ? Math.round((100 * wrapped) / grandTotal) : 0).padStart(3)}%  total (catalog keys: ${Object.keys(catalog).length})`);
