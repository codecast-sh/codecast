// Claude Code PreToolUse -> Codecast-Session trailer, installed to
// ~/.claude/hooks/codecast-session-trailer.sh (HARNESS_HOOKS).
//
// It runs before every tool call, so the script itself only screens: a Bash
// call whose input mentions both "git" and "commit" goes to
// `cast _session-trailer` (sessionTrailer.ts), which decides and prints the
// rewrite; everything else exits in the shell without starting a process.
// A Bash call that reads a file's history (`git log`, `git blame`) goes to
// `cast _history-priorities` (historyPriorities.ts), which answers with the
// person's priorities those commits served, once per session behind them; a
// command both screens match tries the trailer first and reads history when
// the trailer rewrote nothing.
// It also guards SendMessage: once this machine has promoted a subagent to
// its own process (subagentPromotion.ts), a SendMessage call goes to the same
// verb, which refuses one addressed to a promoted agent. That screen comes
// before the trailer's opt-out, which turns off only the trailer.
// Every failure exits 0 with no output, which Claude Code reads as "run the
// command unchanged": the trailer is never a reason for a commit to fail.
import { FIND_CAST_SH } from "./cloud/ghWrapper.js";
import type { CODECAST_HOOK_SCRIPTS } from "./codecastOwned.js";
import { HOOK_STATE_DIR } from "./config/configDir.js";
import { PROMOTED_AGENTS_FILE } from "./subagentPromotion.js";

export const SESSION_TRAILER_HOOK_FILE = "codecast-session-trailer.sh" satisfies (typeof CODECAST_HOOK_SCRIPTS)[number];

export const SESSION_TRAILER_HOOK = `#!/bin/bash
# Adds a Codecast-Session trailer to each git commit an agent runs, and names
# the priorities behind a file's history when an agent reads it (git log/blame).
# The trailer's off switch (CODECAST_SESSION_TRAILER=0, git config
# codecast.sessionTrailer false, or cast config session_trailer false) turns
# off only the trailer; the history lookup runs only where priorities are on.
# Also refuses SendMessage to a subagent promoted to its own session.
IFS= read -r -d '' INPUT || true
TRAIL=
HIST=
case "$INPUT" in
  *'"tool_name":"SendMessage"'*)
    ${HOOK_STATE_DIR}
    [ -s "$CC_DIR/${PROMOTED_AGENTS_FILE}" ] || exit 0
    TRAIL=1
    ;;
  *'"tool_name"'*'"Bash"'*)
    # Each screen reads the command alone; the verbs parse it exactly.
    case "$INPUT" in
      *'"tool_input"'*git*commit*) case "\${CODECAST_SESSION_TRAILER:-}" in 0|false|off|no) ;; *) TRAIL=1 ;; esac ;;
    esac
    case "$INPUT" in
      *'"tool_input"'*git*' log '*|*'"tool_input"'*git*' blame '*) HIST=1 ;;
    esac
    [ -n "$TRAIL$HIST" ] || exit 0
    ;;
  *) exit 0 ;;
esac
${FIND_CAST_SH}
[ -n "$CAST" ] || exit 0
# A command both screens match ("git log --grep commit", a file named
# commitMessage.ts) goes to the trailer first; when that rewrites nothing, it is
# a history read.
if [ -n "$TRAIL" ]; then
  OUT=$(printf '%s' "$INPUT" | "$CAST" _session-trailer)
  if [ -n "$OUT" ] || [ -z "$HIST" ]; then [ -z "$OUT" ] || printf '%s\\n' "$OUT"; exit 0; fi
fi
# Reading a file's history: name the person's priorities its commits served.
"$CAST" _history-priorities "$INPUT"
exit 0
`;
