---
name: cast-deploy
description: Ship everything in this checkout and deploy it everywhere the repository deploys, then leave the checkout clean and level with origin. Pulls in work from every worktree, cloud host and parked branch, commits it all by the session that wrote it and lands it on the default branch (pushed directly, or through the flow the repository's [ship] names), sends every deploy target the repository declares and waits until each is live. Use when asked to deploy, ship everything, release, or push it all out.
argument-hint: "[targets to send by name]"
---

Ship the main checkout as it stands and leave it clean. The run ends only when, in the main checkout, `git status --short` prints nothing and `git rev-list --left-right --count HEAD...origin/<default>` prints `0 0`, with every deploy target the pushed head moved past live. That end state is the job. There is no stopping short of it: no pass left waiting on a merge with the checkout still dirty, no file held back because it looks unfinished, nothing left in place for the next run.

Everything in the checkout goes, whoever wrote it and whatever state their session is in. Do not ask which changes to include, and do not hold, park or revert anyone's work. Bias to getting the code out: unfinished, unreviewed or unapproved is not a reason to hold anything, and your job is to make shipping it safe. Safe means nothing newer on the default branch is undone, no data is lost without a way back, the checks and gates run, and each production target can be rolled back in one command.

Other agents keep writing in the checkout while you ship, so never stash, rebase, `checkout --`, `restore` or hard-reset in it, and never overwrite a file someone else is editing. `cast ship checkout` commits, replays onto upstream in memory and pushes without touching anyone's files, and levelling (below) moves HEAD the same way. Those are the only two ways this run moves the checkout. When either one cannot do what this skill needs, the fix is in the tool, not a hand-built git path beside it.

Where this repository deploys, in what order, and what each deploy waits on is the repository's own declaration, `.codecast/deploy.toml`. `cast deploy --dry-run` reads it.

## 0. Bring everything into the checkout

Work outside the checkout ships too. `cast land scan --hosts --json` (`--repo <path>` if it reports another repository) lists every worktree on this machine and on cloud hosts; a host that does not answer is named in the report, and the scan of this machine goes on without it. Apply each tree that holds work the default branch lacks, whatever its verdict (`ready`, `review`, `live`, `stale`), with `cast land diff <tree>` piped into `git apply --3way` (over ssh for a host). A `live` tree ships what it holds now and its session keeps working there. Every `parked/*` branch on origin the default branch does not yet contain is applied the same way against the commit it was parked from (`git diff <base> <branch> --binary | git apply --3way`), and deleted from origin once its work lands.

Three kinds of tree stay where they are. A `run` tree belongs to a flow run, which ships its change itself. A `held` tree was marked by its session (`cast land hold`) to stay on its branch, with the reason in its scan line. A `superseded` tree's work is already in another tree in a newer form. A tree that is a committed branch of a program that merges on its own terms (release candidates under a soak, a baseline checkout a harness reads) is the same as held even when unmarked: name it and its owner in the report.

Trees often hold successive versions of the same work, and the scan names a tree's `overlaps` when another tree changes the same files differently. Apply such trees one at a time, the most recent first, and scan again after each, so the next is judged against what is now in the checkout. Resolve a conflict into one file that keeps the intent of both sides and compiles, under the "never undo the default branch" rail. Once every tree is applied, typecheck: a tree that does not merge into a building checkout is fixed here, not shipped broken.

## Safety rails

- **Never undo the default branch.** A file or hunk that is an older copy of work the default branch already holds in a newer form (its diff mostly removes lines upstream added since its base, or re-adds code upstream deleted on purpose) is not anyone's work: take the upstream version. A revert a session made on purpose (it wrote the file after those commits landed) is that session's work and ships. Check with `git log --oneline <base>..origin/<default> -- <path>` when a diff deletes recent upstream lines.
- **Data has a way back.** A migration that only adds ships. One that drops or rewrites existing data ships only after a fresh backup of that database exists, taken the way the repository's instructions say; name the backup in the report.
- **Rollback is one command.** `cast deploy` records what each target ran before; put each production target's rollback in the report (`cast line deploy --target <name> --rollback --go`).
- **Secrets stay out of git, and out of `git status`.** A real credential gets a precise `.git/info/exclude` entry and is named in the report. Scratch output (logs, temp dumps) goes in `.gitignore` when the repository should ignore it everywhere, otherwise `.git/info/exclude`.

## Level the checkout

The checkout's HEAD equals origin's default branch before you plan and when the run ends. A HEAD left behind makes every later ship replay against a stale base and lets old copies of files ship as reverts. While nothing here is committed, `cast land level` levels it when every file merges cleanly. When it refuses, level by hand against one pinned origin sha, file by file:

- A file nobody here changed, or one byte-identical to an older upstream version of itself, takes the upstream version; one upstream deleted, and identical to what was deleted, is removed. A session that wrote the older version back on purpose after the newer commits landed keeps it.
- A file that is the current upstream plus edits stays as it is.
- A file that is an older upstream version plus edits gets those edits merged onto upstream (`git merge-file`, with that older version as the base).

Re-check each file just before writing it and skip any edited in the last few minutes. Then `git reset --mixed <sha>` moves HEAD without touching a file. Reinstall dependencies and run the repository's codegen when lockfiles or sources it reads changed, and typecheck.

## 1. Ship the checkout

`cast ship checkout` commits every changed file by the session that wrote it (each commit carries that session's `Codecast-Session` trailer), replays the commits onto upstream in memory, runs the repository's check and changed tests and its `before_push` deploys, pushes, and levels the checkout. How it does that depends on the `[ship]` table.

**No `flow`:** `cast ship checkout --dry-run --json` freezes the checkout and writes a plan grouping the files by session. Your job on the plan is the commit history: split a group holding two unrelated changes, place unattributed files with the group they belong to, and write each message as a short conventional commit saying what changed. The plan holds files named or shaped like credentials in a group that is held by default: set it to ship when you can see they are not real secrets, and keep out only a real one, excluded as the secrets rail says, so nothing held stays in `git status`. Save it to the file the dry run printed and run `cast ship checkout --plan`.

**A `flow`:** run `cast ship checkout` with no flags. The flow freezes the checkout, commits it per session, checks, reviews, lands and deploys it (in `mode = "direct"` it pushes to the default branch; otherwise through a pull request), and sends each finding to the session that wrote the failing files. Run `cast land leftovers --record` right before starting, so the last step can judge what this pass froze. Follow the run it prints to its end. A gate that asks a person goes to the person who asked for the deploy, carrying what the gate saw. A review that sends work back is answered by the session that wrote it, and the run goes on once it does; never route around a gate or a review by pushing the same work another way. One pass runs per checkout at a time: when one is already live (the refusal names it), drive that one to its end first.

A session that is mid-turn still has its current edits shipped; that is the person's call, made by asking for a deploy. When its files are changing under you as you freeze (written in the last minute or two), give it up to ten minutes to settle (`cast sessions <id> --until --timeout 10m`), then ship what it has.

When it stops, fix the cause and run it again. A type error or failing test in shipped work is fixed forward in place with the smallest correct change; never hold a file to get past it and never skip the check. A conflict with upstream is merged keeping both sides. A test made stale by an intended behaviour change is updated to the new behaviour. If it cannot replay, level the checkout and run it again.

CI red on the default branch after the push blocks every deploy that waits on it: fix it forward at once, or, when another session already owns the fix, make sure it lands and check again.

## 2. Deploy every target

`cast deploy --dry-run` says what goes out and what is left alone and why; `cast deploy` sends every target the pushed head moved past whose policy is `release`, in order, and waits for those that deploy themselves on a push. Targets named in the arguments go out whatever their policy. Let each send run to its end: a deploy started under a short timeout is cut off mid-send.

When a step stops, read it (`cast line deploy show dp-N`) and fix the cause. A target `cast deploy` refuses because another machine publishes it is sent by that machine: `cast line deploy --target <name> --queue` asks it to run the send, as the Deploy button does, and you wait until the target reads live. When that machine is offline or only its owner can act, the refusal goes to that person with `cast decide`, naming the target and what is waiting on it. A gate or approval that refuses goes to the person with `cast decide`, carrying what the gate saw. Before re-sending a target that reads as still waiting, read what is actually live (its `live` reader, such as a release's source commit): a release cut from a later commit than the one recorded already carries the work, and a re-send would wait on a commit CI never runs.

A target the repository deploys that `.codecast/deploy.toml` does not declare is deployed by hand this time, then added as a `[[target]]` with its `run`, `when`, `live`, `rollback`, `policy` and, when it has them, `after`, `ci`, `gate`, `rollout` and `finish`. A send that dispatches one GitHub Actions run doing those itself mirrors its jobs as steps: `gate = "cast line deploy follow --jobs gate,evals"`. `gate` and `rollout` need a cast that reads them on every machine that deploys (`cast line deploy targets` names a key a machine's cast ignores). `cast line deploy targets --publish` publishes the declaration.

## 3. Leave the checkout clean and level

Deploys push commits of their own (a release's version bump), and other sessions keep writing while you work. Finish with this loop in the main checkout:

```bash
git fetch origin
git status --short
git rev-list --left-right --count HEAD...origin/<default>
```

- Behind: level the checkout (above).
- Ahead: commits here never reached origin; `cast ship checkout --commits-only` pushes them (with a `flow`, run a pass).
- Any line in `git status`: new work written during the run. Ship it with another pass (step 1) and deploy what it touches.

Repeat until the status is empty and the counts are `0 0`. Then `cast land leftovers`: it fails when HEAD is off origin or a file still holds content it held at the recorded freeze that never reached origin, and names each with why it stayed. Resolve each and run it again. Tell any session whose open pull request or flow run holds work this run pushed (`cast send <id> --done`) that it is on the default branch, so it closes the duplicate.

## 4. Release the trees

`cast land scan --hosts` should now read every tree you applied as `landed`; `cast land prune --hosts --yes` archives and removes the landed, empty and stale ones. `live`, `held` and `run` trees stay.

## Report

The commits pushed, each with the session it came from and the tree or parked branch it was brought in from; fixes made to get checks or CI green; each target with its dp-N, the sha and version that went live or why it was left alone, and its rollback; trees released per machine, and every tree left in place with its reason; any file kept out of git and why; and the final `git status --short` (empty) and ahead/behind counts (`0 0`).
