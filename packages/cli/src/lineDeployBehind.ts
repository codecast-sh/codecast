// How far the line's deploy target is behind main, in words for `cast line deploy` (ct-114502): the sha it runs
// against main's head, and the deploys that failed since it went live with the line that says why. A stage with no
// waiting fix says every shipped fix is live only when production runs main's last commit for it.

import type { DeployTargetBehind } from "@codecast/shared/contracts/lineDeploy";

const short = (sha: string | null) => (sha ? sha.slice(0, 10) : "an unknown commit");

/** Whether production runs main's head as far as its target's paths go, with nothing failed since. */
export function productionCurrent(p: DeployTargetBehind | null | undefined): boolean {
  return !!p && p.behind === 0 && p.failed === 0;
}

/** The lines for the target, empty when it runs main and nothing failed. */
export function formatBehind(p: DeployTargetBehind | null | undefined, now = Date.now()): string[] {
  if (!p || productionCurrent(p)) return [];
  const read = p.read_at ? `, read ${Math.max(0, Math.round((now - p.read_at) / 60_000))} min ago` : ", by its last live deploy";
  const gap = p.behind === null ? `which is not a commit on ${p.repository}'s main as codecast has read it`
    : p.behind === 0 ? "main's last commit for it"
    : `${p.behind} commit${p.behind === 1 ? "" : "s"} behind main (${short(p.head_sha)})`;
  const out = [`${p.target} runs ${short(p.live_sha)}${read}: ${gap}.`];
  if (p.failed) {
    out.push(`${p.failed} deploy${p.failed === 1 ? "" : "s"} failed since it went live${p.failed > p.failures.length ? `, the newest ${p.failures.length}` : ""}:`);
    for (const f of p.failures) out.push(`  ${f.short_id}  ${short(f.sha)}  ${f.reason ?? "failed"}`);
  }
  return out;
}
