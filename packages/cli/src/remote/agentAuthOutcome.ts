/** What an agent login push came to, read from the receiver's output (agentAuthReceiver.py.ts, renewOnly.py.ts). */

import { SHARED_HOST_REFUSAL, SHARED_HOST_REFUSED_STATUS } from "./sharedHostGuard.js";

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
  /** The machine kept for its records runs Claude or Codex through Amazon Bedrock, so its AWS login counts as theirs (recordsLogins.ts). */
  wantsAws?: boolean;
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
  return {
    pushed: true,
    kept: list(field("kept")).map((k) => k.replace(/:/g, " ")),
    files: Number(field("files")) || 0,
    deleted: Number(field("deleted")) || 0,
    env: list(field("env")),
    trust: Number(field("trust")) || 0,
    ...(errors.length ? { errors } : {}),
    ...(lines.includes("wants:aws") ? { wantsAws: true } : {}),
    ...(lines.includes("settings:unparseable") ? { unparseableSettings: true } : {}),
  };
}
