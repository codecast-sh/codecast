/**
 * One sign-in serves every session. Sessions share the human's Chrome, so when
 * several wait on a sign-in to the same site (`cast browser handoff --sign-in`),
 * the first card the human finishes answers them all: its check notes the site
 * here, and the others' checks read it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastDir } from "../codecastDir.js";

const file = (): string => path.join(codecastDir(), "browser", "sign-ins.json");

function read(at: string): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(at, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

/** The bare host of a site as someone may write it ("https://codecast.sh/inbox", "www.codecast.sh"), or null. */
export function siteHost(site: string): string | null {
  try {
    const host = new URL(site.includes("://") ? site : `https://${site}`).hostname.replace(/^www\./, "");
    return /^[a-z0-9.-]+$/i.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** The human finished a sign-in to this site at `at`. */
export function noteSignIn(site: string, at: number, f = file()): void {
  const all = read(f);
  if ((all[site] ?? 0) >= at) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...all, [site]: at }));
  fs.renameSync(tmp, f);
}

/** Whether the human signed in to this site after `since`, from any session's card. */
export function signedInSince(site: string, since: number, f = file()): boolean {
  return (read(f)[site] ?? 0) > since;
}
