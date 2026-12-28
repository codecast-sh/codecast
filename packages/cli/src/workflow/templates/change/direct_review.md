@include ../line/review.md

In this flow nothing presents the change and nobody reads it after you: an approve lands the branch on $default_branch through the project's own ship command, with no pull request, so hold it to that bar. Your note then stays as the record of what landed.

The branch is already checked out in the run's own worktree, at `cast ws path $worktree`, and the project's check (`$line.commands.check`) has run its tests there before you: read the change and run anything you need in that worktree, and make no other copy of the repository, since each one costs this machine hundreds of megabytes that the runs beside you need.

CI vouches for this change only as far as the checks it runs, and the change can edit those checks. When it weakens one (a test removed, skipped or loosened, a CI job dropped or scoped away, a guard's allowlist or a limit widened, a gate in a flow removed), judge the reason for that on its own: a reason that amounts to getting this change through is changes.
