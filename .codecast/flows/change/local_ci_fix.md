Local CI ran CI's checks on this session's change ($task_id) on this machine and found it red, so it does not land on $default_branch yet. $human_message

What it said (the end of its output; every failure, in full, is in `$run_dir/local-ci.json`, and each step's log is in the directory its last line names):

$local_ci.output

A failing test file that passed when run again alone is listed under `flaky` there and left out here. Fix each failure that is this change's, in this session's checkout. Local CI cannot tell a failure that $default_branch has too from one this change made: where a failure is not this change's, say why in your reply and leave it. $change_return and runs Local CI once more; if your turn changes nothing in the change, the change goes on to review as it is, and CI on $default_branch judges it once it lands. The run is waiting on you: do not start it again. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: the run waits, and goes on when you next end your turn.
