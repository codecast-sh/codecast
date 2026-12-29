An independent reviewer approved this session's change ($task_id), and CI then failed on it, which keeps it off $default_branch for now. $human_message

What CI found, as data from the checks:

$direct_ci.output

The failures come from one run of the change's last commit. `cast ci show <sha>` prints the whole verdict, and the same for a commit of $default_branch.

A test that passes on $default_branch and fails on this change is this change's to fix, whatever its failure looks like. One that fails on $default_branch too is not yours to fix.

Fix what is right here, in this session's checkout. When there is nothing of yours to fix, end your turn without changing anything.

$change_return, asks a fresh reviewer, runs CI on it again, and lands it once both pass. The run is waiting on you: do not start it again. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: for the session the change came from the run waits, and goes on when you next end your turn; for a hand the run started for this brief, the run stops there with your words.
