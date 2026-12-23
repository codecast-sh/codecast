// The checkouts a heartbeat reports as `git_plane`. The server finds a machine's checkout of a repository in this list
// (convex lib/runDevicePlace.ts, lib/linePlacement.ts), so a repository missing from it takes no placed run there. The
// sweep (gitPlane.ts) measures only checkouts with live sessions, and one repository's worktrees could fill the whole
// report (ct-117714: an idle Linux host reported 20 checkouts of one repository and not the other it held). So the report names one
// checkout of every repository first, its main checkout when it has one, a session in it or not; the busiest others
// fill what is left. A machine with more repositories than the cap reports the ones being worked in, then the ones git
// touched last.
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeGitOrigin } from "@codecast/shared/contracts";
import { GIT_PLANE_REPORT_CAP, gitTry, isRendezvousUrl, type RepoPlaneState } from "./gitPlane.js";

/** A repository's main checkout: `.git` is a folder there, where a worktree or a submodule has a file. */
export interface MainCheckout {
  root: string;
  /** Normalized, so credentials in a clone URL never leave with it. Absent when the origin is no real remote. */
  origin?: string;
  /** When git last wrote in its `.git` folder. */
  touched: number;
}

const SCAN_INTERVAL_MS = 60_000;

/** The checkout a worktree was made from, read from its `.git` file; null for anything else. */
async function mainOfWorktree(root: string): Promise<string | null> {
  const link = await fs.promises.readFile(path.join(root, ".git"), "utf-8").catch(() => "");
  return link.match(/^gitdir: (.+)\/\.git\/worktrees\/[^/]+\s*$/)?.[1] ?? null;
}

/** The report: `busy` is the sweep's rows, busiest first, and `mainOf` each busy worktree's main checkout. */
export function gitPlaneReport(busy: readonly RepoPlaneState[], mains: readonly MainCheckout[], mainOf: ReadonlyMap<string, string>, cap = GIT_PLANE_REPORT_CAP): RepoPlaneState[] {
  const isMain = new Set(mains.map((m) => m.root));
  const keyOf = (r: { root: string; origin?: string }) => (r.origin && normalizeGitOrigin(r.origin)) || r.root;
  const idleMains = new Map<string, MainCheckout[]>();
  const busyRoots = new Set(busy.map((r) => r.root));
  for (const m of mains) if (m.origin && !busyRoots.has(m.root)) idleMains.set(keyOf(m), [...(idleMains.get(keyOf(m)) ?? []), m]);
  // Of several clones nobody works in, always the same one: a repository's runs share a checkout.
  const idleMain = (key: string) => idleMains.get(key)?.reduce((a, b) => (a.root <= b.root ? a : b));

  const working = new Map<string, RepoPlaneState>();
  for (const key of new Set(busy.map(keyOf))) {
    const rows = busy.filter((r) => keyOf(r) === key);
    const main = rows.find((r) => isMain.has(r.root));
    // The main checkout of a worktree at work, else another clone of the repository.
    const idle = main ? undefined : idleMains.get(key)?.find((m) => rows.some((r) => mainOf.get(r.root) === m.root)) ?? idleMain(key);
    if (!idle) { working.set(key, main ?? rows[0]); continue; }
    // A worktree shares its main checkout's remote, so what its fetch found holds there too.
    const from = rows.find((r) => mainOf.get(r.root) === idle.root);
    working.set(key, {
      root: idle.root, origin: idle.origin, origin_ok: true,
      ...(from ? { fetch_ok: from.fetch_ok, fetched_at: from.fetched_at, needs_access: from.needs_access, identity: from.identity, error: from.error } : {}),
    });
  }
  const touched = (key: string) => Math.max(...idleMains.get(key)!.map((m) => m.touched));
  const heads = [...working.values()].slice(0, cap);
  const idle = [...idleMains.keys()].filter((key) => !working.has(key)).sort((a, b) => touched(b) - touched(a)).slice(0, cap - heads.length)
    .map((key) => idleMain(key)!)
    // By path, so an idle repository git touched does not rewrite the device's row.
    .sort((a, b) => (a.root < b.root ? -1 : 1))
    .map((m): RepoPlaneState => ({ root: m.root, origin: m.origin, origin_ok: true }));
  heads.push(...idle);
  const named = new Set(heads.map((r) => r.root));
  return [...heads, ...busy.filter((r) => !named.has(r.root))].slice(0, cap);
}

/** Keeps the machine's main checkouts read in the background, so a beat never waits on git. */
export class GitPlaneReporter {
  private mains: MainCheckout[] | null = null;
  private mainOf = new Map<string, string>();
  private scannedAt = 0;
  private scanning: Promise<void> | null = null;
  private origins = new Map<string, { mtimeMs: number; origin?: string }>();

  /**
   * The next beat's report. `swept` is the sweep's last answer, undefined before its first: a machine with live
   * sessions then says nothing, which leaves the server's row as it was, rather than a list without its busy checkouts.
   */
  next(swept: readonly RepoPlaneState[] | undefined, folders: readonly string[], sessionsLive: boolean, now = Date.now()): RepoPlaneState[] | undefined {
    if (now - this.scannedAt >= SCAN_INTERVAL_MS && !this.scanning) {
      this.scannedAt = now;
      this.scanning = this.scan(folders, (swept ?? []).map((r) => r.root)).catch(() => {}).finally(() => { this.scanning = null; });
    }
    if (!swept && (sessionsLive || !this.mains)) return undefined;
    return gitPlaneReport(swept ?? [], this.mains ?? [], this.mainOf);
  }

  /** Read which of `folders` and of the busy checkouts' repositories are main checkouts, and their origins. */
  async scan(folders: readonly string[], busyRoots: readonly string[]): Promise<void> {
    const mainOf = new Map<string, string>();
    for (const root of busyRoots) {
      const main = await mainOfWorktree(root);
      if (main) mainOf.set(root, main);
    }
    const mains = new Map<string, MainCheckout>();
    for (const folder of new Set([...busyRoots, ...mainOf.values(), ...folders])) {
      try {
        // The sweep's roots are git's own, with links resolved.
        const root = await fs.promises.realpath(folder);
        if (mains.has(root)) continue;
        const dir = await fs.promises.stat(path.join(root, ".git"));
        if (!dir.isDirectory()) continue;
        const { mtimeMs } = await fs.promises.stat(path.join(root, ".git", "config"));
        let known = this.origins.get(root);
        if (known?.mtimeMs !== mtimeMs) {
          const url = await gitTry(root, ["remote", "get-url", "origin"]);
          known = { mtimeMs, origin: (isRendezvousUrl(url) && normalizeGitOrigin(url)) || undefined };
          this.origins.set(root, known);
        }
        mains.set(root, { root, ...(known.origin ? { origin: known.origin } : {}), touched: dir.mtimeMs });
      } catch {} // no checkout there, or gone since it was listed
    }
    this.mains = [...mains.values()];
    this.mainOf = mainOf;
  }
}
