/**
 * When a login that is gone on this laptop is removed from the machines it was sent to. Not at once: a file is also
 * missing for a moment while a tool replaces it, or between signing out and in again. It goes once the person confirmed
 * the sign-out (`cast hosts sign-out`), or once it was missing for GONE_FOR_GOOD_MS without a break and the server, asked
 * after that, had no Keep from the person (`Heard`).
 *
 * Two files in the codecast directory, one writer each. The daemon keeps logins-gone.json: every login it has seen here,
 * and since when one is missing. A person's answers are in logins-gone-answers.json, each tied to the time the login went,
 * so an answer means nothing any more once the login was back.
 *
 * Names: a login file by its path on the hosts, a key of settings.json's env as ENV_NAME + key, and KEY_STORE.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "../fsAtomic.js";
import { providerKeyStorePath } from "../providerKeyStore.js";
import { AGENT_AUTH_SOURCES, ENV_NAME, isMissing, readClaudeSettingsEnvForMirror, TOOL_AUTH_SOURCES, type AgentAuthBundle } from "./agentAuth.js";

export const GONE_FOR_GOOD_MS = 24 * 60 * 60_000;
export const KEY_STORE = "provider-keys";
/** How long the server's word on the person's answers counts: two beats, and less than it takes a laptop to show as offline (DEVICE_ONLINE_MS), so a press on one shown offline is always heard first. */
export const HEARD_MS = 60_000;

/** When the last beat was sent whose answers are on disk now. The beat writes it, the watch reads it. None since a start: a login whose wait is over stays until the first. */
export interface Heard { at?: number }

export interface SeenLogin {
  /** It was here once since this file exists. */
  had?: true;
  /** Epoch ms of the first look that missed it; none while it is here. */
  gone?: number;
}
export type SeenLogins = Record<string, SeenLogin>;
/** `of`: the SeenLogin.gone it answers. "keep" leaves the login on the hosts for good. */
export interface GoneAnswer { of: number; says: "remove" | "keep" }

const seenFile = (dir: string) => path.join(dir, "logins-gone.json");
const answersFile = (dir: string) => path.join(dir, "logins-gone-answers.json");

/** The object in `file`, its entries checked; {} for one that is missing or damaged, which only starts the 24 hours again. */
function readEntries<T>(file: string, valid: (v: any) => boolean): Record<string, T> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? Object.fromEntries(Object.entries(raw).filter(([, v]) => v && typeof v === "object" && valid(v))) as Record<string, T> : {};
  } catch {
    return {};
  }
}

export const readSeenLogins = (dir: string): SeenLogins => readEntries<SeenLogin>(seenFile(dir), (v) => v.gone === undefined || Number.isFinite(v.gone));
const readAnswers = (dir: string) => readEntries<GoneAnswer>(answersFile(dir), (v) => Number.isFinite(v.of) && (v.says === "remove" || v.says === "keep"));

/** Which logins are here now, by name. One that is there and cannot be read is here. `known`: the names seen before. */
export function lookAtLogins(home: string, env: NodeJS.ProcessEnv, dir: string, known: Iterable<string>): Map<string, boolean> {
  const here = new Map<string, boolean>();
  for (const s of [...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES]) here.set(s.remotePath, !isMissing(s.localPath(home, env)));
  here.set(KEY_STORE, !isMissing(providerKeyStorePath(dir)));
  const settings = readClaudeSettingsEnvForMirror(home);
  for (const name of known) if (name.startsWith(ENV_NAME)) here.set(name, !!settings.unread || settings.names.includes(name.slice(ENV_NAME.length)));
  for (const key of Object.keys(settings.env)) here.set(ENV_NAME + key, true);
  return here;
}

/** The names that go on the hosts now. One this laptop never had shows no notice, so nobody is asked about it. A key or a key store only when this laptop had one: the hosts do not say whose theirs is. */
function goneForGood(seen: SeenLogins, dir: string, now: number, heard: Heard = {}): Set<string> {
  const out = new Set<string>();
  const missing = Object.entries(seen).filter(([, s]) => s.gone !== undefined);
  if (!missing.length) return out;
  const answers = readAnswers(dir), asked = heard.at !== undefined && now >= heard.at && now - heard.at <= HEARD_MS ? heard.at : -Infinity;
  for (const [name, { had, gone }] of missing) {
    if (!had && !name.startsWith("~/")) continue;
    const says = answers[name]?.of === gone ? answers[name]!.says : undefined;
    if (says ? says === "remove" : (had ? asked : now) - gone! >= GONE_FOR_GOOD_MS) out.add(name);
  }
  return out;
}

/** The same from what the daemon wrote down. A process beside it has heard nothing, so of the logins that were here it gets only those a person confirmed. */
export const loginsGoneForGood = (dir: string, now = Date.now(), heard?: Heard): Set<string> => goneForGood(readSeenLogins(dir), dir, now, heard);

/** `bundle` without the removals that are not in `gone` any more: a Keep or the login itself can arrive while a round goes from machine to machine. */
export function stillGoing(bundle: AgentAuthBundle, gone: ReadonlySet<string>): AgentAuthBundle {
  return { ...bundle, absent: bundle.absent.filter((p) => gone.has(p)), ...(bundle.envGone ? { envGone: bundle.envGone.filter((k) => gone.has(ENV_NAME + k)) } : {}) };
}

/** The names a person said stay on the hosts, for as long as they are gone. */
export function keptOnHosts(dir: string): Set<string> {
  const seen = readSeenLogins(dir);
  return new Set(Object.entries(readAnswers(dir)).filter(([name, a]) => a.says === "keep" && seen[name]?.gone === a.of).map(([name]) => name));
}

/** Writes a person's answer about logins that are missing now; false when one of them is not missing any more. */
export function answerGoneLogins(dir: string, asked: Record<string, number>, says: GoneAnswer["says"]): boolean {
  const seen = readSeenLogins(dir);
  if (Object.entries(asked).some(([name, of]) => seen[name]?.gone !== of)) return false;
  const answers = Object.fromEntries(Object.entries(readAnswers(dir)).filter(([name, a]) => seen[name]?.gone === a.of));
  for (const [name, of] of Object.entries(asked)) answers[name] = { of, says };
  writeFileAtomic(answersFile(dir), JSON.stringify(answers, null, 2) + "\n", { sync: true });
  return true;
}

/** The daemon's side: it looks every minute, whether a host is awake or not, and writes only what changed. */
export class LoginWatch {
  private seen: SeenLogins | null = null;
  private unwritten = false;

  constructor(private readonly at: { dir: string; home: () => string; env?: NodeJS.ProcessEnv; heard?: Heard }) {}

  look(now = Date.now()): Set<string> {
    const { dir, home, env = process.env } = this.at;
    const seen = (this.seen ??= readSeenLogins(dir));
    for (const [name, here] of lookAtLogins(home(), env, dir, Object.keys(seen))) {
      const was = seen[name];
      if (here ? was?.had && was.gone === undefined : was?.gone !== undefined && was.gone <= now) continue;
      // A clock set back starts the wait again.
      seen[name] = here ? { had: true } : { ...(was?.had ? { had: true } : {}), gone: now };
      this.unwritten = true;
    }
    // Not written (a full disk): held in memory and tried again at the next look; a restart before that waits anew.
    if (this.unwritten) try { writeFileAtomic(seenFile(dir), JSON.stringify(seen, null, 2) + "\n"); this.unwritten = false; } catch { /* next look */ }
    return goneForGood(seen, dir, now, this.at.heard);
  }
}
