// The push that moves the default branch at a direct landing (`cast ship land`, mergeStation.ts). With no token
// command it is the machine's own `git push origin`. With one (`--push-token-command`, a repository whose branch rules
// let only one GitHub App move it) the command prints an installation token, and this one push goes to the
// repository's https URL as that App: the token rides in an Authorization header set through GIT_CONFIG_COUNT
// environment variables, so it is never in argv, a remote URL or a file. Every other git call keeps the machine's login.

import { GIT_PUSH } from "../gitPush.js";
import type { Exec } from "../lineMerge.js";

type Ran = { status: number; stdout: string; stderr: string };

/** The environment that makes one git command send `token` to github.com as an App installation. */
export function tokenPushEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`, GIT_TERMINAL_PROMPT: "0" };
}

/** Push `tip` onto `into`; a refusal says why without ever printing what the token command printed. */
export function pushDefaultBranch(exec: Exec, at: string, o: { tip: string; into: string; repository?: string | null; tokenCommand?: string | null }): Ran {
  // Cut off at its time limit, a push can still have reached GitHub: 92ed12a242 was on main on 2026-12-30 while its
  // landing said nothing merged and spent ten more minutes sending the backend out again. The branch itself says.
  const sent = (push: Ran): Ran => {
    if (push.status === 0) return push;
    // Holding the commit is enough, being its tip is not needed: another push may have followed it.
    const holds = exec("git", ["fetch", "-q", "origin", `refs/heads/${o.into}`], at).status === 0
      && exec("git", ["merge-base", "--is-ancestor", o.tip, "FETCH_HEAD"], at).status === 0;
    return holds ? { ...push, status: 0 } : push;
  };
  const ref = `${o.tip}:refs/heads/${o.into}`;
  if (!o.tokenCommand) return sent(exec("git", [...GIT_PUSH, "origin", ref], at, { CODECAST_SHIP_PUSH: "1" }));
  if (!o.repository) return { status: 2, stdout: "", stderr: "no GitHub repository is named for this checkout's origin, so there is nowhere to push with the token" };
  const minted = exec("bash", ["-c", o.tokenCommand], at);
  const token = minted.stdout.trim().split("\n").pop()?.trim() ?? "";
  if (minted.status !== 0 || !token || /\s/.test(token)) {
    // Its last stderr line says why (the token itself only ever goes to stdout, which is never repeated).
    const said = minted.stderr.trim().split("\n").filter((l) => l.trim()).pop()?.trim().slice(0, 300);
    return { status: 2, stdout: "", stderr: `the push token command ${minted.status !== 0 ? `exited ${minted.status}` : "printed no token"}${said ? ` (${said})` : ""}, so nothing was pushed` };
  }
  return sent(exec("git", [...GIT_PUSH, `https://github.com/${o.repository}.git`, ref], at, { CODECAST_SHIP_PUSH: "1", ...tokenPushEnv(token) }));
}
