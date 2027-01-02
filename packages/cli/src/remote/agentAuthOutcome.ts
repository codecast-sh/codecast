/** What an agent login push came to, read from the receiver's output (agentAuthReceiver.py.ts, renewOnly.py.ts). */

import { SHARED_HOST_REFUSAL, SHARED_HOST_REFUSED_STATUS } from "./sharedHostGuard.js";
import type { AgentLoginsReport } from "../cloud/prepare.js";

export interface AgentAuthPushOutcome {
  pushed: boolean;
  /** Files the host kept instead of overwriting (`codex host-fresher`). */
  kept: string[];
  /** Why nothing landed: the host holds another user's logins (exit 3), a transport failure, an older host. */
  reason?: string;
  files?: number;
  deleted?: number;
  /** settings.json env keys the host now mirrors. */
  env?: string[];
  trust?: number;
  /** Per-file errors the receiver reported (`<path>:<why>`). */
  errors?: string[];
  unparseableSettings?: boolean;
  /** Path → the device id of the user's other laptop on record for it, for each file `kept` as `other-mac`. Shown by its name only. */
  onRecord?: Record<string, string>;
  /** What happened there, when the machine only gets renewals (recordsHost.ts). */
  said?: string;
}

export const AGENT_AUTH_OTHER_USER_REASON = "host holds another user's logins";

/** The receiver's stdout + exit status as an outcome. Exported for the daemon's and the tests' benefit. */
export function parseAgentAuthReceiverOutput(stdout: string, status: number | null, stderr = ""): AgentAuthPushOutcome {
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (status === 3 || lines.includes("refused:other-user")) return { pushed: false, kept: [], reason: AGENT_AUTH_OTHER_USER_REASON };
  if (status === SHARED_HOST_REFUSED_STATUS) return { pushed: false, kept: [], reason: SHARED_HOST_REFUSAL };
  const applied = [...lines].reverse().find((l) => l.startsWith("applied "));
  if (status !== 0 || !applied) {
    const detail = stderr.trim().split("\n").filter(Boolean).pop() ?? lines.filter((l) => l.startsWith("error:")).pop() ?? "";
    const older = /python3: (command )?not found|No such file/.test(stderr) ? "python3 missing on the host" : "";
    return { pushed: false, kept: [], reason: older || `receiver exited ${status ?? "by signal"}${detail ? `: ${detail.slice(0, 200)}` : ""}` };
  }
  const field = (name: string) => new RegExp(`\\b${name}=(\\S*)`).exec(applied)?.[1] ?? "";
  const list = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
  const errors = lines.filter((l) => l.startsWith("error:")).map((l) => l.slice("error:".length));
  const onRecord = Object.fromEntries(lines.flatMap((l) => { const m = /^on-record:([^:]+):(.+)$/.exec(l); return m ? [[m[1]!, m[2]!]] : []; }));
  return {
    pushed: true,
    kept: list(field("kept")).map((k) => k.replace(/:/g, " ")),
    files: Number(field("files")) || 0,
    deleted: Number(field("deleted")) || 0,
    env: list(field("env")),
    trust: Number(field("trust")) || 0,
    ...(errors.length ? { errors } : {}),
    ...(Object.keys(onRecord).length ? { onRecord } : {}),
    ...(lines.includes("settings:unparseable") ? { unparseableSettings: true } : {}),
  };
}

/** What to do about a login its gate refused, or null. An expired Codex access token is routine, and a new Codex sign-in ends the login on every machine that has it. */
export function skippedLoginAdvice(s: { id: string; reason: string }): string | null {
  if (s.id === "codex" && s.reason === "access token expired") return "Codex renews it the next time it runs on this machine; a new sign-in would end it on every machine that has it, so ask whoever looks after them first";
  return s.reason === "access token expired" || s.reason === "logged-out stub" ? `run ${s.id} login on this machine` : null;
}

/** One kept file from the receiver (session-move parseAgentAuthReceiverOutput's `kept`), as the line that says why and what to do. `macs`: path → the name of the laptop on record. */
export function keptLoginNote(kept: string, macs: Record<string, string> = {}): string {
  const other = /^(.*) other-mac$/.exec(kept)?.[1];
  if (other) return `${other} kept: ${macs[other] ?? "another Mac of yours"} put it there${other === "~/.codex/auth.json" ? ". This machine's login takes its place once it is the newer one of the same account" : ", and only that one renews it"}`;
  const owned = /^(.*) host-owned$/.exec(kept);
  if (owned) return `${owned[1]} kept: the host's own file, never pushed from this laptop (remove it there to let this laptop's login replace it)`;
  const pair = /^(.*) pair-kept$/.exec(kept);
  if (pair) return `${pair[1]} not sent: the host's other ~/.aws file is its own, and the two only change together`;
  const alone = /^(.*) pair-incomplete$/.exec(kept);
  if (alone) return `${alone[1]} is not on the host, so its other ~/.aws file stays as it is: the two only change together, and nothing is added there`;
  if (kept === "~/.aws other-profiles") return "~/.aws kept: the host holds another set of AWS profiles than this machine's setting for it, and its files and its setting stay as they are (cast hosts logins <host> shows both)";
  if (kept.endsWith(" not-there")) return `${kept.slice(0, -" not-there".length)} login not there, so not added`;
  const held = /^(.*) held$/.exec(kept);
  if (held) return `${held[1]} kept: the host keeps its records (its never-touch list, cast ws hold), so a push deletes nothing there`;
  const env = /^(.*) env-held$/.exec(kept);
  if (env) return `${env[1]} in the host's ~/.claude/settings.json kept as it is: the host keeps its records (its never-touch list, cast ws hold), so a push removes no key there and overwrites none that no laptop is known to have put there`;
  const pinned = /^(.*) host-profile$/.exec(kept);
  if (pinned) return `${pinned[1]} kept: the host was given its own AWS profiles by a newer change on another machine (cast hosts logins <host> shows and changes this machine's setting)`;
  return `${kept} — the host's copy is newer, so it stays`;
}

/** The per-source lines `cast hosts wake` / `sync-auth` print for the logins push. */
export function loginsReportLines(r: AgentLoginsReport | undefined): string[] {
  if (!r) return ["agent logins: not pushed"];
  const lines: string[] = [];
  lines.push(r.receiver?.said ? `agent logins: ${r.receiver.said}` : r.pushed ? `agent logins: pushed ${r.shipped || "nothing"}` : `agent logins: not pushed${r.reason ? ` (${r.reason})` : ""}`);
  lines.push(`claude credential: ${r.claude.pushed ? r.claude.said ?? "pushed" : `not pushed (${r.claude.reason ?? "unknown"})`}`);
  for (const k of r.kept) lines.push(keptLoginNote(k, r.macs));
  for (const sk of r.skipped) lines.push(`skipped ${sk.id}: ${sk.reason}`);
  return lines;
}
