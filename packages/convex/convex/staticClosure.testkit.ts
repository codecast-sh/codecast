import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The files a module loads statically: relative and @codecast/shared imports,
// type-only imports and import() excluded. The runtime instantiates this whole
// set on every call into the module, behind one module-cache lock, so its size
// is the cost each call pays (ct-112010, ct-113167).
const PKGS = resolve(import.meta.dir, "../..");
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/g;

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@codecast/shared/")) base = join(PKGS, "shared", spec.slice("@codecast/shared/".length));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null;
  for (const c of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base]) if (existsSync(c) && /\.tsx?$/.test(c)) return c;
  return null;
}

export function staticClosure(entry: string): Set<string> {
  const seen = new Set([entry]);
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    for (const m of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      if (/import\s*\{\s*(?:type\s+\w+\s*(?:as\s+\w+)?\s*,?\s*)+\}/.test(m[0])) continue;
      const dep = resolveImport(file, m[1]);
      if (dep && !dep.includes("/_generated/") && !seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  return seen;
}
