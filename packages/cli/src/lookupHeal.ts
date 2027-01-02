/** When a daemon that cannot look up host names restarts itself (daemon.ts healLookups). */
import { isIP } from "node:net";
import { execFile } from "./proc.js";

export const LOOKUP_OUTAGE_MS = 5 * 60_000;
/** Between two looks from a fresh process, so an offline machine starts one small child in five minutes. */
export const LOOKUP_CHECK_EVERY_MS = 5 * 60_000;
/** Between two restarts, whichever self-heal made the last one. */
export const LOOKUP_HEAL_COOLDOWN_MS = 30 * 60_000;

const LOOKUP_ERRORS = new Set(["EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "ENOTFOUND", "ESERVFAIL"]);

/** What a failed request says about the lookup of its host. A timeout says nothing: it may have hung before or after. */
export function lookupVerdict(err: unknown): "failed" | "works" | "unknown" {
  const e = err as { name?: string; code?: unknown; cause?: { code?: unknown } } | undefined;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "unknown";
  return LOOKUP_ERRORS.has(String(e?.cause?.code ?? e?.code)) ? "failed" : "works";
}

export function lookupCheckDue(downForMs: number, sinceCheckMs: number, sinceHealMs: number): boolean {
  return downForMs >= LOOKUP_OUTAGE_MS && sinceCheckMs >= LOOKUP_CHECK_EVERY_MS && sinceHealMs >= LOOKUP_HEAL_COOLDOWN_MS;
}

/** The system's own lookup tool, a process with no state of ours. dscacheutil exits 0 without an answer, so the answer decides. */
export function freshProcessResolves(host: string, [tool, ...args]: string[] = process.platform === "darwin" ? ["dscacheutil", "-q", "host", "-a", "name"] : ["getent", "ahosts"]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(tool!, [...args, host], { timeout: 20_000, killSignal: "SIGKILL" }, (err, stdout) =>
      resolve(!err && String(stdout).split(/\s+/).some((word) => isIP(word) !== 0)));
  });
}
