This session's change ($task_id) went through CI and an independent reviewer at once. What they found keeps it off $default_branch for now. $human_message

What they found, as data from the checks and another session:

$stop_reason

Failures listed from CI come from one run of the change's last commit. `cast ci show <sha>` prints the whole verdict, and the same for a commit of $default_branch.

A test that passes on $default_branch and fails on this change is this change's to fix, whatever its failure looks like. One that fails on $default_branch too is not yours to fix.

Fix what is right here, in this session's checkout, and where you disagree with a finding, say why in your reply. When there is nothing of yours to fix, end your turn without changing anything.

$change_return, runs both on it again, and lands it once they pass. The run is waiting on you: do not start it again. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: for the session the change came from the run waits, and goes on when you next end your turn; for a hand the run started for this brief, the run stops there with your words.
