// `cast publish shot`: a published page as pictures, drawn on codecast's
// server (contracts/pageShot.ts), for a machine with no browser of its own.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PAGE_SHOT_PASS_PATH, PAGE_SHOT_REFUSALS, PAGE_SHOT_URL, PAGE_SHOT_WIDTHS, pageShotWidths, type PageShotRequest, type PageShotResult } from "@codecast/shared/contracts/pageShot";
import { apiPost, type PublishDeps } from "./castApi.js";
import { fmt } from "./colors.js";

/** Several readers may ask at once; past the few the server draws together, a request waits its turn. */
const BUSY_WAITS_MS = [10_000, 20_000, 30_000];

export type Shot = { version: number; seconds: number; files: Array<{ path: string; width: number; y: number; height: number }>; notes: string[] };
export type ShotDeps = {
  post: (path: string, body: Record<string, unknown>) => Promise<any>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

/** `390,1280` as widths; the default is a phone and a laptop. */
export function parseShotWidths(text: string | undefined): number[] {
  if (text === undefined) return [...PAGE_SHOT_WIDTHS];
  const widths = pageShotWidths(text.split(",").map((w) => (/^\s*\d+\s*$/.test(w) ? Number(w) : NaN)));
  if (typeof widths === "string") throw new Error(`--width: ${widths}, as in --width 390,1280`);
  return widths;
}

/** What a reader should know before trusting the pictures. */
export function shotNotes(r: PageShotResult): string[] {
  const { writes, addresses, frames } = r.left_out;
  const times = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [
    ...r.pages.filter((p) => p.cut).map((p) => `At ${p.width} wide the page is ${p.height} tall and the pictures stop before its end.`),
    ...(writes ? [`Left out: ${times(writes, "request that would write", "requests that would write")}. What depends on them may look empty.`] : []),
    ...(addresses ? [`Left out: ${times(addresses, "request", "requests")} to an address that is not public.`] : []),
    ...(frames ? [`Left out: ${times(frames, "embedded page", "embedded pages")} from another site.`] : []),
  ];
}

/** Take the pictures of a page into `dir`. A refusal is an Error in words. */
export async function takePageShot(deps: ShotDeps, o: { slug: string; widths: number[]; password?: string; dir: string }): Promise<Shot> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let k: string | undefined;
  for (let turn = 0; ; turn++) {
    // Only its hash is sent ahead, so this process alone can use it.
    const pass = crypto.randomBytes(32).toString("hex");
    const given = await deps.post(PAGE_SHOT_PASS_PATH, { slug: o.slug, pass_hash: crypto.createHash("sha256").update(pass).digest("hex") });
    if (!given?.ok) throw new Error(given?.message ?? "The server gave no answer.");
    if (given.password && !k) {
      if (!o.password) throw new Error(PAGE_SHOT_REFUSALS.password);
      k = (await deps.post("/cli/artifacts/unlock", { slug: o.slug, password: o.password })).k as string;
    }
    const res = await (deps.fetchImpl ?? fetch)(PAGE_SHOT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pass, widths: o.widths, ...(given.password ? { k } : {}) } satisfies PageShotRequest),
      signal: AbortSignal.timeout(90_000),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<PageShotResult> & { error?: string; reason?: string; retry_at?: number };
    if (body.reason === "busy" && turn < BUSY_WAITS_MS.length) {
      await sleep(BUSY_WAITS_MS[turn]);
      continue;
    }
    if (!res.ok || !body.pages) {
      const when = body.retry_at ? ` There is room again at ${new Date(body.retry_at).toLocaleString()}.` : "";
      throw new Error(`${body.error ?? `The drawing server answered ${res.status}.`}${when}`);
    }
    const result = body as PageShotResult;
    fs.mkdirSync(o.dir, { recursive: true });
    const files = result.pages.flatMap((p) => p.strips.map((s, i) => {
      const file = path.join(o.dir, `${o.slug}-v${result.version}-${p.width}-${String(i + 1).padStart(2, "0")}.jpg`);
      fs.writeFileSync(file, Buffer.from(s.jpeg_base64, "base64"), { mode: 0o600 });
      return { path: file, width: s.width, y: s.y, height: s.height };
    }));
    return { version: result.version, seconds: result.seconds, files, notes: shotNotes(result) };
  }
}

export async function runPublishShot(deps: PublishDeps, page: { slug: string; gate: Record<string, string | undefined> }, o: { width?: string; out?: string; password?: string; json: boolean }): Promise<void> {
  try {
    if (Object.keys(page.gate).length) throw new Error("This link carries the page's key. Give the link without it; a password goes on stdin with --password-stdin.");
    const widths = parseShotWidths(o.width);
    const dir = o.out ? path.resolve(o.out) : fs.mkdtempSync(path.join(os.tmpdir(), "cast-page-"));
    const shot = await takePageShot({ post: (p, body) => apiPost(deps, p, body, { exitOnError: false }) }, { slug: page.slug, widths, password: o.password, dir });
    if (o.json) return void console.log(JSON.stringify(shot, null, 2));
    console.log(fmt.muted(`Version ${shot.version}, top to bottom at each width:`));
    for (const f of shot.files) console.log(f.path);
    for (const note of shot.notes) console.log(note);
  } catch (err) {
    // The page was not seen: a reader has to be able to tell that from a page that looks empty.
    console.error(fmt.error(`No picture: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
}
