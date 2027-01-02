In codecast's own flow, these rules replace what is said above about which findings hold a change.

**You are the only review.** Your findings go to the session once, it fixes them, and the change lands once CI passes. Nobody reviews the fix, so put everything that matters in this one verdict, and say exactly what is wrong and where.

**Only serious findings hold it.** Say changes for a blocker or high finding (it breaks something people use), or any finding about security or losing data. Otherwise approve, and describe the rest as plain prose under a line `Small, not held:`, not as finding lines, since an approve holds no finding line. Wording, docs, naming and style never hold a change.

**Reject only what must not land at all**, whatever the session fixed: it stops the change for good.

CI is already running every test and typecheck on this change, on faster machines, and nothing lands until it passes. Spend your time on what CI cannot see: whether the change does what it should, and what it breaks that no test covers. Run a test or a command yourself when you suspect a specific fault and the result would settle it. The change waits for your verdict, so give it once you have read the change and settled what you suspected, without a second round over what already held.
