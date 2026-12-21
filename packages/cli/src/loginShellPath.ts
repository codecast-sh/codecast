// The user's login shell PATH, for processes launchd starts. A LaunchAgent
// inherits launchd's bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), so the daemon
// and every agent it starts miss what the user's shell profile adds: Homebrew,
// nvm, asdf, mise, a custom prefix. `cast start` captures the PATH an
// interactive login shell ends up with and records it in the config dir; the
// daemon launcher (supervision.ts) puts it ahead of the inherited PATH before
// it execs the daemon, so a new shell setup reaches the daemon on its next
// start without rewriting the launcher. A daemon no service manager runs gets
// the same order from withLoginShellPath.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "./proc.js";
import { defaultConfigDir } from "./config/configDir.js";

export const LOGIN_PATH_FILENAME = "login-path";
const MARK = "__CAST_LOGIN_PATH__";
const CAPTURE_TIMEOUT_MS = 5_000;
/** Minimum time between login shell captures, including failed attempts. */
const REFRESH_MS = 60 * 60 * 1000;
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const LOGIN_ENV_VARS = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "ZDOTDIR", "XDG_CONFIG_HOME"];

/** The PATH between the markers, or null. Profiles print banners, so only the marked line counts. */
export function parseCapturedPath(stdout: string): string | null {
  const m = stdout.match(new RegExp(`${MARK}(.*?)${MARK}`));
  const value = m?.[1]?.trim();
  return value && value.includes("/") ? value : null;
}

/** Run the user's shell as an interactive login shell and read back its PATH.
 *  It starts from what a login hands a shell, not from the caller's env: a
 *  profile that adds a folder only when it is missing would otherwise keep the
 *  order of the agent's PATH that ran cast. */
export function captureLoginShellPath(shell = os.userInfo().shell || process.env.SHELL): string | null {
  if (!shell || process.platform === "win32") return null;
  const result = spawnSync(shell, ["-ilc", `printf '%s%s%s\\n' ${MARK} "$PATH" ${MARK}`], {
    encoding: "utf8",
    timeout: CAPTURE_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    // TERM=dumb quiets prompt themes; TMUX set keeps an rc file that attaches
    // tmux in every interactive shell from doing it here.
    env: {
      ...Object.fromEntries(LOGIN_ENV_VARS.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
      PATH: SYSTEM_PATH,
      TERM: "dumb",
      TMUX: "codecast-login-path",
    },
  });
  return parseCapturedPath(String(result.stdout ?? ""));
}

/** Capture and record the login shell PATH, at most hourly. Never throws. */
export function recordLoginShellPath(dir = defaultConfigDir(), capture = captureLoginShellPath): void {
  const file = path.join(dir, LOGIN_PATH_FILENAME);
  const attempt = `${file}.attempt`;
  try {
    for (const recorded of [file, attempt]) {
      const stat = fs.statSync(recorded, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs < REFRESH_MS) return;
    }
    const value = capture();
    fs.mkdirSync(dir, { recursive: true });
    if (value) fs.writeFileSync(file, `${value}\n`, { mode: 0o600 });
    else fs.writeFileSync(attempt, "", { mode: 0o600 });
  } catch {}
}

/** `env` with the login shell's PATH ahead of its own, for a daemon started by
 *  whichever process found it down. Unchanged when no login PATH is known. */
export function withLoginShellPath(env: NodeJS.ProcessEnv, dir = defaultConfigDir()): NodeJS.ProcessEnv {
  let login = "";
  try { login = fs.readFileSync(path.join(dir, LOGIN_PATH_FILENAME), "utf8").split("\n")[0].trim(); } catch {}
  if (!login) return env;
  return { ...env, PATH: [...new Set(`${login}:${env.PATH ?? ""}`.split(":").filter(Boolean))].join(":") };
}
