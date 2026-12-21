# free_preview: frees the preview this run brought up ($run_dir/preview.ran, written before the preview command
# runs, so a host it allocated and then failed on counts too) through the project's preview_down command, from the
# run's worktree with the run's values in its environment, given five minutes. Sets freed=true when it went; a
# command that fails or hangs leaves the marker, so the runner tries again when the run ends, and says so on the task.
free_preview() {
  freed=false
  [ -e "$dir/preview.ran" ] || return 0
  local down=$line.commands.preview_down
  if [ -z "$down" ]; then
    rm -f "$dir/preview.ran" "$dir/preview.json"
    return 0
  fi
  # Its own process group (job control on), so a cut at five minutes takes everything it started.
  set -m
  ( wt="$(cast ws path $worktree 2>/dev/null)"; [ -n "$wt" ] && cd "$wt" 2>/dev/null; exec bash -c "$down" ) > "$dir/preview-down.log" 2>&1 &
  local pid=$! waited=0 down_said
  set +m
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 300 ]; do sleep 2; waited=$((waited + 2)); done
  if kill -0 "$pid" 2>/dev/null; then
    kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null
    down_said="did not finish in five minutes"
  elif wait "$pid"; then
    freed=true
    rm -f "$dir/preview.ran" "$dir/preview.json"
    return 0
  else
    down_said="exited $?"
  fi
  cast task comment $task_id "The preview host was not freed: the preview_down command $down_said. $(tail -n 5 "$dir/preview-down.log" | tr '\n' ' ' | cut -c1-300)" -t progress > /dev/null
}
