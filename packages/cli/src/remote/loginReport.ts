/**
 * This laptop's report on the logins it sends to its hosts (contracts/loginReport.ts), and a person's answers to it.
 *
 * What is gone here, and since when, is loginsGone.ts's. This adds what only a push finds out, in login-report.json of
 * the codecast directory: which host has another of the person's laptops on record for a login, and from which hosts a
 * login that is gone here was removed. Kept on disk, since a host that is asleep is not asked again after a restart.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LeavingLogin, LoginAnswer, LoginReport, RefusedLogin } from "@codecast/shared/contracts";
import { readHosts, takesOptInLogins, type CloudHost } from "../browser/cloudHost.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { AGENT_AUTH_SOURCES, ENV_NAME, GCLOUD_LOGIN_DIR, hostLoginName, hostLoginTravels, OPT_IN_LOGINS, TOOL_AUTH_SOURCES, type AgentAuthBundle } from "./agentAuth.js";
import type { AgentAuthPushOutcome } from "./agentAuthOutcome.js";
import { answerGoneLogins, GONE_FOR_GOOD_MS, KEY_STORE, keptOnHosts, loginsGoneForGood, readSeenLogins, type Heard, type SeenLogins } from "./loginsGone.js";
import { copiesToEntry, registeredId } from "./recordsHost.js";
import type { RemoteHost } from "./session-move.js";

const SOURCES = [...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES];
const RESEND_MS = 30 * 60_000;

/** The login a name of loginsGone.ts (or a pushed path) belongs to, as `cast hosts sign-out` takes it. */
export function loginOf(name: string): string {
  if (name.startsWith(ENV_NAME)) return name.slice(ENV_NAME.length);
  if (name.startsWith(`~/${GCLOUD_LOGIN_DIR}/`)) return "gcloud";
  const source = SOURCES.find((s) => s.remotePath === name);
  return source ? hostLoginName(source) : name;
}

/** Which of `hosts` lose `login` when it goes, and which keep it. A host it never travels to is in neither. */
export function hostsLosing(login: string, hosts: CloudHost[]): { from: CloudHost[]; stays: CloudHost[] } {
  const travels = SOURCES.some((s) => hostLoginName(s) === login) ? hosts.filter((h) => hostLoginTravels(h.logins, login)) : hosts;
  const keeps = (h: CloudHost) => copiesToEntry(h).signIns !== "all" || (OPT_IN_LOGINS.has(login) && !takesOptInLogins(h));
  return { from: travels.filter((h) => !keeps(h)), stays: travels.filter(keeps) };
}

interface HostNotes {
  /** Name → the laptop on record there, and since when this one is refused. */
  refused?: Record<string, { mac: string; at: number }>;
  /** Name → the SeenLogin.gone it was removed for. */
  cleared?: Record<string, number>;
}
interface Notes {
  /** When this file began. A login whose wait was over before that is left out: nothing says where it still is. */
  started: number;
  hosts: Record<string, HostNotes>;
}

interface Gone { names: Record<string, number>; since: number; at: number }

/** The logins that were here and are gone, by login. A file that only accompanies another (`requires`) makes no login gone by itself. */
function goneLogins(seen: SeenLogins): Map<string, Gone> {
  const out = new Map<string, Gone>();
  const missing = Object.entries(seen).filter(([, s]) => s.had && s.gone !== undefined);
  for (const [name] of missing) {
    const login = loginOf(name);
    if (out.has(login) || SOURCES.find((s) => s.remotePath === name)?.requires) continue;
    const names = Object.fromEntries(missing.filter(([n]) => loginOf(n) === login).map(([n, s]) => [n, s.gone!]));
    const times = Object.values(names);
    out.set(login, { names, since: Math.max(...times), at: Math.min(...times) + GONE_FOR_GOOD_MS });
  }
  return out;
}

export class LoginReporter {
  private notes: Notes | null = null;
  private sent = { hash: "", at: 0 };

  constructor(private readonly at: { dir: string; deviceId: () => string; hosts?: () => CloudHost[]; heard?: Heard }) {}

  private get file() { return path.join(this.at.dir, "login-report.json"); }

  private read(now: number): Notes {
    if (this.notes) return this.notes;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      if (Number.isFinite(raw?.started) && raw.hosts && typeof raw.hosts === "object") return (this.notes = raw);
    } catch { /* none yet, or damaged: it starts again */ }
    this.notes = { started: now, hosts: {} };
    this.write();
    return this.notes;
  }

  // One that cannot be written now is held in memory and goes out with the next change.
  private write(): void {
    try { writeFileAtomic(this.file, JSON.stringify(this.notes, null, 2) + "\n"); } catch { /* next change */ }
  }

  private change(host: RemoteHost, now: number, edit: (n: { refused: NonNullable<HostNotes["refused"]>; cleared: NonNullable<HostNotes["cleared"]> }) => void): void {
    const id = registeredId(host);
    if (!id) return;
    const notes = this.read(now), was = notes.hosts[id];
    const next = { refused: { ...was?.refused }, cleared: { ...was?.cleared } };
    edit(next);
    if (JSON.stringify(next) === JSON.stringify({ refused: { ...was?.refused }, cleared: { ...was?.cleared } })) return;
    notes.hosts[id] = next;
    this.write();
  }

  /** What a push of the agent logins came to. A host that only gets renewals says nothing about who is on record. */
  pushed(host: RemoteHost, sent: AgentAuthBundle, res: AgentAuthPushOutcome, now = Date.now()): void {
    if (!res.pushed || res.said) return;
    const seen = readSeenLogins(this.at.dir);
    const failed = (name: string) => !!res.errors?.some((e) => e.startsWith(`${name}:`));
    this.change(host, now, ({ refused, cleared }) => {
      for (const { path: name } of sent.files) {
        delete cleared[name];
        const mac = res.onRecord?.[name];
        if (!mac) delete refused[name];
        else if (refused[name]?.mac !== mac) refused[name] = { mac, at: now };
      }
      for (const name of [...sent.absent, ...(sent.envGone ?? []).map((k) => ENV_NAME + k)]) {
        if (seen[name]?.gone !== undefined && !failed(name)) cleared[name] = seen[name]!.gone!;
      }
    });
  }

  /** The host's provider keys were removed, or its never-touch list keeps them. */
  keysCleared(host: RemoteHost, now = Date.now()): void {
    const gone = readSeenLogins(this.at.dir)[KEY_STORE]?.gone;
    if (gone !== undefined) this.change(host, now, ({ cleared }) => { cleared[KEY_STORE] = gone; });
  }

  report(now = Date.now()): LoginReport {
    const { dir } = this.at, notes = this.read(now), hosts = (this.at.hosts ?? readHosts)(), seen = readSeenLogins(dir);
    const forGood = loginsGoneForGood(dir, now, this.at.heard), kept = keptOnHosts(dir);
    const leaving: LeavingLogin[] = [];
    for (const [login, gone] of goneLogins(seen)) {
      const names = Object.keys(gone.names).filter((n) => !kept.has(n));
      if (!names.length || gone.at < notes.started) continue;
      const over = (h: CloudHost, name: string) => notes.hosts[h.id]?.cleared?.[name] === gone.names[name] || !!notes.hosts[h.id]?.refused?.[name];
      const { from, stays } = hostsLosing(login, hosts);
      const left = from.filter((h) => !names.every((n) => over(h, n)));
      if (!left.length) continue;
      const ids = (list: CloudHost[]) => list.flatMap((h) => (h.deviceId ? [h.deviceId] : [])).sort();
      const machines = ids(left);
      leaving.push({
        login, since: gone.since, at: gone.at, machines,
        ...(left.length > machines.length ? { unnamed: left.length - machines.length } : {}),
        ...(ids(stays).length ? { stays: ids(stays) } : {}),
        ...(names.some((n) => forGood.has(n)) ? { removing: true } : {}),
      });
    }
    const refused = new Map<string, RefusedLogin>();
    for (const h of hosts) {
      if (!h.deviceId) continue;
      for (const [name, { mac, at }] of Object.entries(notes.hosts[h.id]?.refused ?? {})) {
        const login = loginOf(name);
        if (seen[name]?.gone !== undefined || mac === this.at.deviceId() || refused.has(`${h.deviceId} ${login}`)) continue;
        refused.set(`${h.deviceId} ${login}`, { login, machine: h.deviceId, on_record: mac, at });
      }
    }
    const key = (r: RefusedLogin) => `${r.machine} ${r.login}`;
    return { leaving: leaving.sort((a, b) => a.login.localeCompare(b.login)), refused: [...refused.values()].sort((a, b) => key(a).localeCompare(key(b))) };
  }

  /** The report when it changed since the last beat the server took, or half an hour passed. Never throws: the beat that carries it is what keeps this laptop online. */
  next(now = Date.now()): { report: LoginReport; sent: () => void } | undefined {
    let report: LoginReport;
    try { report = this.report(now); } catch { return undefined; }
    const hash = createHash("sha256").update(JSON.stringify(report)).digest("hex");
    if (hash === this.sent.hash && now - this.sent.at < RESEND_MS) return undefined;
    return { report, sent: () => { this.sent = { hash, at: now }; } };
  }

  /** The person's presses, as the reply to the beat sent at `asked` brings them. One about a login that was back since says nothing any more. */
  answer(answers: unknown, asked: number): string[] {
    const { dir, heard } = this.at, said: string[] = [];
    let written = true;
    for (const a of (Array.isArray(answers) ? answers : []) as Array<Partial<LoginAnswer> | null>) {
      if (!a || (a.says !== "remove" && a.says !== "keep")) continue;
      const gone = goneLogins(readSeenLogins(dir)).get(String(a.login));
      if (!gone || gone.since !== a.since) continue;
      const names = Object.keys(gone.names), kept = keptOnHosts(dir), forGood = loginsGoneForGood(dir);
      // The reply repeats an answer until the next report shows it carried out.
      if (names.every((n) => (a.says === "keep" ? kept.has(n) : forGood.has(n)))) continue;
      // Not written (a full disk): the next reply brings it again, and until then nothing goes because its time is over.
      try { if (!answerGoneLogins(dir, gone.names, a.says)) continue; } catch { written = false; continue; }
      said.push(`${a.login}: ${a.says === "keep" ? "stays on the machines" : "goes from the machines now"}`);
    }
    if (heard) heard.at = written ? asked : undefined;
    return said;
  }
}
