/**
 * The downloaded imsg (ct-106059): fetched once when Messages is turned on,
 * and again only when a CLI update pins a different build, at the next
 * service start. Nothing is fetched while Messages is off, so a Mac that
 * never turns it on, a cloud host and a Linux box never download it
 * (service.ts calls this only past those checks).
 *
 *   ~/Library/Application Support/codecast/imsg/<first 16 of sha256>/imsg
 *   ~/Library/Application Support/codecast/imsg/current   (names that directory)
 *
 * The helper reads `current` and runs that file only after its own signature
 * check (ImsgBinary.swift). Here the file is accepted only when its sha256 is
 * the pin baked into this CLI and its signature satisfies IMSG_REQUIREMENT;
 * anything else is deleted and refused. A download is written to `imsg.part`
 * beside it, resumed with a Range request after an interruption (restarted
 * from zero when the server ignores the range), retried with backoff, and
 * renamed into place only once both checks pass.
 *
 * The daemon calls this, and the file is 188 MB: both checks run off its
 * event loop. A codesign that gives no answer (a loaded Mac runs it past its
 * limit) proves nothing about the file, so the file stays and the caller is
 * told to try again.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "../atomicWrite.js";
import { acquireFileLock } from "../lockFile.js";
import { execFileAsync } from "../proc.js";
import { IMSG_REQUIREMENT, builtImsgPin, imsgDownloadUrl, type ImsgPin } from "./pin.js";

export const imsgRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CODECAST_IMSG_ROOT || path.join(os.homedir(), "Library", "Application Support", "codecast", "imsg");

export const imsgDirName = (pin: ImsgPin): string => pin.sha256.slice(0, 16);

export type ImsgFetchResult = { ok: true; path: string; downloaded: boolean } | { ok: false; reason: string };

export interface ImsgFetchOptions {
  pin?: ImsgPin | null;
  root?: string;
  url?: string;
  fetch?: typeof fetch;
  /** Tests sign a fixture ad hoc under a test identifier; production always checks IMSG_REQUIREMENT. */
  requirement?: string;
  /** Tests stand in a codesign that does not answer. */
  checkSignature?: (file: string, requirement: string) => Promise<SignatureVerdict>;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

class Refused extends Error {}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = (await handle.read(buf, 0, buf.length, null)).bytesRead) > 0; ) hash.update(buf.subarray(0, n));
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** What codesign said of a file. `unanswered`: it was stopped or never ran, so the file is neither good nor bad. */
export type SignatureVerdict = { state: "good" } | { state: "bad" | "unanswered"; why: string };

/** codesign's own check, every architecture, strictly, against the requirement. */
export async function checkSignature(file: string, requirement = IMSG_REQUIREMENT, codesign = "/usr/bin/codesign", timeout = 60_000): Promise<SignatureVerdict> {
  try {
    await execFileAsync(codesign, ["--verify", "--strict", "--all-architectures", `-R=${requirement}`, file], { encoding: "utf8", timeout });
    return { state: "good" };
  } catch (error) {
    const e = error as Error & { code?: unknown; stderr?: unknown; stdout?: unknown };
    // Only a codesign that exited on its own judged the file; a killed or unstartable one has no exit number.
    if (typeof e.code !== "number") return { state: "unanswered", why: `codesign gave no answer (${e.message.split("\n")[0]})` };
    return { state: "bad", why: String(e.stderr || e.stdout || `codesign exited ${e.code}`).trim().split("\n").slice(-2).join(" ") };
  }
}

function remove(file: string): void {
  fs.rmSync(file, { force: true });
}

/** One attempt: fetch what `part` lacks, resuming when the server honors the range. */
async function downloadInto(part: string, url: string, pin: ImsgPin, doFetch: typeof fetch): Promise<void> {
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  // Whole already, from a run whose signature check went unanswered; the caller hashes it.
  if (have === pin.size) return;
  if (have > pin.size) {
    remove(part);
    have = 0;
  }
  const res = await doFetch(url, have ? { headers: { Range: `bytes=${have}-` } } : {});
  if (res.status === 416) {
    remove(part);
    throw new Error("the server refused the resume range; starting over");
  }
  if (res.status === 404) throw new Refused(`no imsg at ${url}: this cast release's imsg was never uploaded`);
  if (res.status !== 200 && res.status !== 206) throw new Error(`HTTP ${res.status} from ${url}`);
  // A full answer to a range request means the server ignored it: start the file over.
  const append = res.status === 206 && have > 0;
  if (!append) have = 0;
  if (!res.body) throw new Error("the download had no body");
  const fd = fs.openSync(part, append ? "a" : "w", 0o600);
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      have += chunk.byteLength;
      // Never more than the pin says: a larger answer is not this build.
      if (have > pin.size) throw new Refused(`the download is larger than the pinned ${pin.size} bytes`);
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  if (have < pin.size) throw new Error(`the download stopped at ${have} of ${pin.size} bytes`);
}

/** Make sure the pinned imsg is on disk, hashed and signed, and named by `current`. */
export async function ensureImsgBinary(o: ImsgFetchOptions = {}): Promise<ImsgFetchResult> {
  const pin = o.pin === undefined ? builtImsgPin() : o.pin;
  if (!pin) return { ok: false, reason: "this cast was built without an imsg to download, so it cannot run Messages; update cast to a release that carries Messages" };
  const requirement = o.requirement ?? IMSG_REQUIREMENT;
  const check = o.checkSignature ?? checkSignature;
  const root = o.root ?? imsgRoot();
  const dir = path.join(root, imsgDirName(pin));
  const final = path.join(dir, "imsg");
  const part = path.join(dir, "imsg.part");
  const log = o.log ?? (() => {});
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = o.attempts ?? 5;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = await acquireFileLock(path.join(root, "download.lock"), { waitMs: 20 * 60_000, staleMs: 20 * 60_000, describe: "the imsg download" });
  try {
    const point = () => atomicWriteFile(path.join(root, "current"), `${imsgDirName(pin)}\n`);
    if (fs.existsSync(final)) {
      if ((await sha256File(final)) === pin.sha256) {
        const signature = await check(final, requirement);
        if (signature.state === "unanswered") return { ok: false, reason: `could not check the downloaded imsg: ${signature.why}; keeping it to check again` };
        if (signature.state === "good") {
          point();
          return { ok: true, path: final, downloaded: false };
        }
      }
      log(`[IMSG] ${final} is not the pinned build; downloading it again`);
      remove(final);
    }
    const url = o.url ?? imsgDownloadUrl(pin);
    let lastError = "";
    let restartedAfterMismatch = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await downloadInto(part, url, pin, o.fetch ?? fetch);
      } catch (error) {
        if (error instanceof Refused) {
          remove(part);
          return { ok: false, reason: error.message };
        }
        lastError = (error as Error).message;
        log(`[IMSG] download attempt ${attempt} of ${attempts}: ${lastError}`);
        if (attempt < attempts) await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      const sum = await sha256File(part);
      if (sum !== pin.sha256) {
        remove(part);
        // A resumed file can splice two different uploads; one clean restart settles it.
        if (!restartedAfterMismatch) {
          restartedAfterMismatch = true;
          log(`[IMSG] the download hashed to ${sum}, not the pinned ${pin.sha256}; starting over once`);
          continue;
        }
        return { ok: false, reason: `the downloaded imsg hashed to ${sum}, not the ${pin.sha256} this cast pins; refusing it` };
      }
      fs.chmodSync(part, 0o755);
      const signature = await check(part, requirement);
      if (signature.state === "unanswered") return { ok: false, reason: `could not check the downloaded imsg: ${signature.why}; keeping it to check again` };
      if (signature.state === "bad") {
        remove(part);
        return { ok: false, reason: `the downloaded imsg is not signed by codecast (${signature.why}); refusing it` };
      }
      fs.renameSync(part, final);
      point();
      pruneOthers(root, imsgDirName(pin));
      log(`[IMSG] downloaded imsg ${pin.version || pin.sha256.slice(0, 12)} (${pin.size} bytes)`);
      return { ok: true, path: final, downloaded: true };
    }
    return { ok: false, reason: `could not download imsg after ${attempts} tries: ${lastError}` };
  } finally {
    release();
  }
}

/** Whether this CLI's pinned imsg is already on disk (the setup page's download row). */
export function imsgDownloaded(pin = builtImsgPin(), root = imsgRoot()): boolean {
  return !!pin && fs.existsSync(path.join(root, imsgDirName(pin), "imsg"));
}

/** Older builds go once a newer one is in place; only download directories are touched. */
function pruneOthers(root: string, keep: string): void {
  for (const name of fs.readdirSync(root)) {
    if (name !== keep && /^[a-f0-9]{16}$/.test(name)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}
