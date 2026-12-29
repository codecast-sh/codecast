/**
 * The disk a release half takes on its host, measured while it runs: shell for scripts/cli-release-codecast.ts's host
 * run. `hostWork` makes the run's folder, gone when the script ends however it ends, and reads it and the disk every few
 * seconds beside the run; `diskSaid` stops the reading and prints one line, which the driver repeats at the end of the
 * release's log. The folder counts a hard-linked file in full, so the fall in free space is printed beside it: what the
 * run really added, with whatever else the machine wrote meanwhile. A reading that fails is left out, and none of this
 * can end the run.
 */
export const hostWork = (parent = "/tmp") => [
  `work=$(mktemp -d ${parent}/cli-release.XXXXXX)`,
  // Neither a kill that fails (the reading has stopped) nor a file that goes meanwhile may change the run's exit code.
  'trap \'kill "${disk_watch:-}" 2>/dev/null || true; rm -rf "$work" || true\' EXIT',
  // Everything the run writes, its temp HOME included, is under the folder that is measured.
  'mkdir "$work/tmp"; export TMPDIR="$work/tmp"',
  'disk_free() { df -Pm "$work" 2>/dev/null | awk \'NR == 2 { print $4 }\'; }',
  'disk_start=$(disk_free || true)',
  '( trap - EXIT; set +e; while :; do echo "$(du -sm "$work" 2>/dev/null | cut -f1) $(disk_free)"; sleep "${DISK_WATCH_SECONDS:-5}"; done ) >"$work/disk.log" 2>/dev/null &',
  'disk_watch=$!',
].join("\n");

export const diskSaid = [
  'kill "$disk_watch" 2>/dev/null || true',
  'awk -v start="${disk_start:-0}" \'NF == 2 { if ($1 > most) most = $1; if (!n++ || $2 < least) least = $2 } END { if (n) printf "disk: the work folder held at most %d MB; free space went from %d MB down to %d MB\\n", most, start, least }\' "$work/disk.log" || true',
].join("\n");

/** The line `diskSaid` printed, from a half's log. */
export function diskLine(log: string): string | null {
  return /disk: the work folder held at most .*/.exec(log)?.[0] ?? null;
}
