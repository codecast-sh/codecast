# Sessions in projects

A project is a workspace for the work in it: its tasks, plans and docs, and the
sessions doing that work. This page covers how a session comes to be in a
project. Plan pl-994 builds the rest on it: a project's default session, the
inbox filter, and the project page that shows everything running in it.

## SP1. One stored fact, the rest derived

`conversations.project_id` holds a project only where a person or the project
itself decided it: the composer's pick, a move (`cast project join`, the
web's move), a project's default session. Nothing copies it onto another row.

Every reader derives a session's project with one rule,
`sessionProjectId` in `packages/shared/contracts/sessionProject.ts`:

1. the session's own `project_id`, unless the repo link put it there (rule 4);
2. the project of the task it is bound to (`active_task_id`): the task's
   own `project_id`, else the project of the plan the task is filed under
   (`plan_id`); else the project of the plan it is bound to
   (`active_plan_id`);
3. its parent's project, by the same rule: `parent_conversation_id` (a worker,
   a fork), else `spawned_by_conversation_id` (any `cast spawn`);
4. the project a repo link placed it in (SP7), when nothing above names one.

So a project's workers, and their workers, belong to it without a write, and
follow it when the session at the top moves. A worker bound to a task in
another project works in that task's project. A parent missing from the
reader's data, or a cycle, gives no answer rather than a guess.

The parent link is broader than nesting (`nestParentIdOf`): a plain spawn and
a fork never nest under their starter in the inbox, but both continue its work.

**A composer inherits the inbox filter's project.** Opened with nothing chosen
(no folder, task, priority or saved start) while the inbox filter includes
exactly one project, the web composer, Ctrl+N and the phone's sheet create the
session with that `project_id`, so it stays in the list the person is looking
at (`inheritedProjectOf`, `store/inboxStore.ts`). Picking another folder,
linking a task or turning on "new project" drops it. The folder's workspace
must be the project's own: an inherited project never moves a session across
workspaces. The inbox spans workspaces, so a project it names outside the open
one is read by id (`useSyncNamedProjects`, `hooks/useSyncProjects.ts`).
A composer opened before that project is known shows no folder and holds Send
until the server answers (`hooks/useProjectLookup.ts`): then it takes the
project's folder, or the usual one when there is no such project. Picking a
folder ends the wait.

## SP2. The folder decides nothing

A project is a stream of work, not a checkout. Several projects share one
repository, and one project reaches several, so a session's folder never puts
it in a project (the same rule the scope feed follows, scopes-and-feed.md F1).
Folder chips and project chips stay separate filters in the inbox. This is the
default. A person can opt a project into a repo (SP7); nothing else changes.

## SP3. Readers

- Server: `effectiveSessionProjectId(ctx, conv)` (`convex/sessionProjects.ts`)
  loads the parent chain, its tasks, and their plans, then applies the rule.
- Web: `workProjectsBySession` (`store/workProjects.ts`) for the inbox chips,
  the project page, the counts and the org lenses.
- Scope feed: `sessionsInScope` (`convex/org.ts`) counts a session in scope
  when its project is a scope project, over the org scan, so a parent costs no
  read.
- The one write: `sessionProjects.setSessionProject({ session, project_id })`,
  any session reference, `null` to take it out. The caller must be able to
  open the session and read the project.

## SP4. A project's default session

A project's default session is its seated lead's standing session, else its
canonical session (`projects.default_session_id`): the first session its own
composer started (`createSession` with `project_id` and `project_default`),
or the session the new-session composer's "new project" switch started:
`createSession` with `new_project` makes the project in the session's own
transaction, in the composer's workspace, with the first message as its
description. It is named after the first message at once and takes its main
session's generated title when that lands (`projects.title_from_session`,
cleared by a rename).
A session born in a team project routes to that team when its folder names
none; who may read it still follows the folder. Hiring a lead whose scope
holds exactly one project with a canonical session adopts that session as
the seat (`projectSessionToSeat` in `convex/orgRoles.ts`), falling back to a
fresh seat when it cannot be adopted.

## SP5. The project page and the inbox filter

The project page opens on its default session, whole, with its own header
(`components/projects/ProjectSession.tsx`), or the composer that starts it.
Every other session in the project is the inbox beside the page: the Inbox
toggle in the project header (`ProjectInboxFilter`) presses the project's
chip there, so the page never lists the sessions a second time. The other
views (Tasks, Timeline, About, Flow, Expectations) sit in one menu in the
header. In the inbox a project is a chip on the folder chip axis under the
key `pj:<id>` (`store/workProjects.ts`): folder and project chips stay
separate, and share include, exclude, shift-add and history.

## SP6. Shared project context

Every session in a project starts out knowing the project. Anything one
session records for all of them reaches every one.

- **Instructions.** `projects.instructions` is free text, capped at
  16,000 UTF-8 bytes (`PROJECT_INSTRUCTIONS_MAX`), counted the way the hook budgets count. It is edited in the About
  view and with `cast project update --instructions <text>` or
  `--instructions-file <path|->`. Sessions get it word for word.
- **Memory is the project's pinned docs.** There is no new table: a pinned
  doc with the project's `project_id` is memory. `cast project remember
  [<project>] "<fact>"` creates one through `docs.create` (`pinned: true`, in
  the project's workspace). With no project named, it uses the calling
  session's derived project. `cast project memory` lists the memory, and
  `cast project forget <doc>` unpins a doc without deleting it. The About
  view lists the memory: each doc opens whole and can be unpinned there. The
  folder-keyed `project_memory` table is a different feature (automatic
  corrections) and is not used here.
- **The block.** `computeProjectContext` (`convex/projectContext.ts`) reads
  the charter's goal and success metrics, the instructions, and the memory
  index (pinned docs the reader may open: the first
  `PROJECT_MEMORY_SHOWN` with a one-line gist, then a count). It also names
  the main session (SP4) and whether the reader is it.
  `projectContextBlock` (`packages/shared/contracts/projectContext.ts`)
  renders all of this once. The block says, as principles, that the memory
  is shared and is added to when every session should know something, and
  that findings which change the project's direction go to the main session.
- **Delivery.** `org.where` carries the context as `project_context`, for
  the session's project by SP1's rule. It
  answers in a workspace with no roles too, as long as the session has a
  project. Because it rides that read, the daemon's per-launch read
  (`prepareLaunchStableContext`) brings it to a brand-new session on its
  first turn: a web composer session born with `project_id`, or a `cast
  spawn` worker inheriting through its parent. `stableContext.ts` prints it
  after the org block. The cache filled for a new session
  (`whereForNewSession`) drops it, because another session's project is not
  this one's. The instructions in the block are cut to fit the hook's
  9,000-byte budget (`fitProjectContextBlock`), and `cast project show` prints
  them whole. After compaction or a resume, the task context hook prints the
  block again from `/cli/projects/context` (`projectContext.forSession`), in
  the room the task block leaves under the same budget, and stable context
  leaves it out so it does not appear twice. `org.where` and `forSession`
  read the project through `projectContext.sessionProject`, which applies
  SP1 and nothing else, so the block, the inbox chips, the project page,
  Outputs and the counts all name the same project for a session.
- **Planning first.** When the project has no goal and the reader is its
  main session, the block says the goal and the success checks are not set.
  It tells the session to work them out with the person before building, and
  to record them with `cast project update`.
- **Working on.** The org block's "Working on" names the derived project, so
  a session that joined a project, or inherited one through its parent,
  shows it.

## SP7. A project linked to its repo

For a person who keeps one project per repo, a project can be linked to a repo:
"this project is this repo". The link is the person's own and opt-in, per
project. It lives in `project_repo_links`, one row per person and target, read
by its owner alone, and it only ever places that person's sessions. SP2 stays
the default for everyone else.

- **What it matches.** A repo is named by the normalized git remote
  (`normalizeGitRemote`, `packages/shared/contracts/gitRemote.ts`), so
  `git@github.com:o/r.git` and `https://github.com/o/r` are one repo on every
  machine, whatever the path. Only that key is stored and sent, never the
  remote. A folder with no remote is linked per machine, by its device (one
  of the person's own) and path (`packages/shared/contracts/projectRepoLink.ts`).
  A folder path is matched as the session carries it: the daemon stamps
  `git_root` from `git rev-parse --show-toplevel --path-format=absolute`
  (`getGitLocation`, `packages/cli/src/gitLocation.ts`), an absolute real path
  with no trailing slash, and a session outside a repo keeps the cwd its agent
  reported (`project_path`), so a link is made from the paths the person's own
  sessions hold (the menu offers exactly those) and is never resolved again.
- **What it places.** A new top-level session of the person, started within
  the hour in a linked repo, gets `project_id` with `project_via_link` set.
  This happens where a session first learns its repo: the web composer's
  create, the daemon's registration, and the first report of a remote after
  the session started. A composer start sent with no target machine has no
  device at create, so a folder link places it when the daemon that picks it
  up registers it (`createConversation` adopting the unowned row). A
  subagent, a worker, an imported old session, a session that already has a
  project, and a session its person took out of every project
  (`project_via_link: "none"`, set by `setSessionProject(null)`) are never
  placed. A project that is done places nothing new. The link is its owner's:
  a session that runs for someone else (a teammate's shared machine, whose
  runner owns it) is never placed by the author's link, and a person with no
  link costs a create one indexed read.
- **Precedence.** The link is rule 4 of SP1, last. A pick, a move by hand, a
  task or plan, and a parent all beat it: `project_via_link` makes the stored
  `project_id` answer only when rules 2 and 3 name none, so a task bound
  later, or a parent in another project, still wins. A pick or a move through
  `setSessionProject` clears the marker, so it is a plain pick from then on.
- **Never later, on its own.** Linking, relinking and unlinking move no
  session. Unlinking leaves the sessions it placed where they are.
- **Move existing sessions too.** An explicit one-time action, reviewed first
  with the count the server will move. It puts the person's own sessions in the
  repo that nothing places (no project, task, plan or parent, and not a
  session they took out of every project) into the project, marked
  `move:<ms>`. It is idempotent, so a second run finds nothing left. It is a
  run of scheduled pages, never one transaction: `projects.moveSessionsToRepoLink`
  only marks the link row (`move_run: "moving"`) and schedules
  `projects.repoLinkPage`, which does one page of at most 100 sessions and
  schedules the next with the cursor (the repo's `auto: true` backfill shape).
  Each page reads only the sessions of the link's own target: for a repo the
  person's rows under each stored spelling of its remote (one exact
  `by_user_git_remote_url` range at a time, stepping from one distinct spelling
  to the next, since conversations store the remote as sent and not the key),
  for a folder their rows under that `git_root`, then that `project_path`
  (`convex/lib/repoLinkScan.ts`). The link row carries the run: `move_run`,
  `moved_count` so far, and when the run is over `move_mark` with the count.
  **The count** in the review is the same pages with nothing written
  (`projects.previewRepoLinkMove`): `preview` on the link row, under the client's
  own nonce, filling in until `done`, and stopping at 1000 (`capped`, shown as
  "1000+"). Count and move share one scan and one predicate, so what the person
  confirms is what moves. **Undo** (`projects.undoRepoLinkMove`) is the same run
  over `by_user_via_link`, the person's sessions carrying that marker, so it
  never reads a teammate's sessions in the project; a session the person picked
  or moved since no longer carries it and stays. While a move can be undone (or a
  run goes) the link can be neither unlinked nor handed to another project:
  the mark would be lost with it. A run whose last page (`run_at`, sent to the
  clients) is older than `RUN_STALE_MS` is dead: the server, the web and the
  phone all judge it by the one `repoLinkRunLive` rule, so it is no longer
  shown as progress, holds nothing by itself, and the row offers Undo (or the
  move) again. A marker with nothing moved under it holds nothing either
  (`repoLinkCanUndo`). A project that is done takes no sessions by the move, as
  it takes none by placement (`takesLinkedSessions`): the server refuses the
  count and the move, neither client offers the move, and a run whose project
  is finished under it stops.
- **Two projects, one repo.** One link per person and target: linking a repo
  another of their projects holds takes it over, and the earlier link goes.
  A project may link several repos or folders.
- **Where it is edited.** The project's About view on the web and the project
  screen on the phone: the repo key it matched, a menu of the repos the
  person's own sessions sit in, a typed remote, the move and its undo (with
  how far a run is), and Unlink.
