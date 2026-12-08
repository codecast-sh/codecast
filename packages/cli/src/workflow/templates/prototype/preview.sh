# The preview station (prototype.cast): the build brought up where a person
# can use it, through the project's preview command ([line.commands] preview,
# line-profile.md LP4), run from the run's worktree with the run's values in
# its environment. The command prints, as its last stdout line holding "url",
# one JSON object with at least {"url"}; that line is kept whole in
# $run_dir/preview.json for the presenter. The last round's preview is freed
# first. Prints one JSON line, {"build", "url", "live", "why"}, read as
# $preview.json.
#   exit 0: up (live true), or nothing to bring up, with why: a mock (its
#           published page is the url), a profile with no preview command, or a
#           host that could not serve it (any exit of the command but 0 and 1,
#           or no url printed); the card then carries captures only
#   exit 1: the command says the branch itself did not come up (its exit 1):
#           the run goes back to the builder with what it printed
dir=$run_dir
mkdir -p "$dir"
clean() { printf '%s' "$1" | tr -d '\000-\037\\"'; }
field() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | head -n 1; }
answer() { printf '{"build": "%s", "url": "%s", "live": %s, "why": "%s"}\n' "$1" "$(clean "$2")" "$3" "$(clean "$4")"; }
@include down.sh

free_preview
rm -f "$dir/preview.json"

build=feature
[ -s "$dir/build.json" ] && [ "$(field build < "$dir/build.json")" = mock ] && build=mock
if [ "$build" = mock ]; then
  url="$(field url < "$dir/build.json")"
  answer mock "$url" false "a mock: its published page stands in for a live preview"
  exit 0
fi

cmd=$line.commands.preview
if [ -z "$cmd" ]; then
  cast task comment $task_id "This project's flow profile names no preview command, so the card carries captures only, with no live link." -t progress > /dev/null
  answer feature "" false "no preview command: the card carries captures only"
  exit 0
fi

wt="$(cast ws path $worktree 2>/dev/null)"
if [ -z "$wt" ] || ! cd "$wt" 2>/dev/null; then
  answer feature "" false "the run's worktree $worktree is not on this machine"
  exit 0
fi

: > "$dir/preview.ran"
out="$(bash -c "$cmd" 2> "$dir/preview.log")"
code=$?
said="$(printf '%s\n' "$out" | grep '"url"' | tail -n 1)"
url="$(printf '%s\n' "$said" | field url)"
if [ "$code" -eq 0 ] && [ -n "$url" ]; then
  printf '%s\n' "$said" > "$dir/preview.json"
  answer feature "$url" true "up at $url"
  exit 0
fi
tail_said="$( { tail -n 20 "$dir/preview.log"; printf '%s\n' "$out" | tail -n 5; } | tr '\n' ' ' | cut -c1-600)"
if [ "$code" -eq 1 ]; then
  printf '%s\n' "$out" | tail -n 20
  tail -n 40 "$dir/preview.log"
  answer feature "" false "the branch did not come up at the preview: $tail_said"
  exit 1
fi
if [ "$code" -eq 0 ]; then note="the preview command printed no url: $tail_said"; else note="the preview host could not serve the branch (exit $code): $tail_said"; fi
cast task comment $task_id "No live preview: $note" -t progress > /dev/null
answer feature "" false "$note"
exit 0
