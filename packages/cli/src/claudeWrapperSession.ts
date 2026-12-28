// Which session a `cast claude` launch runs, and what the wrapper tells the server about it.
//
// The wrapper names the session itself (`--session-id`) or reads the id from its arguments. It never learns one by
// watching ~/.claude/projects: every session of the machine writes there, and taking the first file that changed gave a
// stranger's conversation to this launch and this launch's id to the stranger (ct-120169). When the arguments leave the
// choice to claude (`--continue`, the resume picker), the wrapper knows no id and says nothing: the daemon follows that
// session as it follows any plain `claude`.
import { randomUUID } from "crypto";

export interface WrappedClaude {
  /** What claude is started with. */
  args: string[];
  /** The session it will run, or null when only claude can tell. */
  sessionId: string | null;
}

const SESSION_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Calls of claude that start no session here. A prompt or a flag's value that is exactly one of these words is taken for
 *  the command too, which costs only the wrapper's own registration. */
const COMMANDS = new Set([
  "accept-program", "agents", "attach", "auth", "auto-mode", "config", "doctor", "gateway", "import", "install", "kill", "logs", "mcp", "migrate-installer",
  "plugin", "plugins", "project", "purge", "remote-control", "respawn", "rm", "setup-token", "stop", "ultrareview", "update", "upgrade",
]);
/** Flags that hand the session to something else, or print and exit. */
const ELSEWHERE = new Set(["-h", "--help", "-v", "--version", "--cloud", "--remote", "--desktop", "--teleport", "--bg", "--background"]);

export function wrapClaudeArgs(args: readonly string[], newId: () => string = randomUUID): WrappedClaude {
  const end = args.indexOf("--");
  const own = end === -1 ? args : args.slice(0, end);
  const names = (flag: string) => own.some((a) => a === flag || a.startsWith(`${flag}=`));
  // The id after a flag, "" when the flag stands without one.
  const idAfter = (flags: string[]): string | undefined => {
    for (const [i, a] of own.entries()) {
      const flag = flags.find((f) => a === f || a.startsWith(`${f}=`));
      if (!flag) continue;
      const value = a === flag ? own[i + 1] : a.slice(flag.length + 1);
      return value && SESSION_ID_RE.test(value) ? value.toLowerCase() : "";
    }
    return undefined;
  };
  const asGiven = (sessionId: string | null): WrappedClaude => ({ args: [...args], sessionId });

  if (own.some((a) => COMMANDS.has(a) || ELSEWHERE.has(a.split("=")[0]))) return asGiven(null);
  const pinned = idAfter(["--session-id"]);
  if (pinned !== undefined) return asGiven(pinned || null);
  // Short flags can be written together (`-pc`).
  const short = own.filter((a) => /^-[a-zA-Z]+$/.test(a)).join("");
  const resumes = names("--resume") || names("-r") || names("--from-pr") || names("--continue") || /[cr]/.test(short);
  if (resumes && !names("--fork-session")) return asGiven(idAfter(["--resume", "-r"]) || null);
  const sessionId = newId();
  return { args: ["--session-id", sessionId, ...args], sessionId };
}

type Backend = {
  query(name: any, args: Record<string, unknown>): Promise<any>;
  mutation(name: any, args: Record<string, unknown>): Promise<any>;
};

const HEARTBEAT_MS = 30_000;
const LINK_CHECK_MS = 3_000;

/** Registers the session, keeps it alive, and joins it to its conversation once the daemon has made one under the same
 *  id. Messages reach the session through the daemon. `stop(true)` also takes the registration back. */
export async function manageClaudeSession(opts: {
  client: Backend;
  sessionId: string;
  apiToken: string;
  tmuxSession?: string;
  log: (line: string) => void;
}): Promise<{ stop(unregister?: boolean): Promise<void> }> {
  const { client, sessionId, apiToken, log } = opts;
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.mutation(`managedSessions:${name}`, { session_id: sessionId, ...args, api_token: apiToken });
  try {
    await call("registerManagedSession", { pid: process.pid, tmux_session: opts.tmuxSession });
    log(`Registered managed session${opts.tmuxSession ? ` (tmux: ${opts.tmuxSession})` : ""}`);
  } catch (err) {
    log(`Warning: Failed to register managed session: ${err}`);
  }

  const heartbeat = setInterval(() => void call("heartbeat").catch(() => {}), HEARTBEAT_MS);
  let checking = false;
  const link = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const found = await client.query("managedSessions:getConversationBySessionId", { claude_session_id: sessionId, api_token: apiToken });
      // The lookup can answer through an older link; only a conversation that carries this very id is this session's.
      if (found?.session_id !== sessionId) return;
      await call("updateSessionConversation", { conversation_id: found.conversation_id });
      clearInterval(link);
      log(`Linked managed session to conversation ${found.conversation_id}`);
    } catch (err) {
      log(`Failed to link conversation: ${err}`);
    } finally {
      checking = false;
    }
  }, LINK_CHECK_MS);

  return {
    async stop(unregister = false) {
      clearInterval(heartbeat);
      clearInterval(link);
      if (!unregister) return;
      try {
        await call("unregisterManagedSession");
        log(`Unregistered managed session`);
      } catch (err) {
        log(`Warning: Failed to unregister session: ${err}`);
      }
    },
  };
}
