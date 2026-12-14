@include ../line/review.md

In this flow no person reads a card and nobody reads the change after you: an approve lands the branch on $default_branch through the project's own ship command, with no pull request, so hold it to that bar. The note's part above the line is then the record of what landed, for the people it reaches, not a question anyone answers.

CI vouches for this change only as far as the checks it runs, and the change can edit those checks. When it weakens one (a test removed, skipped or loosened, a CI job dropped or scoped away, a guard's allowlist or a budget widened, a gate in a flow removed), judge the reason for that on its own: a reason that amounts to getting this change through is changes.
