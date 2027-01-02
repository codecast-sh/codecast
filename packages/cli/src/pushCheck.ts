// Whether this machine may push to a repository, asked of the remote without pushing: `cast flow run --device auto` uses
// only a machine that says it can, and no run that lands a branch starts on one that says it cannot (convex
// lib/pushAccess.ts). Asked at start and then about once an hour, or twice after a no, for each
// repository this machine has a main checkout of, one at a time, and only once the server said it may: a machine kept
// for its records is never told so, and asks nobody.
import { gitRaw } from "./gitPlane.js";
import { GIT_PUSH } from "./gitPush.js";
import { gitEnvFor, isGitAuthError } from "./gitIdentity.js";

/** A sign-in that ends is a yes gone stale, and every run started on it until the next question is built for nothing (ct-123524). */
export const PUSH_CHECK_EVERY_MS = 60 * 60_000;
/** The wait after a question nothing answered (offline, a timeout). */
export const PUSH_CHECK_RETRY_MS = 60 * 60_000;
/** The wait after a no, which refuses runs: a key given access is seen well before the refusal is an hour old. */
export const PUSH_CHECK_NO_MS = 30 * 60_000;
/** A ref no repository has: the question names it, and nothing ever makes it. */
const NO_REF = "refs/heads/codecast-push-check";

/** True or false as the remote answers, undefined when it did not. `origin` is the address `root` pushes to, which a checkout
 *  may keep apart from the one it fetches from: a machine whose ssh key only reads codecast pushes it over https. */
export async function askPush(root: string, origin: string, git: typeof gitRaw = gitRaw): Promise<boolean | undefined> {
  // Over ssh, listing by the push side needs push access and reads one ref. Over https git ignores that option, so there
  // it is a dry push, which signs in as a push does and sends nothing.
  const args = /^https?:/i.test(origin)
    ? [...GIT_PUSH, "--dry-run", "--no-verify", "--quiet", "origin", `HEAD:${NO_REF}`]
    : ["ls-remote", "--upload-pack=git-receive-pack", origin, NO_REF];
  try {
    await git(root, args, { ...process.env, ...gitEnvFor(root), GIT_TERMINAL_PROMPT: "0" });
    return true;
  } catch (err) {
    const said = String((err as { stderr?: string })?.stderr || (err as Error)?.message || err);
    return isGitAuthError(said) || /read-only|write access/i.test(said) ? false : undefined;
  }
}

let allowed = false;
/** The server's word on whether this machine may ask (the resource report's answer). */
export function allowPushChecks(yes: boolean): void { allowed = yes; }

export class PushChecks {
  private known = new Map<string, { ok?: boolean; nextAt: number }>();
  private asking: Promise<void> | null = null;
  constructor(private ask: typeof askPush = askPush, private may: () => boolean = () => allowed) {}

  /** What the remote last said of `origin` (normalized). */
  of(origin: string | undefined): boolean | undefined { return origin ? this.known.get(origin)?.ok : undefined; }

  /** Ask what is due of `mains`, in the background; a round under way is let finish. */
  run(mains: ReadonlyArray<{ root: string; origin?: string; url?: string }>, now = Date.now()): Promise<void> {
    return (this.asking ??= this.round(mains, now).finally(() => { this.asking = null; }));
  }

  private async round(mains: ReadonlyArray<{ root: string; origin?: string; url?: string }>, now: number): Promise<void> {
    for (const m of mains) {
      if (!this.may()) return;
      if (!m.origin || !m.url || (this.known.get(m.origin)?.nextAt ?? 0) > now) continue;
      const ok = await this.ask(m.root, m.url).catch(() => undefined);
      // No answer keeps the last one: a network that is down says nothing about access.
      this.known.set(m.origin, { ok: ok ?? this.known.get(m.origin)?.ok, nextAt: now + (ok === undefined ? PUSH_CHECK_RETRY_MS : ok ? PUSH_CHECK_EVERY_MS : PUSH_CHECK_NO_MS) });
    }
  }
}
