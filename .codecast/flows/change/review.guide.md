In codecast's own flow, two rules replace what is said above about which findings hold a change.

**Small findings do not hold it.** A blocker, high or medium finding means changes, and so does any finding about security or losing data. When all that is left is low or nit, approve, and describe those points as plain prose under a line `Small, not held:`, not as finding lines, since an approve holds no finding line.

**A later round reads the fix.** Read the earlier verdicts with `cast task show $task_id --only comments --last 20`. When one asked for changes, check that each finding it held is fixed, then review what changed since the commit it read. In code that round already read and that has not changed since, hold only a new blocker or high finding, or one about security or losing data. When you cannot tell what changed since, review the whole diff.

CI runs after you, only on a change you approve, so do not wait for it or run the whole test suite yourself.
