import { versionAtLeast } from "../../agentPreflight.js";
import type { MirrorStamp } from "./apply.js";

/** What the receiver in this cast does. See ApplyResult.capabilities. */
export const MIRROR_RECEIVER_CAPABILITIES = ["keeps-tracked", "keeps-host-work"] as const;

/** The first release whose receiver never deletes a file git tracks and never overwrites work the host has not committed (ct-117886, ct-117902). */
export const SAFE_RECEIVER_VERSION = "1.1.674";

/** Whether a receiver's answer (a --verify read or an apply result) says it keeps tracked files. */
export function receiverKeepsTracked(answer: { capabilities?: string[] } | null | undefined): boolean {
  return !!answer?.capabilities?.includes("keeps-tracked");
}

/**
 * Why nothing may be sent to the host that gave this --verify answer, or null.
 * The receiver is what protects the host's files, so one on an older cast gets
 * no push. 1.1.674 has the protection but not yet the capability that names
 * it, so its version speaks for it; a cast run from source has the capability,
 * whatever version it reports. A null answer is a host with no cast, or one
 * too old to know the command or to answer it (a failed read throws instead).
 */
export function unsafeReceiver(answer: MirrorStamp | null): string | null {
  if (answer?.capabilities?.includes("keeps-host-work")) return null;
  const version = answer?.cast_version;
  if (version && versionAtLeast(version, SAFE_RECEIVER_VERSION)) return null;
  return `host cast older than ${SAFE_RECEIVER_VERSION} (${version ?? "it did not say its version"}) can delete or overwrite work there, so nothing was sent — cast hosts provision`;
}

export interface SshReply { code: number | null; stdout: string; stderr: string }

/** An older cast answers `unknown command` (or option); a box with no cast on PATH answers `not found` / exit 127. Both are cured by provisioning. */
export function castMissingOrOlder(reply: SshReply): boolean {
  return reply.code !== 255 && (reply.code === 127 || /unknown command|unknown option|error: unknown|not found/i.test(reply.stderr));
}

export function lastJsonLine(out: string): unknown {
  const line = out.trim().split("\n").reverse().find((l) => l.trimStart().startsWith("{"));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

/**
 * The stamp in a `cast --version; … --verify` reply, with the version of the
 * cast that answered. A read that failed throws its own error: the host may
 * be current. `strict` also refuses a missing cast and a reply that is no stamp.
 */
export function readVerifyReply(reply: SshReply, strict: boolean): MirrorStamp | null {
  if (reply.code !== 0) {
    if (strict) throw new Error(reply.stderr.trim() || `mirror verification failed (exit ${reply.code})`);
    if (castMissingOrOlder(reply)) return null;
    const brief = reply.stderr.trim().split("\n").filter(Boolean).pop()?.slice(0, 160);
    throw new Error(`reading the host's mirror stamp failed (exit ${reply.code ?? "signal"})${brief ? `: ${brief}` : ""}`);
  }
  const parsed = lastJsonLine(reply.stdout) as MirrorStamp | null;
  if (parsed && typeof parsed.hash === "string") {
    // The line that is a version and nothing else: a login banner names versions too.
    const version = reply.stdout.split("\n").map((l) => l.trim()).reverse().find((l) => /^\d+\.\d+\.\d+$/.test(l));
    return version ? { ...parsed, cast_version: version } : parsed;
  }
  if (strict && parsed) throw new Error("receiver returned an invalid mirror stamp");
  return null;
}
