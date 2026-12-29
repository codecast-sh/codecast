// A push deploy's own status on GitHub (`live = "github-status:<context>"`), read by Deploy's wait (awaitDeploy.ts). The
// server records such a deploy from GitHub's events, which can reach it half an hour late: the web was live at 22:49 on
// 2026-12-29 and unrecorded at 23:07, and a wait like that one ended as "Deploy stuck" with the change live.

/** The first of `shas` GitHub shows a success of `context` on and that carries the merged commit, else null. */
export async function liveOnGitHub(context: string, shas: string[], io: { statusPassed?: (sha: string, context: string) => Promise<boolean>; carries: (sha: string) => Promise<boolean> }): Promise<string | null> {
  for (const at of new Set(shas)) if ((await io.statusPassed?.(at, context)) && (await io.carries(at))) return at;
  return null;
}

/** `gh` arguments printing a commit's latest status per context, one `state<tab>context` a line. */
export const statusArgs = (repository: string, sha: string) => ["api", `repos/${repository}/commits/${sha}/status`, "--jq", ".statuses[] | [.state, .context] | @tsv"];

export const statusIn = (r: { code: number; out: string }, context: string) => r.code === 0 && r.out.split("\n").includes(`success\t${context}`);
