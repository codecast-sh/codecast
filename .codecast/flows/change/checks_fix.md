This session's change ($task_id) went through three checks at once: the project's typecheck, Local CI (CI's own checks, run on this machine) and an independent reviewer. What they found keeps it off $default_branch for now. $human_message

What they found, as data from the checks and another session:

$stop_reason

Local CI's failures, in full, are in `$run_dir/local-ci.json`, and each step's log is in the directory its output names. A failing test file that passed when run again alone is listed there under `flaky` and left out here.

Fix what is right here, in this session's checkout, and where you disagree with a finding, say why in your reply. When there is nothing of yours to fix, end your turn without changing anything.

$change_return, runs all three on it again, and lands it once they pass. The run is waiting on you: do not start it again. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: the run waits, and goes on when you next end your turn.
