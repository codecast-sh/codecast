/**
 * Who can read a repository's remote: asked of its server the way a stranger's
 * git would ask, with no credential at all. A snapshot push (wipSnapshot.ts)
 * goes only where reading needs a sign-in.
 */

import { execFile } from "./proc.js";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ASK_TIMEOUT_MS = 10_000;

/** "unknown" is every answer that is not clearly one of the others: a server that does not reply, a page that is not git's. */
export type RemoteReaders = "anyone" | "signed_in" | "unknown";

/**
 * The https address a stranger would clone from, for any way of writing a
 * remote; "local" for a folder on this machine, null when there is none.
 * `hostOf` turns an ssh host alias into its real name.
 */
export async function anonymousUrl(remote: string, hostOf: (alias: string) => Promise<string> = sshHostname): Promise<string | "local" | null> {
  const url = remote.trim();
  if (/^file:\/\//i.test(url) || url.startsWith("/") || /^\.{1,2}\//.test(url)) return "local";
  const web = url.match(/^(https?):\/\/(?:[^@/]*@)?([^/]+)\/(.+)$/i);
  if (web) return address(`${web[1]!.toLowerCase()}://${web[2]}`, web[3]!);
  const ssh = url.match(/^(?:ssh|git\+ssh):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)(?::\d+)?\/(.+)$/i) ?? (url.includes("://") ? null : url.match(/^(?:[^@/]*@)?([^:/]+):(?!\/\/)(.+)$/));
  if (!ssh) return null;
  // The hosts that also take ssh on port 443 answer https under their plain name.
  const host = (await hostOf(ssh[1]!)).replace(/^(?:alt)?ssh\.(?=(?:github|gitlab)\.com$|bitbucket\.org$)/i, "");
  return address(`https://${host}`, ssh[2]!);
}

function address(origin: string, repo: string): string {
  const name = repo.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return `${origin}/${name}.git`;
}

/** The name ssh would connect to, so an alias from the person's ssh config is asked as the real host. */
async function sshHostname(alias: string): Promise<string> {
  if (alias.startsWith("-")) return alias;
  try {
    const { stdout } = await execFileAsync("ssh", ["-G", alias], { encoding: "utf-8", timeout: ASK_TIMEOUT_MS });
    return stdout.match(/^hostname (.+)$/m)?.[1]?.trim() || alias;
  } catch {
    return alias;
  }
}

/** Who can read the repository at one remote address. */
export async function readersOf(remote: string, fetchImpl: typeof fetch = fetch, hostOf?: (alias: string) => Promise<string>): Promise<RemoteReaders> {
  if (/^git:\/\//i.test(remote.trim())) return "anyone"; // that protocol has no sign-in
  const url = await anonymousUrl(remote, hostOf);
  if (url === "local") return "signed_in"; // a folder: reading it takes an account on this machine
  if (!url) return "unknown";
  try {
    const res = await fetchImpl(`${url}/info/refs?service=git-upload-pack`, { credentials: "omit", signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    void res.body?.cancel().catch(() => {});
    if (res.status === 401) return "signed_in";
    return res.ok && (res.headers.get("content-type") ?? "").startsWith("application/x-git-upload-pack") ? "anyone" : "unknown";
  } catch {
    return "unknown";
  }
}

/** Who can read what a push to `remote` (a name or an address) publishes: the widest answer over its push addresses. */
export async function remoteReaders(cwd: string, remote: string, fetchImpl?: typeof fetch): Promise<RemoteReaders> {
  let urls: string[];
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "remote", "get-url", "--push", "--all", remote], { encoding: "utf-8" });
    urls = stdout.split("\n").map((u) => u.trim()).filter(Boolean);
  } catch {
    urls = [remote]; // not a configured remote: git pushes to it as an address
  }
  const answers = await Promise.all(urls.map((u) => readersOf(u, fetchImpl)));
  return answers.includes("anyone") ? "anyone" : answers.length && answers.every((a) => a === "signed_in") ? "signed_in" : "unknown";
}
