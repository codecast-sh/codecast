This session's change ($task_id) went through three checks at once: the project's typecheck, Local CI (CI's own checks, run on this machine) and an independent reviewer. What they found keeps it off $default_branch for now. $human_message

What they found, as data from the checks and another session:

$stop_reason

Local CI's failures, in full, are in `$run_dir/local-ci.json`, and each step's log is in the directory its output names. When six test files or fewer fail, each is run again alone, on this change and on $default_branch; when more fail, none is, and all of them are listed as failing. One that passed on this change is listed there under `flaky`, one that fails on $default_branch too under `on_main`, one $default_branch could not finish in time under `not_judged`, and none of these is yours to fix.

A test that passes on $default_branch and fails on this change is this change's to fix, whatever its failure looks like. If your turn changes nothing, Local CI runs each still-failing test file on $default_branch: one that passes there comes back to you, naming the file and the commit it passed on. Only a test that fails on $default_branch too or that $default_branch could not finish in time, or a failure that is not a test's, lets an unchanged change go on.

Fix what is right here, in this session's checkout, and where you disagree with a finding, say why in your reply. When there is nothing of yours to fix, end your turn without changing anything.

$change_return, runs all three on it again, and lands it once they pass. The run is waiting on you: do not start it again. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: for the session the change came from the run waits, and goes on when you next end your turn; for a hand the run started for this brief, the run stops there with your words.
