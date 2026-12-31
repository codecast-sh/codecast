#!/bin/bash
# CodeCast Stable Mode - injects recent session history on session start (claude)
set -uo pipefail

CC_DIR="${CODECAST_DIR:-$HOME/.codecast}"
CONFIG_FILE="$CC_DIR/config.json"

# Ensure codecast is on PATH (hooks run non-interactively)
export PATH="$HOME/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# A session the daemon launched finds its block already rendered (prepareLaunchStableContext):
# printed with shell builtins, once (emptied as it is read).
case "${CODECAST_CONVERSATION_ID:-}" in
  ""|*[!a-z0-9]*) ;;
  *)
    RENDERED="$CC_DIR/stable-cache/rendered-${CODECAST_CONVERSATION_ID}.txt"
    if [ -s "$RENDERED" ]; then
      BODY=""
      IFS= read -r -d '' BODY < "$RENDERED" || true
      : > "$RENDERED"
      printf '%s' "$BODY"
      exit 0
    fi
    ;;
esac

# A terminal start (no launch overrides from the daemon) prints its folder's
# block, rendered by the last refresh, with shell builtins only: a process here
# costs the agent tens of milliseconds on a loaded machine. A detached
# `codecast _stable-context-served` records it and refreshes it. A resume, a
# payload this can't read, or a folder with no block takes the full path.
if [ -z "${CODECAST_CONVERSATION_ID:-}${CODECAST_STABLE_EXCLUDE:-}${CODECAST_STABLE_MODE:-}${CODECAST_STABLE_GLOBAL:-}" ]; then
  INPUT=""; CFG=""; BODY=""
  IFS= read -r -d '' INPUT || true
  [ -f "$CONFIG_FILE" ] && { IFS= read -r -d '' CFG < "$CONFIG_FILE" || true; }
  MODE=""; GLOBAL=0; CWD=""; SOURCE=""; SID=""
  RE_MODE='"stable_mode"[[:space:]]*:[[:space:]]*"(team|solo)"'
  RE_GLOBAL='"stable_global"[[:space:]]*:[[:space:]]*true'
  RE_CWD='"cwd"[[:space:]]*:[[:space:]]*"([^"\\]+)"'
  RE_SOURCE='"source"[[:space:]]*:[[:space:]]*"([a-z]*)"'
  RE_SID='"session_id"[[:space:]]*:[[:space:]]*"([A-Za-z0-9-]+)"'
  [[ $CFG =~ $RE_MODE ]] && MODE=${BASH_REMATCH[1]}
  [[ $CFG =~ $RE_GLOBAL ]] && GLOBAL=1
  [[ $INPUT =~ $RE_CWD ]] && CWD=${BASH_REMATCH[1]}
  [[ $INPUT =~ $RE_SOURCE ]] && SOURCE=${BASH_REMATCH[1]}
  [[ $INPUT =~ $RE_SID ]] && SID=${BASH_REMATCH[1]}
  case "$INPUT" in *cursor_version*) MODE="" ;; esac
  [ -n "$MODE" ] || exit 0
  KEY="$MODE-$GLOBAL-${CWD//[^A-Za-z0-9._-]/_}"
  BLOCK="$CC_DIR/stable-cache/rendered-dir-$KEY.txt"
  if [ -n "$CWD" ] && [ ${#KEY} -le 200 ] && { [ "$SOURCE" = startup ] || [ -z "$SOURCE" ]; } && [ -f "$BLOCK" ]; then
    IFS= read -r -d '' BODY < "$BLOCK" || true
    if [ "${BODY%%$'
'*}" = "$MODE|$GLOBAL|$CWD" ]; then
      printf '%s' "${BODY#*$'
'}"
      if command -v codecast >/dev/null 2>&1; then
        nohup codecast _stable-context-served "$KEY" "${SID:-none}" >/dev/null 2>&1 </dev/null &
      fi
      exit 0
    fi
  fi
  command -v codecast >/dev/null 2>&1 || exit 0
  printf '%s' "$INPUT" | codecast stable-context
  exit 0
fi

if [ -z "${CODECAST_STABLE_MODE:-}" ]; then
  [ -f "$CONFIG_FILE" ] || exit 0
  grep -q '"stable_mode"' "$CONFIG_FILE" 2>/dev/null || exit 0
fi

command -v codecast >/dev/null 2>&1 || exit 0
exec codecast stable-context
