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

/**
 * Whether this machine is kept for its records, or may be: the last answer about its own reservation (`dir`/own-reservation.json)
 * read by the rule of workspace/ownReservation.ts readOwnReservation, where one never read counts as kept. The answer must
 * name this machine, whose id is the one .device_binding.json binds to this hardware (remote/device.ts); with no such
 * binding the machine cannot be told, so it counts as kept too. It ships like runnerHeld above.
 */
export function runnerReserved(c: { fs: typeof import("node:fs"); path: typeof import("node:path"); platform: string; dir: string; sh: (cmd: string, argv: string[]) => { out: string } }): boolean {
  const { fs, path, platform, dir, sh } = c;
  const read = (file: string): string => { try { return fs.readFileSync(file, "utf-8").trim(); } catch { return ""; } };
  try {
    const hardware = platform === "darwin"
      ? (/"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]+)"/.exec(sh("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).out)?.[1] ?? "").toUpperCase()
      : read("/etc/machine-id") || read("/var/lib/dbus/machine-id");
    const bound = JSON.parse(read(path.join(dir, ".device_binding.json")));
    const own = JSON.parse(read(path.join(dir, "own-reservation.json")));
    if (typeof bound?.id !== "string" || !bound.id || typeof bound.hw !== "string" || !bound.hw || (hardware && bound.hw !== hardware)) return true;
    if (own?.device_id !== bound.id || typeof own.read_at !== "number") return true;
    if (own.reserved_for !== null && typeof own.reserved_for !== "string") return true;
    return /^records/i.test((own.reserved_for ?? "").trim());
  } catch {
    return true;
  }
}
