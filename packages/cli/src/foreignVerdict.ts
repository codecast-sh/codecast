import * as fs from "fs";
import * as path from "path";
import { judgeProcessIdentity, type ProcessSessionClaim } from "./sessionProcessMatcher.js";

/**
 * Judge a pid the claim index calls another session's, against the registry
 * files as they are now.
 *
 * The index can be a minute old. A process that moved to this session since (a
 * session copied in place) has registered it, but the index still names the one
 * it left. So when this session's own registration names the pid, the files
 * decide. If they cannot all be read, its own claim counts beside the indexed
 * ones, and a verdict against it stays unconfirmed: no ground for deleting the
 * registration.
 */
export async function settleForeignVerdict(args: Parameters<typeof judgeProcessIdentity>[0] & {
  pid: number;
  registryDir: string;
  isHookRegistration: (reg: unknown) => boolean;
  freshClaims: () => Promise<ProcessSessionClaim[] | null>;
}): Promise<ReturnType<typeof judgeProcessIdentity> & { confirmed: boolean }> {
  const { sessionId, pid } = args;
  let reg: any = null;
  try { reg = JSON.parse(fs.readFileSync(path.join(args.registryDir, `${sessionId}.json`), "utf-8")); } catch {}
  if (reg?.pid !== pid) return { ...judgeProcessIdentity(args), confirmed: false };
  const fresh = await args.freshClaims();
  const claims = (fresh ?? args.claims).filter((c) => c.sessionId !== sessionId);
  if (args.isHookRegistration(reg) && typeof reg.ts === "number") {
    // The fresh read drops the launch token; a superseded launch is still refused by it.
    claims.unshift({ sessionId, ts: reg.ts, ...(typeof reg.launch_token === "string" && reg.launch_token ? { launchToken: reg.launch_token } : {}) });
  }
  return { ...judgeProcessIdentity({ ...args, claims }), confirmed: fresh !== null };
}
