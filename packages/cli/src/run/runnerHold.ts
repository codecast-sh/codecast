/**
 * Whether the host's never-touch list (workspace/treePolicy.ts) covers `root`, asked by the host runner before it clears
 * anything away. It ships as its own source like hostRunnerMain, so it restates heldReason's rule and references nothing
 * outside its body; runnerHold.test.ts holds the two to the same answers. A list it cannot read, or does not fully
 * know, holds everything.
 */
export function runnerHeld(c: { fs: typeof import("node:fs"); path: typeof import("node:path"); home: string; file: string }, root: string): boolean {
  const { fs, path, home, file } = c;
  let text: string;
  try { text = fs.readFileSync(file, "utf-8"); } catch (e) { return (e as { code?: string }).code !== "ENOENT"; }
  const known = (v: unknown, keys: string[]): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k));
  const real = (p: string): string[] => {
    const full = path.resolve(p);
    for (let at = full; ; at = path.dirname(at)) {
      try { return [full, path.join(fs.realpathSync(at), path.relative(at, full))]; } catch { if (at === path.dirname(at)) return [full]; }
    }
  };
  const within = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? dir : `${dir}/`);
  try {
    const raw: unknown = JSON.parse(text);
    if (!known(raw, ["archive", "hold"])) return true;
    const archive = raw.archive ?? {};
    const hold = raw.hold ?? {};
    if (!known(archive, ["on", "idle_days"]) || !known(hold, ["host", "paths"])) return true;
    if (archive.on !== undefined && typeof archive.on !== "boolean") return true;
    const days = archive.idle_days ?? 1;
    if (typeof days !== "number" || !(days >= 1)) return true;
    if ((hold.host ?? false) !== false) return true;
    const paths = hold.paths ?? [];
    if (!Array.isArray(paths)) return true;
    const at = real(root);
    // Every entry is read before any is judged: one bad entry makes the whole list unreadable.
    return paths.map((p: unknown) => {
      const entry = typeof p === "string" ? { path: p } : p;
      if (!known(entry, ["path", "reason"]) || typeof entry.path !== "string" || (entry.reason !== undefined && typeof entry.reason !== "string")) return true;
      const full = entry.path.replace(/^~(?=\/|$)/, home);
      return !path.isAbsolute(full) || real(full).some((held) => at.some((t) => within(t, held) || within(held, t)));
    }).some(Boolean);
  } catch {
    return true;
  }
}
