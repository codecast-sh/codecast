// How a `[setup.starter]` path is written and compared. Pure, so the manifest
// parser and every list that must leave these paths out share one spelling.

/** A repo-relative path with `./`, doubled and trailing slashes taken out; throws for anything that leaves the repository. */
export function normalizeStarterPath(raw: string): string {
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  const rel = parts.join("/");
  if (
    !rel ||
    raw.startsWith("/") ||
    /[\\:\x00-\x1f\x7f]/.test(raw) ||
    parts.some((part) => part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new Error(`not a path inside the repository: ${JSON.stringify(raw)}`);
  }
  return rel;
}

/** The key two spellings of one path share: normalised, and without case on macOS, which opens a file under any case of its name. */
export function starterCompareKey(raw: string, platform: NodeJS.Platform = process.platform): string {
  let rel: string;
  try { rel = normalizeStarterPath(raw); } catch { rel = raw; }
  rel = rel.normalize("NFC");
  return platform === "darwin" ? rel.toLowerCase() : rel;
}

/** Whether `rel` is `folder` or lies under it, compared as starterCompareKey does. */
export function isUnderPath(rel: string, folder: string, platform: NodeJS.Platform = process.platform): boolean {
  const r = starterCompareKey(rel, platform);
  const f = starterCompareKey(folder, platform);
  return r === f || r.startsWith(`${f}/`);
}
