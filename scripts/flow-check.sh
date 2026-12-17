#!/usr/bin/env bash
# The change flow's Check for codecast: workspace.toml's [verify] command, run
# by `cast ws check` in the change's worktree. It runs `cast check` and keeps
# its verdict: 0 clean, 1 type errors (the change's), 2 this machine could not
# judge (Check stops as "Not checked here"). The exits that carry no verdict,
# 75 (queue full or a stale answer), 124 (the pass outlived the wait) and 70
# (a watcher died or did not start), get one more ask at once; a second one
# ends as 2, so a session is never handed a Check failure with no type error
# in it. Every other exit passes through unchanged.
# A cast that knows --elsewhere (ct-112974) sends what this machine has no room
# for to a host that has it (`cast run hosts`), and that host's verdict is the
# answer; its exit 2 then names every machine it tried. An older cast would
# read the flag as an unknown option and exit 1, a type error that is not
# there, so the flag goes only to a cast whose help names it.
# The stop shows the last line that says why, so the final line repeats which
# machines the second ask tried, kept from its stderr as it streams.
no_verdict() { case "$1" in 70|75|124) return 0 ;; *) return 1 ;; esac; }
elsewhere=()
cast check --help 2>/dev/null | grep -q -- "--elsewhere" && elsewhere=(--elsewhere)
err="$(mktemp "${TMPDIR:-/tmp}/flow-check.XXXXXX")"
trap 'rm -f "$err"' EXIT
ask() {
  { cast check "${elsewhere[@]}" "$@" 2>&1 1>&3 | tee "$err" >&2; } 3>&1
  return "${PIPESTATUS[0]}"
}

ask "$@"
code=$?
if no_verdict "$code"; then
  echo "flow-check: cast check exited $code with no verdict; asking once more" >&2
  ask "$@"
  code=$?
  if no_verdict "$code"; then
    tried="$(grep -o 'no machine could check.*' "$err" | tail -1)"
    echo "flow-check: cast check exited $code again with no verdict; exiting 2 (Not checked here)${tried:+: $tried}" >&2
    exit 2
  fi
fi
exit "$code"
