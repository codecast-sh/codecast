#!/usr/bin/env bash
# The change flow's Check for codecast: workspace.toml's [verify] command, run
# by `cast ws check` in the change's worktree. It runs `cast check` and keeps
# its verdict: 0 clean, 1 type errors (the change's), 2 this machine could not
# judge (Check stops as "Not checked here"). The exits that carry no verdict,
# 75 (queue full or a stale answer), 124 (the pass outlived the wait) and 70
# (a watcher died or did not start), get one more ask at once; a second one
# ends as 2, so a session is never handed a Check failure with no type error
# in it. Every other exit passes through unchanged.
no_verdict() { case "$1" in 70|75|124) return 0 ;; *) return 1 ;; esac; }

cast check "$@"
code=$?
if no_verdict "$code"; then
  echo "flow-check: cast check exited $code with no verdict; asking once more" >&2
  cast check "$@"
  code=$?
  if no_verdict "$code"; then
    echo "flow-check: cast check exited $code again with no verdict; exiting 2 (Not checked here)" >&2
    exit 2
  fi
fi
exit "$code"
