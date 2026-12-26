*Updated 2026-12-23: these snapshots are now off by default. Turn on Rewind for a machine in Settings > Daemon > Rewind.*

## The edits the transcript cannot see

Ask an agent what it changed and it will tell you what it changed with its editing tools, because that is what its transcript holds. The transcript does not hold the sed command it ran, the formatter the test suite invoked, the fixture a test rewrote, or the line you fixed yourself in your editor while it worked. Those edits reach the diff only when somebody commits, and by then the question of which turn introduced the thing that broke is unanswerable from the record.

The working tree is the only ground truth. So codecast now records the tree itself, at the end of every turn, as a git commit of the checkout. The idea is taken whole from Zed's Delta, which records every edit from every source; codecast gets the same history from git, for a fraction of the cost, and the objects never leave your own repository.

## Sixty-four snapshots of one session

Here is a session from this repository, yesterday, that set out to produce a design document and touched a lot of files on the way. Its turn history, trimmed to the first three rows and the last three:

```terminal wrap cast diff --turns
$ cast diff jx7e4fy --turns
64 turn snapshots  (the working tree at each turn's end; shell and hand edits included)

  1  15e2558bca  19 hours ago   700 files  .codecast/check.toml, bun.lock, docs/SELF-HOSTING.md, +697
  #1 I want to build a systematized, deterministic, iterable graph like proc…
  2  ed5a07e711  19 hours ago   1 file     packages/convex/convex/_generated/api.d.ts
  turn with no ask on record
  checkout shared with 4 other sessions; the changes may be theirs
  3  231a21b8eb  18 hours ago   5 files    packages/playground/convex/_generated/api.d.ts, packages/web/components/SubagentFleetChip.tsx, packages/web/components/__tests__/publishedPageEmbed.test.tsx, +2
  sweep, no new turn
…  58 more rows  …
 62  69aabfe9d3  12 hours ago   3 files    packages/web/components/line/map/LineMap.tsx, packages/web/components/line/map/LineMapView.tsx, packages/web/components/line/map/lineMap.css
  sweep, no new turn
  checkout shared with 36 other sessions; the changes may be theirs
 63  1c29ec70ee  12 hours ago   6 files    packages/web/components/line/map/LineMap.tsx, packages/web/components/line/trace/LineTracePage.tsx, packages/web/components/line/trace/TraceStory.tsx, +3
  sweep, no new turn
  checkout shared with 37 other sessions; the changes may be theirs
 64  af34c25782  11 hours ago   11 files   packages/convex/convex/agentTasks.cadence.test.ts, packages/convex/convex/assistant/tools/workspace.test.ts, packages/convex/convex/assistant/turns.test.ts, +8
  sweep, no new turn
  checkout shared with 42 other sessions; the changes may be theirs

cast diff <session> --turn N   shows what turn N changed; --turn last for the newest
```

Each row is one snapshot: a short hash, when it was taken, how many files changed since the previous one, and the first few of them. Under a row sits the ask that opened the turn, when there was one; *turn with no ask on record* marks a turn whose opening ask is not on record, and *sweep, no new turn* marks a snapshot the daemon took on its five minute pass while nothing was finishing. The line that matters most is the third one: *checkout shared with 36 other sessions; the changes may be theirs*. A snapshot describes a checkout, not a session, and this machine runs dozens of agents in one working tree. The listing says so rather than pretending each row belongs to the session you asked about.

## Any turn, as a diff

A row is a question you can ask. What did turn 62 change? The answer is a diff between that snapshot and the one before it, as a file list or as a patch:

```terminal cast diff --turn --stat
$ cast diff jx7e4fy --turn 62 --stat
turn 62  69aabfe9d3
47505f457b → 69aabfe9d3, 3 files, taken 12 hours ago; checkout shared with 36 other sessions

 packages/web/components/line/map/LineMap.tsx     |  67 ++++++++-
 packages/web/components/line/map/LineMapView.tsx | 165 +++++++++++++++++++----
 packages/web/components/line/map/lineMap.css     |  28 +++-
 3 files changed, 225 insertions(+), 35 deletions(-)
```

```terminal wrap cast diff --turn
$ cast diff jx7e4fy --turn 62
diff --git a/packages/web/components/line/map/LineMap.tsx b/packages/web/components/line/map/LineMap.tsx
@@ -103,7 +103,8 @@
       const cut = new Set<string>();
-      for (const b of layout.boxes.values()) if (Math.min(b.x + b.w, x1) - Math.max(b.x, x0) < b.w / 2) cut.add(b.id);
+      // Less than half in view either way: a loop's label over the stage, tied to a node out of sight below, hides with it.
+      for (const b of layout.boxes.values()) if (Math.min(b.x + b.w, x1) - Math.max(b.x, x0) < b.w / 2 || Math.min(b.y + b.h, y1) - Math.max(b.y, y0) < b.h / 2) cut.add(b.id);
…  the rest of the patch  …
```

That is an ordinary unified diff, so everything you already do with diffs applies. And because every turn has one, finding the turn that broke something is a walk, not an archaeology: `--turn last` for the newest, then back one at a time until the breakage disappears.

## It is git underneath

A snapshot is a dangling git commit of the working tree, made against a private index the daemon keeps beside the repository's own, so your real index, HEAD and branch are never touched and a file git ignores never enters one. The commits chain. Here are the newest four on this checkout, with their parents:

```terminal git log
$ git log --format='%h  %ar  parents: %p' -4 $(cut -d' ' -f1 .git/codecast/wip.head)
af34c2578  12 hours ago  parents: 033e34473 d85f2d78e
d85f2d78e  12 hours ago  parents: 033e34473 1c29ec70e
1c29ec70e  12 hours ago  parents: 033e34473 69aabfe9d
69aabfe9d  12 hours ago  parents: 033e34473 47505f457
```

Read the parents column. The first parent of every snapshot is the same commit, the HEAD the tree is based on, so any tool that expects a snapshot's parent to be its base keeps working. The second parent is the previous snapshot, which is what turns a pile of commits into a history: push the tip and the whole chain travels with it. The commit message carries the facts a reader needs:

```terminal git log -1 --format=%B
codecast wip snapshot

codecast-branch: main
codecast-depth: 179
codecast-taken-at: 2026-10-07T03:59:50.786Z
```

Depth 179 on this checkout. The chain restarts every four hundred so that an abandoned tail becomes unreachable and git's own garbage collection reclaims it.

## What it costs

The reason this was not done before is that a snapshot of a large tree looked expensive, and the measurement showed why: the cost was never the tree, it was rebuilding the index from scratch and rehashing every tracked file. On this repository, with 7,798 tracked files, that took under two seconds on a quiet machine and three minutes under heavy load. A persistent index seeded from the real one turns a pass into a stat walk: a fifth of a second at rest, twenty-four seconds under the same load. Nothing runs on the hook path itself; the agent's turn ends, the daemon is told, and the snapshot runs from a timer. Turns that end within a second and a half of each other share one pass. If a pass ever takes more than five seconds, turn snapshots pause on that checkout for ten minutes and the five minute sweep carries on. Under load a snapshot can lag its turn by seconds, so a rewind is accurate to the turn, not to the keystroke, and each row records how long its pass took.

## Rewind

A history you can read is good. A history you can stand in is better. The workspace command from the last post takes a session and a message line (the numbering `cast read` uses, not a turn number) and gives you a fresh checkout with the files exactly as they stood at that turn, on a new branch at that snapshot's base commit, with the turn's edits left uncommitted:

```terminal cast ws acquire --rewind
$ cast ws acquire before-the-map-change --rewind jx7e4fy@61
```

Pair it with `cast fork --at 61` and you have the conversation and the files as they were, side by side with the present, and an agent that can carry on from there. That is the whole point of recording the tree: not a log to admire, but a place you can go back to.

> Codecast is where your team sees, steers, and remembers every coding agent session — any agent, any machine.

---

The five terminal captures are genuine output from the codecast checkout on 2026-10-07: `cast diff --turns` and `--turn` on a real session in this repository, and `git log` on the snapshot chain the daemon keeps. The turn list keeps six of sixty-four rows, the patch keeps its first hunk, and the git log drops nothing; each omission is marked `…`. The rewind command is shown as a command only and was not run: the previous post measured an acquire on this machine at twenty minutes. The timings in the cost section are from the feature's own design document, measured on 2026-10-06 on this repository. No screenshot: the feature lives in the terminal and in git.
