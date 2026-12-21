// actions/cache, actions/cache/restore and actions/cache/save for codecast's runner, against a per-repository store
// that outlives a host and is shared by a pool's hosts: an S3 bucket (`s3://<bucket>`, the host's instance role
// signs) or a directory (`dir:<path>`, one host's own disk). A pool host's /etc/codecast-ci/pool.json names its store.
//
// GitHub's rules: a restore takes the exact key, else the newest entry under each restore key's prefix in turn; an
// entry is versioned by its paths and OS, so a key saved for other paths never restores here; a save of a key that
// exists is a no-op; the combined action saves in a post step when the job succeeded and the key was not an exact
// hit. A pull request run reads the store and never writes it, unless ci.toml lets landing runs (run.ts save). A path
// is cached relative to the runner's temp dir, the workspace or the home it lies under (each run's checkout sits in a
// directory of its own, where GitHub's never moves), and the archive is made and unpacked as the run user. A store that fails costs a warning, never the job.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, copyFileSync, renameSync } from "node:fs";
import path from "node:path";

export type CacheEntry = { name: string; lastModified: number; size: number };

export interface CacheStore {
  readonly label: string;
  /** Entries whose object name starts with prefix. */
  list(prefix: string): Promise<CacheEntry[]>;
  get(name: string, file: string): Promise<void>;
  put(name: string, file: string): Promise<void>;
}

/** The store a spec names: `s3://bucket[/prefix]` or `dir:/path`. */
export function cacheStore(spec: string): CacheStore {
  const s3 = /^s3:\/\/([a-z0-9.-]+)(?:\/(.*))?$/.exec(spec);
  if (s3) return new S3Store(s3[1]!, (s3[2] ?? "").replace(/\/*$/, s3[2] ? "/" : ""));
  if (spec.startsWith("dir:")) return new DirStore(spec.slice(4));
  throw new Error(`not a cache store: ${spec} (s3://bucket or dir:/path)`);
}

export class DirStore implements CacheStore {
  readonly label: string;
  constructor(readonly root: string) { this.label = `dir:${root}`; }
  async list(prefix: string): Promise<CacheEntry[]> {
    const cut = prefix.lastIndexOf("/") + 1;
    const [sub, base] = [prefix.slice(0, cut), prefix.slice(cut)];
    const dir = path.join(this.root, sub);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.startsWith(base) && !f.name.endsWith(".tmp")).map((f) => {
      const st = statSync(path.join(dir, f.name));
      return { name: sub + f.name, lastModified: st.mtimeMs, size: st.size };
    });
  }
  async get(name: string, file: string) { copyFileSync(path.join(this.root, name), file); }
  async put(name: string, file: string) {
    const dest = path.join(this.root, name);
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    copyFileSync(file, `${dest}.tmp`);
    renameSync(`${dest}.tmp`, dest);
    // GitHub keeps an entry 7 days; a directory store prunes on save.
    const week = Date.now() - 7 * 86_400_000;
    for (const e of await this.list(`${path.dirname(name)}/`)) if (e.lastModified < week) rmSync(path.join(this.root, e.name), { force: true });
  }
}

type Creds = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; region: string; expires: number };

/** The host's instance-role credentials and region (IMDSv2), else the environment's. */
async function awsCreds(): Promise<Creds> {
  const env = process.env;
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN, region: env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-2", expires: Infinity };
  }
  const md = "http://169.254.169.254/latest";
  const signal = () => AbortSignal.timeout(3_000);
  const token = await (await fetch(`${md}/api/token`, { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" }, signal: signal() })).text();
  const get = async (p: string) => {
    const r = await fetch(`${md}/${p}`, { headers: { "X-aws-ec2-metadata-token": token }, signal: signal() });
    if (!r.ok) throw new Error(`instance metadata ${p}: ${r.status}`);
    return r.text();
  };
  const role = (await get("meta-data/iam/security-credentials/")).split("\n")[0]?.trim();
  if (!role) throw new Error("this host has no instance role");
  const c = JSON.parse(await get(`meta-data/iam/security-credentials/${role}`));
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.Token, region: (await get("meta-data/placement/region")).trim(), expires: Date.parse(c.Expiration) };
}

export class S3Store implements CacheStore {
  readonly label: string;
  private creds: Creds | null = null;
  constructor(readonly bucket: string, readonly prefix: string) { this.label = `s3://${bucket}/${prefix}`; }
  private async client() {
    if (!this.creds || this.creds.expires - Date.now() < 5 * 60_000) this.creds = await awsCreds();
    const { expires: _e, ...c } = this.creds;
    return new Bun.S3Client({ ...c, bucket: this.bucket });
  }
  async list(prefix: string): Promise<CacheEntry[]> {
    const s3 = await this.client();
    const out: CacheEntry[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await s3.list({ prefix: this.prefix + prefix, ...(continuationToken ? { continuationToken } : {}) });
      for (const o of page.contents ?? []) out.push({ name: o.key.slice(this.prefix.length), lastModified: Date.parse(String(o.lastModified)), size: Number(o.size ?? 0) });
      continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (continuationToken);
    return out;
  }
  async get(name: string, file: string) { await Bun.write(file, (await this.client()).file(this.prefix + name)); }
  async put(name: string, file: string) { await (await this.client()).write(this.prefix + name, Bun.file(file)); }
}

/** A cached path: under which of the run's bases it lies (T temp, W workspace, H home) and where inside it. */
export type CachePath = { base: "T" | "W" | "H"; rel: string };

/**
 * actions/cache's `path` input as paths relative to the run's bases. One path per line; `~` is the home. Globs and
 * `!` exclusions are not supported, nor a path outside the bases (it would name a different place on every run).
 */
export function cachePaths(input: string, bases: Record<CachePath["base"], string>): CachePath[] | { problem: string } {
  const out: CachePath[] = [];
  for (const raw of input.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (/[*?[\]!{}]/.test(raw)) return { problem: `path ${raw}: globs and exclusions are not supported` };
    const abs = path.resolve(bases.W, raw.replace(/^~(?=\/|$)/, bases.H));
    // The most specific base wins: temp and workspace both lie under the home.
    const base = (["T", "W", "H"] as const).find((b) => abs === bases[b] || abs.startsWith(`${bases[b]}/`));
    if (!base) return { problem: `path ${raw} is outside the runner's temp, workspace and home` };
    const rel = path.relative(bases[base], abs) || ".";
    if (out.some((p) => p.rel === rel && p.base !== base)) return { problem: `path ${raw} collides with another path of the same name` };
    out.push({ base, rel });
  }
  return out.length ? out : { problem: "no path" };
}

/** An entry's version: its paths and OS (GitHub's rule, so a key saved for other paths never restores here). */
export const cacheVersion = (paths: CachePath[], os: string) =>
  createHash("sha256").update(JSON.stringify([os, ...paths.map((p) => `${p.base}/${p.rel}`)])).digest("hex").slice(0, 16);

/** An entry's object name under the store: repository, version, key. */
export const entryName = (repository: string, version: string, key: string) => `${repository}/${version}/${encodeURIComponent(key)}.tar.zst`;
const keyOf = (name: string) => decodeURIComponent(path.basename(name).replace(/\.tar\.zst$/, ""));

/** The entry a restore takes: the exact key, else per restore key the newest entry under its prefix. Pure. */
export function pickEntry(entries: CacheEntry[], key: string, restoreKeys: string[]): { entry: CacheEntry; key: string; exact: boolean } | null {
  const named = entries.map((e) => ({ entry: e, key: keyOf(e.name) }));
  const exact = named.find((n) => n.key === key);
  if (exact) return { ...exact, exact: true };
  for (const rk of restoreKeys) {
    const hit = named.filter((n) => n.key.startsWith(rk)).sort((a, b) => b.entry.lastModified - a.entry.lastModified)[0];
    if (hit) return { ...hit, exact: false };
  }
  return null;
}

// zstd runs as its own process in a pipe: macOS's bsdtar cannot read zstd through --zstd from a pipe.
const piped = (script: string, args: string[]) => ["bash", "-o", "pipefail", "-c", script, "_", ...args];

/** argv that packs the given paths (those that exist), relative to their bases, into stdout as zstd. */
export function packArgv(paths: CachePath[], bases: Record<CachePath["base"], string>): string[] {
  const args: string[] = [];
  for (const b of ["T", "W", "H"] as const) {
    const rels = paths.filter((p) => p.base === b).map((p) => p.rel);
    if (rels.length) args.push("-C", bases[b], ...rels);
  }
  return piped('tar -cf - "$@" | zstd -q -T0 -3 -c', args);
}

/** argv that lists an archive's members (stdin). */
export const listArgv = () => piped("zstd -q -dc | tar -tf -", []);

/** tar argv per base that unpacks an archive's members for these paths (members listed by `tar -t`). */
export function unpackArgvs(paths: CachePath[], bases: Record<CachePath["base"], string>, members: string[]): string[][] {
  const top = new Set(members.map((m) => m.replace(/^\.\//, "").replace(/\/$/, "")));
  const has = (rel: string) => [...top].some((m) => m === rel || m.startsWith(`${rel}/`));
  const out: string[][] = [];
  for (const b of ["T", "W", "H"] as const) {
    const rels = paths.filter((p) => p.base === b && has(p.rel)).map((p) => p.rel);
    if (rels.length) out.push(["bash", "-o", "pipefail", "-c", 'b=$1; shift; mkdir -p "$b" && zstd -q -dc | tar -xf - -C "$b" "$@"', "_", bases[b], ...rels]);
  }
  return out;
}

export const formatBytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
