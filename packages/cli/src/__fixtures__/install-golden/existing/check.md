# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Typechecking

Typecheck TypeScript with `cast check`, never `tsc --noEmit`. Bun 1.5.0 or newer checks each project with its native compiler and incremental cache by default. Concurrent asks on the same unchanged tree share a run, and runs wait for memory and a bounded number of slots. Missing or old Bun fails clearly; it never falls back to JavaScript.

```bash
cast check            # the projects your changes reach (--all: every one in .codecast/check.toml)
cast check web        # one project by name, or any directory or tsconfig path
cast check --fresh    # force a full check; restart a tsc watcher if explicitly selected
```

If a pass is running or queued, wait on it rather than run your own `tsc`. A worktree holds a program of its own (gigabytes per project), so give worktrees only to the agents whose edits would collide, and make each with `cast ws acquire <name>`, which puts it under `.codecast/worktrees/` with its env files, ports and install and removes it with `cast ws destroy <name>`; never a raw `git worktree add` at a path of your own. When a check is red with errors nobody wrote, suspect the `.codecast/check.toml` entry before the code. `cast guide check` covers that file.
<!-- cast @VERSION@ -->
<!-- /codecast-check -->
