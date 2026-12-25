// Claude Code SessionStart / UserPromptSubmit -> session-registry claim,
// installed to ~/.claude/hooks/session-register.sh.
import { HOOK_FIELDS_READ, HOOK_STATE_DIR } from "./hookJson.js";

/** Body of the claim write. Returns instead of exiting so the combined
 *  UserPromptSubmit script can keep going. Assumes SESSION_ID and CC_DIR. A
 *  SessionStart (HOOK_hook_event_name) always writes. */
export const SESSION_REGISTER_JOB = `
session_register_job() {
# A session on the SDK backend has no terminal, and the claim below is written
# only for a process with a TTY: skip the \`ps\` walk that could never find one.
[ "\${CODECAST_SDK_SESSION:-}" = "1" ] && return 0
REGISTRY_DIR="$CC_DIR/session-registry"
# Fast path for UserPromptSubmit: a live claim for this session already names
# the process. Re-walking \`ps\` four times on every prompt is what stacked
# with python3 startup to blow the hook timeout. SessionStart skips it: a new
# process for a session is the one to deliver to, even while an older copy of
# the same session is still alive (a second \`cast resume\` on this machine).
# Keeping the old claim sent every delivery to the stale copy's terminal.
if [ "\${HOOK_hook_event_name:-}" != "SessionStart" ] && [ -f "$REGISTRY_DIR/$SESSION_ID.json" ]; then
  # The claim is one line (the echo below), read with a builtin: this runs on
  # every prompt.
  CLAIM=
  IFS= read -r CLAIM <"$REGISTRY_DIR/$SESSION_ID.json" 2>/dev/null || true
  OLD_PID=\${CLAIM#*\\"pid\\":}
  OLD_PID=\${OLD_PID%%,*}
  OLD_PID=\${OLD_PID%%\\}*}
  case "\$OLD_PID" in
    ''|*[!0-9]*) ;;
    *)
      if kill -0 "\$OLD_PID" 2>/dev/null; then
        return 0
      fi
      ;;
  esac
fi

# Walk up to find the agent process PID (claude, or grok running claude hooks)
CLAUDE_PID=""
CHECK_PID=\$PPID
for _ in 1 2 3 4; do
  [ -z "\$CHECK_PID" ] || [ "\$CHECK_PID" = "1" ] && break
  CMD=$(ps -o comm= -p "\$CHECK_PID" 2>/dev/null)
  if echo "\$CMD" | grep -qiE 'claude|grok|2\\.1\\.' 2>/dev/null; then
    CLAUDE_PID=\$CHECK_PID
    break
  fi
  CHECK_PID=$(ps -o ppid= -p "\$CHECK_PID" 2>/dev/null | tr -d ' ')
done

[ -z "\$CLAUDE_PID" ] && return 0

TTY=$(ps -o tty= -p "\$CLAUDE_PID" 2>/dev/null | tr -d ' ')
[ -z "\$TTY" ] || [ "\$TTY" = "??" ] && return 0

mkdir -p "$REGISTRY_DIR"
# launch_token: which LAUNCH wrote this claim. The daemon stamps it into the
# pane env at every spawn and resume, so a claim carrying a superseded token
# names a process the pane has already replaced (ct-49532). Empty for a session
# codecast did not launch, which stays as unfenced as it was before.
# Written beside the claim and renamed over it: a hook killed mid-write would
# leave an empty claim, and one unreadable claim stops the daemon's strict read
# (hookClaimsForPid, fresh) for every process on the machine.
CLAIM_TMP="$REGISTRY_DIR/$SESSION_ID.json.$$.tmp"
echo "{\\"pid\\":\$CLAUDE_PID,\\"tty\\":\\"\$TTY\\",\\"ts\\":$(date +%s),\\"term\\":\\"\${TERM_PROGRAM:-unknown}\\",\\"launch_token\\":\\"\${CODECAST_LAUNCH_TOKEN:-}\\"}" > "$CLAIM_TMP" && mv -f "$CLAIM_TMP" "$REGISTRY_DIR/$SESSION_ID.json"
}
`;

export const SESSION_REGISTER_HOOK = `#!/bin/bash
# Registers session-to-PID/TTY mapping for codecast daemon process discovery
set -uo pipefail
${HOOK_STATE_DIR}

INPUT=$(dd bs=65536 count=1 2>/dev/null || true)
[ -n "$INPUT" ] || INPUT=""

${HOOK_FIELDS_READ}

# Claude sends snake_case (session_id); grok runs these same hooks (it imports
# ~/.claude/settings.json) with a camelCase envelope (sessionId) and also exports
# GROK_SESSION_ID — accept all three so the claim is written for either client.
SESSION_ID="\${HOOK_session_id:-}"
[ -z "$SESSION_ID" ] && SESSION_ID="\${HOOK_sessionId:-}"
[ -z "$SESSION_ID" ] && SESSION_ID="\${GROK_SESSION_ID:-}"
[ -z "$SESSION_ID" ] && exit 0
case "$SESSION_ID" in
  ""|[!A-Za-z0-9_-]*|*[!A-Za-z0-9._-]*) exit 0 ;;
esac
[ \${#SESSION_ID} -le 128 ] || exit 0

# A headless run (\`claude -p\`) inherits the CODECAST_CONVERSATION_ID of the
# session whose Bash started it, detached or not, while Claude Code gives the
# run its own session id. Declare that conversation as the run's parent so the
# daemon nests it there even when the process is gone or reparented before the
# daemon looks (spawnParents.ts). A declaration \`cast exec\` wrote first wins.
# A resumed session already has its conversation, so only a fresh run declares.
PARENT_CONV="\${CODECAST_CONVERSATION_ID:-}"
case "\${CLAUDE_CODE_ENTRYPOINT:-}:\${HOOK_source:-}" in
  sdk-cli:resume|sdk-ts:resume|sdk-py:resume) ;;
  sdk-cli:*|sdk-ts:*|sdk-py:*)
    case "$PARENT_CONV" in
      ""|*[!A-Za-z0-9]*) ;;
      *)
        DECL_DIR="$CC_DIR/spawn-parents"
        if [ ! -f "$DECL_DIR/$SESSION_ID.json" ]; then
          mkdir -p "$DECL_DIR"
          # The session waits for this hook to exit: sweep old declarations beside it, not before it.
          (find "$DECL_DIR" -name '*.json' -mtime +7 -delete) >/dev/null 2>&1 </dev/null &
          echo "{\\"parent_conversation_id\\":\\"$PARENT_CONV\\",\\"ts\\":$(date +%s)000}" > "$DECL_DIR/$SESSION_ID.json"
        fi
        ;;
    esac
    ;;
esac

# Claude Code exports its own entrypoint (sdk-ts, cli) to every Bash command,
# and a \`claude -p\` started there inherits it instead of recording sdk-cli.
# Its transcript then reads as an SDK session or a person typing, the daemon
# cannot tell it is a program's run (headlessRuns.ts), and a run it cannot
# attribute lands as an inbox card (67 at once from a line station, Nov 30).
# Claude Code sources CLAUDE_ENV_FILE (SessionStart only) before each command.
if [ -n "\${CLAUDE_ENV_FILE:-}" ]; then
  # The snapshot restores personal aliases before this file. With g=git,
  # defining g() would redefine git and recurse. Keep the functions and exports.
  printf '%s\\n' 'unset CLAUDE_CODE_ENTRYPOINT' '\\builtin unalias -a 2>/dev/null || true' >> "$CLAUDE_ENV_FILE" 2>/dev/null || true
fi

${SESSION_REGISTER_JOB}
session_register_job
`;
