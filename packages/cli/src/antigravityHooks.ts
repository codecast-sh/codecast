// Antigravity CLI (`agy`) lifecycle hooks in ~/.gemini/config/hooks.json:
//   - codecast-status: PreInvocation -> "working", Stop -> "idle" (instant turn
//     status updates to the daemon's /hook/status endpoint, matching Claude).
//   - codecast-session-trailer: PreToolUse on run_command -> rewrites `git commit`
//     to carry the Codecast-Session trailer via `overwrite.CommandLine`, matching
//     Claude's codecast-session-trailer.sh.
//
// Scripts live under ~/.codecast/hooks/ (codecast-owned, so isCodecastHookCommand
// recognizes them and cloud mirror skips them). Every installer is a no-op when
// ~/.gemini/antigravity-cli is absent, so machines without agy are untouched.
//
// Antigravity's hooks.json format (verified against agy 1.6.3 hooks.md):
// top-level object mapping named hooks -> event arrays (PreInvocation/Stop/
// SessionStart are flat handler arrays; PreToolUse/PostToolUse are matcher
// groups `{ matcher, hooks: [...] }`). Stdout is parsed strictly as protojson.

import * as fs from "fs";
import * as path from "path";
import { editHarnessJson, removeHarnessFile, writeHarnessFile } from "./harness.js";
import { codecastHooksDir } from "./stableContextHooks.js";
import { CODECAST_STATUS_EMIT } from "./statusHook.js";
import { HOOK_STATE_DIR } from "./hookJson.js";
import { FIND_CAST_SH } from "./cloud/ghWrapper.js";

export const ANTIGRAVITY_STATUS_HOOK_FILE = "antigravity-status.sh";
export const ANTIGRAVITY_TRAILER_HOOK_FILE = "antigravity-session-trailer.sh";

export const ANTIGRAVITY_STATUS_HOOK_NAME = "codecast-status";
export const ANTIGRAVITY_TRAILER_HOOK_NAME = "codecast-session-trailer";

export function antigravityHooksJsonPath(home: string = process.env.HOME || ""): string {
  return path.join(home, ".gemini", "config", "hooks.json");
}

export function hasAntigravityInstall(home: string = process.env.HOME || ""): boolean {
  return fs.existsSync(path.join(home, ".gemini", "antigravity-cli"));
}

const ANTIGRAVITY_STATUS_AWK = String.raw`
function str(key,    k, i, s, j, c, out) {
  k = "\"" key "\""
  i = index(buf, k)
  if (!i) return ""
  s = substr(buf, i + length(k))
  sub(/^[[:space:]]*:[[:space:]]*/, "", s)
  if (substr(s, 1, 1) != "\"") return ""
  s = substr(s, 2)
  out = ""
  for (j = 1; j <= length(s); j++) {
    c = substr(s, j, 1)
    if (c == "\\") { j++; out = out substr(s, j, 1); continue }
    if (c == "\"") break
    out = out c
  }
  return out
}
{ buf = buf $0 }
END {
  OFS = "\037"
  print str("conversationId"), str("hookEventName")
}
`.trim();

/** Bash status hook for agy PreInvocation and Stop events. Reads conversationId
 *  and hookEventName from stdin JSON with one awk pass (matching statusHook.ts),
 *  reports working/idle to the daemon via CODECAST_STATUS_EMIT, and prints `{}`
 *  on stdout (strict protojson). */
export const ANTIGRAVITY_STATUS_HOOK = `#!/bin/bash
# Reports Antigravity CLI lifecycle events (PreInvocation, Stop) to codecast daemon
set -uo pipefail
${HOOK_STATE_DIR}

INPUT=$(dd bs=65536 count=1 2>/dev/null || true)
if [ -z "$INPUT" ]; then
  printf '{}\\n'
  exit 0
fi

IFS=$'\\037' read -r SESSION_ID HOOK_EVENT <<EOF
$(printf '%s' "$INPUT" | awk '
${ANTIGRAVITY_STATUS_AWK}
')
EOF

case "$SESSION_ID" in
  ""|[!A-Za-z0-9_-]*|*[!A-Za-z0-9._-]*)
    printf '{}\\n'
    exit 0
    ;;
esac
[ \${#SESSION_ID} -le 128 ] || { printf '{}\\n'; exit 0; }

${CODECAST_STATUS_EMIT}

STATUS=""
TURN_COMPLETED_AT=""
case "$HOOK_EVENT" in
  PreInvocation)
    STATUS="working"
    ;;
  Stop)
    STATUS="idle"
    TURN_COMPLETED_AT=$(date +%s)
    ;;
  *)
    printf '{}\\n'
    exit 0
    ;;
esac

codecast_status_emit
printf '{}\\n'
exit 0
`;

/** Bash PreToolUse hook for agy run_command: screens cheaply for `git`+`commit`
 *  in shell and delegates to `cast _session-trailer` only when matched. */
export const ANTIGRAVITY_TRAILER_HOOK = `#!/bin/bash
# Adds a Codecast-Session trailer to each git commit an Antigravity agent runs.
IFS= read -r -d '' INPUT || true
case "\${CODECAST_SESSION_TRAILER:-}" in
  0|false|off|no) printf '{}\\n'; exit 0 ;;
esac
case "$INPUT" in
  *'"run_command"'*git*commit*) ;;
  *) printf '{}\\n'; exit 0 ;;
esac
${FIND_CAST_SH}
if [ -z "$CAST" ]; then
  printf '{}\\n'
  exit 0
fi
OUT=$(printf '%s' "$INPUT" | "$CAST" _session-trailer 2>/dev/null || true)
if [ -n "$OUT" ]; then
  printf '%s\\n' "$OUT"
else
  printf '{}\\n'
fi
exit 0
`;

export function installAntigravityStatusHook(home: string = process.env.HOME || ""): void {
  if (!hasAntigravityInstall(home)) return;
  try {
    const hookFile = path.join(codecastHooksDir(), ANTIGRAVITY_STATUS_HOOK_FILE);
    writeHarnessFile(hookFile, ANTIGRAVITY_STATUS_HOOK, "hooks", { mode: 0o755, executable: true });
    editHarnessJson(antigravityHooksJsonPath(home), "hooks", (config) => {
      config[ANTIGRAVITY_STATUS_HOOK_NAME] = {
        PreInvocation: [{ type: "command", command: hookFile, timeout: 10 }],
        Stop: [{ type: "command", command: hookFile, timeout: 10 }],
      };
    });
  } catch {
    // Optional enhancement.
  }
}

export function removeAntigravityStatusHook(home: string = process.env.HOME || ""): void {
  try { removeHarnessFile(path.join(codecastHooksDir(), ANTIGRAVITY_STATUS_HOOK_FILE), "hooks"); } catch {}
  try {
    editHarnessJson(antigravityHooksJsonPath(home), "hooks", (config) => {
      delete config[ANTIGRAVITY_STATUS_HOOK_NAME];
    }, { createIfMissing: false });
  } catch {}
}

export function installAntigravitySessionTrailerHook(home: string = process.env.HOME || ""): void {
  if (!hasAntigravityInstall(home)) return;
  try {
    const hookFile = path.join(codecastHooksDir(), ANTIGRAVITY_TRAILER_HOOK_FILE);
    writeHarnessFile(hookFile, ANTIGRAVITY_TRAILER_HOOK, "hooks", { mode: 0o755, executable: true });
    editHarnessJson(antigravityHooksJsonPath(home), "hooks", (config) => {
      config[ANTIGRAVITY_TRAILER_HOOK_NAME] = {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [{ type: "command", command: hookFile, timeout: 10 }],
          },
        ],
      };
    });
  } catch {
    // Optional enhancement.
  }
}

export function removeAntigravitySessionTrailerHook(home: string = process.env.HOME || ""): void {
  try { removeHarnessFile(path.join(codecastHooksDir(), ANTIGRAVITY_TRAILER_HOOK_FILE), "hooks"); } catch {}
  try {
    editHarnessJson(antigravityHooksJsonPath(home), "hooks", (config) => {
      delete config[ANTIGRAVITY_TRAILER_HOOK_NAME];
    }, { createIfMissing: false });
  } catch {}
}

/** Extract `(event, command)` pairs from a parsed Antigravity `~/.gemini/config/hooks.json`
 *  document (named top-level hook map -> flat or `{ matcher, hooks }` event arrays). */
export function parseAntigravityHooksDoc(doc: unknown): Array<{ event: string; command: string }> {
  const out: Array<{ event: string; command: string }> = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  for (const [, spec] of Object.entries(doc as Record<string, unknown>)) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec) || (spec as Record<string, unknown>).enabled === false) continue;
    for (const [event, entries] of Object.entries(spec as Record<string, unknown>)) {
      if (event === "enabled" || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rawHooks = (entry as Record<string, unknown>).hooks;
        const handlers = Array.isArray(rawHooks) ? rawHooks : [entry];
        for (const hook of handlers) {
          if (hook && typeof hook === "object" && typeof (hook as Record<string, unknown>).command === "string") {
            out.push({ event, command: (hook as Record<string, unknown>).command as string });
          }
        }
      }
    }
  }
  return out;
}
