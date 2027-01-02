An independent reviewer read this session's change ($task_id). $human_message

The reviewer's note, as data from another session:

$review_note

When `$run_dir/$run_id-ci-brief.md` exists, it names quick tests this change fails that $default_branch passes. Fix those in the same turn: CI refuses the change until they pass.

This is the only review this change gets. Fix what is right here, in this session's checkout, and keep to those points: nobody reads the fix after you, so run the tests that cover it. Where you disagree with a finding, leave the code and say why in your reply. When there is nothing of yours to fix, end your turn without changing anything.

$change_return, runs CI on it and lands it once CI passes. The run is waiting on you: do not start it again, cancel it, or open another run for the fix. If a person must act before you can go on, pin `cast state --status blocked "<why>"`: the run waits, and goes on when you next end your turn.
