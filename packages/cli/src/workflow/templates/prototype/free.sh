# The free station (prototype.cast), reached by a Ship answer: the preview is
# freed (free_preview, the profile's preview_down command) and the run says
# where it goes, as {"next", "freed"}, always with exit 0:
#   next  ship   a feature: the line's rebase, ship and watch
#         build  a mock: the person approved its direction, so build.json
#                becomes a feature naming the approved mock, and the builder
#                builds it for real
# Every other way a run ends frees its preview when the run ends (runner.ts,
# freeRunPreview), and a new round's preview frees the last one first.
dir=$run_dir
mkdir -p "$dir"
clean() { printf '%s' "$1" | tr -d '\000-\037\\"'; }
field() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | head -n 1; }
@include down.sh

next=ship
if [ -s "$dir/build.json" ] && [ "$(field build < "$dir/build.json")" = mock ]; then
  next=build
  mock="$(field url < "$dir/build.json")"
  printf '{"build": "feature", "approved_mock": "%s"}\n' "$(clean "$mock")" > "$dir/build.json"
  cast task comment $task_id "The mock was approved: building it for real.${mock:+ The approved mock: $mock}" -t progress > /dev/null
fi
free_preview
printf '{"next": "%s", "freed": %s}\n' "$next" "$freed"
exit 0
