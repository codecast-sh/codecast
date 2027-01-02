import * as path from "node:path";

const globCache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const compiled = new RegExp(`^${re}$`);
  globCache.set(glob, compiled);
  return compiled;
}

// A mirror build asks every pattern about every path it walks (tens of
// thousands per build, a build every few minutes), so each pattern is parsed
// once into its test.
const patternMatchers = new Map<string, (rel: string, isDir: boolean) => boolean>();

function patternMatcher(pattern: string): (rel: string, isDir: boolean) => boolean {
  let matcher = patternMatchers.get(pattern);
  if (matcher) return matcher;
  const glob = /[*?]/.test(pattern);
  if (glob && !pattern.includes("/")) {
    const re = globToRegExp(pattern);
    matcher = (rel, isDir) => !isDir && re.test(path.posix.basename(rel));
  } else {
    const base = pattern.replace(/\/\*\*$/, "");
    const prefix = `${base}/`;
    const re = glob ? globToRegExp(pattern) : null;
    matcher = (rel) => rel === base || rel.startsWith(prefix) || !!re && re.test(rel);
  }
  patternMatchers.set(pattern, matcher);
  return matcher;
}

export function matchesContextPattern(pattern: string, rel: string, isDir = false): boolean {
  return patternMatcher(pattern)(rel, isDir);
}
