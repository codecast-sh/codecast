# Pull requests in sync with GitHub

A pull request lives on GitHub. Codecast holds a copy of it, keeps the copy
current from GitHub's webhooks, and sends every action a person takes here back
to GitHub. The page, the CLI and an agent all act through one server layer, so
nothing one of them can do is missing from another.

## S1. The row

`pull_requests` is one row per pull request per team. `team_id` is routing,
never access: a member of the team reads it, nobody else does. The row carries
what GitHub knows (state, draft, head and base, files, commits, checks, labels,
assignees, requested reviewers, mergeability) and what codecast adds (the
shepherd session, linked sessions, tasks the pull request closes).

Comments on the pull request are `review_comments` rows: a line comment, a
conversation comment, or a reply (`parent_id`). A row written on GitHub has
`author_kind: "github"` and the GitHub ids; a row written here has
`codecast_origin: true` and gains the GitHub ids when it is mirrored.

Reviews are `reviews` rows: one per GitHub review, with the verdict, the summary,
and `github_review_id`. A line comment submitted inside a review carries the
same `github_review_id`, which is how the timeline nests it under the review.

## S2. Inbound: GitHub to codecast

Every delivery lands in `github_webhook_events` and is processed by the handler
for its kind (`githubWebhooks.ts`): opened, synchronized, closed, reopened,
edited, draft, ready, review requested, labeled, assigned; reviews (submitted,
dismissed); review comments (created, edited, deleted); review threads
(resolved, unresolved); issue comments on the pull request; check runs, check
suites, workflow runs and commit statuses; pushes.

Two rules keep the inbound side honest:

- A comment codecast posted comes back as a webhook. It is recognised by its
  GitHub id, recorded at mirror time, and skipped. A note submitted inside a
  review may echo back before its id is recorded; the same words on the same
  line of the same pull request from an unmirrored codecast row is that note, and
  the row is adopted rather than inserted twice.
- Who may wake the shepherd is one rule, `lib/prWakeAuthor.ts`, used by
  conversation comments (`issue_comment`, wake reason `issue_comment_created`),
  line comments and reviews. A person, not a bot, whose `author_association` is
  OWNER, MEMBER or COLLABORATOR and who is not the pull request's author. An
  absent association is no role, except for a teammate whose organization
  membership is private (GitHub sends them as CONTRIBUTOR or NONE): a codecast
  user with that linked GitHub account (by id when the payload has one, else the
  login, without case) who is a member of the pull request's team counts as
  holding a role. It is read only when the association gives none, and bots, the
  author and the session's owner stay out. Everyone's comments are stored and reach the
  briefing, fenced with their association; only the rule decides the wake. The
  session's own words never wake it, also on someone else's pull request: the
  author is the GitHub account of the person who owns the shepherd conversation
  (`users.github_username` without case, then `users.github_id`). An owner with
  neither linked cannot be told apart that way, however long after a run the
  words arrive, so there only a teammate with a linked GitHub account who has
  signed in to codecast wakes it, for comments, line comments and reviews alike.
  A member that a GitHub org import made has not signed in, and may be the
  owner's own GitHub account. Everyone else's words are
  stored and listed at the next wake. `prShepherd.wakeLimits` and
  `cast pr show` say so, and the pull request page offers the owner the link to
  Settings > Accounts. A limit that stays: when the account the owner linked is
  not the one `gh` uses on their machine, the session's comments are somebody
  else's words to codecast.
- A comment written in codecast (`codeComments.create`, on the page or a line)
  wakes the shepherd too, through `prShepherd.wakeForCodecastComment`, scheduled
  once with the row. Its rule is `codecastCommentMayWake` in the same file: a
  person's words (not `author_kind: "agent"`), from someone who can open the pull
  request (a member of its team) and is neither the session's owner nor the pull
  request's author. A note in a review not yet sent wakes nothing. The GitHub
  copy of the comment is adopted as its echo, before or after the wake, and an
  echo wakes nothing, so the session hears it once. A comment that names the
  session reached it as a message already and does not wake it again. In the
  briefing a teammate's codecast comment is an ask on a line as on the page
  (`lib/prOutstanding.ts`); an agent's or the owner's reply still answers a
  thread.
- A page comment written in codecast comes back as an echo. When no GitHub id is
  on the row yet, a codecast row from the last five minutes (read through the
  `by_pull_request` index range on `_creationTime`, not every comment) with the
  same words, that the mirror posts as a page comment, and whose author is who
  the mirror posts as, is adopted (id, link, avatar) and the webhook stops
  there, as for a line comment; `recordMirror` landing later writes the same
  values again. Who the mirror posts as follows `mirrorTokenFor`: the App's bot
  (`<GITHUB_APP_SLUG>[bot]`) when the team has the App installed, else the
  linked GitHub account of the row's own author. A reviewer's identical words
  are therefore their own comment. "Goes out as a page comment" is one
  predicate (`goesOutAsPageComment`, `lib/prPageComments.ts`) shared by the
  mirror and the search, so a row with a file but no line, or no head commit, is
  found too. An older row is not an echo.
- Each pull request has a choice, `shepherd_wakes`, set with
  `prShepherd.setShepherd`, `cast pr shepherd on --wake work|everything` or the
  menu in the page header (absent means `work`). `work` wakes the session for
  what needs its hands: a person's comment or review with words, changes
  requested, a failed check, a conflict. `everything` adds the news: checks
  going green, an approval without text, a bot's review or comment, and an
  edited comment or review. Both choices keep the rules above: a person needs a
  role, the session's own words and codecast's own App bot never wake it, and a
  push, "behind" or a review request stays quiet. The news reasons are the
  noise reasons (`NOISE_REASONS`, `lib/prWakePrompt.ts`); a wake for one is
  dropped unless the row says `everything`, and a stale one (green checks that
  have gone red) is dropped when the message is made. A CLI that sends `wakes`
  to an older server reads the answer for it and does not claim success.
- Events close together are one message (`lib/prWakeBatch.ts`, planned by the
  pure `lib/prWakePlan.ts`). A wake stores its reason on its pull request and
  starts the chain with a first wait of 30 seconds (`BATCH_FIRST_WAIT_MS`), or
  joins the live chain. When the chain fires, the whole session is read: if
  any trigger of the session's shepherded pull requests is running (or was
  scheduled less than three minutes ago and not picked up), the chain waits on
  with the growing waits below. Otherwise every pull request of that session
  with waiting reasons goes in one message, at most five (`BATCH_MAX`): the
  pull request with the most severe reason leads and its trigger runs, the
  others follow in the same prompt, each with its own heading, link, reason
  and comments. A pull request that was turned off, merged, closed or moved to
  another session while it waited is left out. Handing over clears reasons and
  chain mark and sets the stamps and wake count of each pull request that went.
  What did not fit keeps its reasons and chain. A single pull request's prompt
  is the one it always was. The run belongs to the lead's trigger:
  `shepherd_wake_task_id` names the trigger that carried a pull request's last
  wake, and `retire` and the unread check below read it, so a pull request
  that went along reads the lead's run as its own. Rebinding
  to another session, turning it off and turning it on again after off clear
  it; turning on what is already on, for the same session, keeps it, the
  reasons and the chain, whether or not the choice changes (a skill runs that
  again and again). The comments of up to five pull requests are read in one mutation
  against a budget of 3000 rows (`BATCH_READ_BUDGET`): the lead always goes,
  and each further pull request goes only while the budget is unspent.
- A message nobody picked up is one message per session, and it is rebuilt
  whole (`lib/prWakeUnread.ts`). A machine can sleep for hours, so the trigger
  keeps its message until a run has sent it. For a pull request `p` and the
  trigger `T` that carried its last wake (`shepherd_wake_task_id`), the message
  is unread when `T` is scheduled with a `run_at` and no run finished
  (`last_run_at`) as late as `p.shepherd_last_wake_at`. A claim is no proof,
  since the machine claims first and sends after, so the message of a failed
  run's retry is still unread. Until three minutes after its `run_at`
  (`PICKUP_GRACE_MS`), which for a retry lies ahead, an unread message counts
  as a run going. Past that, a chain that fires takes it back:
  every pull request it covered is a candidate again, with its last reason
  (when still true) and whatever waits now, and the new message goes on the
  same trigger `T` whoever leads its text, so the trigger that carries a
  message and the pull request that leads it can differ. A trigger that cannot
  be used (moved to another session) has its `run_at` cleared, so its old
  prompt never goes out. Taking a message back and rebuilding it is not a new
  wake: no second wake count, no second noise stamp. Pull requests that do not
  fit in the five keep their reasons and a live chain; the chain waits for a
  pickup without a limit, where waiting on a running run has one. An event on a
  pull request the message never covered does not schedule its own trigger
  beside it: it joins the rebuilt message. When the message is built, a review
  reason is dropped if every review it can stand for (newer than the last
  wake) was handed to the session directly (`session_delivered_at`).
- The trigger that carries an unread message stops holding it before anyone
  read it. The followers' briefing sits on the lead's trigger, so every way
  that trigger can end or change gives the others their reasons back, and
  all of them are decided in one place, `followShepherdTrigger`
  (`lib/agentTaskRows.ts`, called by `patchTask` with the row as it was before
  the write). It does not import the give-back, because that file is imported
  by about twenty modules and the prompt and chain code would join every one
  of their closures. It schedules `prShepherd.handBack` with a snapshot of the
  trigger, which runs a moment after the write and calls `giveBackWakes`
  (`lib/prWakeUnread.ts`). The pause clears the trigger's `run_at` in the same
  write, so a message never goes out in the gap.
  What is given back is each pull request's last reason (if still true) and
  what waits, with a chain to ride on its own trigger, and its stamps of that
  wake (`shepherd_wake_task_id`, `_last_wake_at`, `_last_wake_reason`) are
  cleared, since the wake reached nobody; the next try judges its reviews
  against every review, so one the session never heard is not dropped (one it
  did read may be named a second time, the cheaper mistake). When that wake
  went out stays on the row as `shepherd_unheard_at`: the page comments it
  stamped (`shepherd_listed_at`) were never listed to the session, so the next
  wake lists them again, also when the author has spoken since, and clears it.
  The same holds for a pull request that did not fit the rebuilt message and
  for one whose review was handed to the session directly. A trigger holds
  an unread message whether it is scheduled or paused (`carriesUnread`); only a
  scheduled one is taken back by a chain (`unreadWake`), a pause being a
  person's choice.
  - Spent (the pull request merges or closes, it is turned off or on again
    after being paused, the trigger is cancelled from its page or with
    `cast trigger cancel`, its run failed for the last time): the others get their reasons back, the owner is
    left out.
  - Moved to another session (`moveTrigger`): the old session's others get
    theirs back, and the trigger starts over with a briefing of its own and
    no `run_at`.
  - Paused: everyone on it gets their reasons back, the owner too, and its
    `run_at` goes, so a resume never delivers a message that names pull
    requests which were told on their own meanwhile. Its prompt becomes a
    briefing about the owner alone, since "Run now" sends what is stored. A
    pull request whose trigger is paused is not told in anyone else's message
    either. Resuming starts the owner's chain again.
  - Killed with its session: nothing is given back then, since every pull
    request of the session goes with it. Re-arming the killed trigger gives
    everyone on its message their reasons back (re-arming drops the `run_at`
    in any case), whether the undo comes in seconds or hours, so the message is
    built again from what is true then and goes out once. A pull request that
    ends, moves or is turned off meanwhile takes nothing from the others: the
    message stays on the trigger that held it, even when that one does not come
    back (`giveBackFromSpentCarrier`).
  - A follower leaves (to another session, or turned off) or ends (merged,
    closed) while its last wake sits unread on the lead's trigger: the others
    on it, the lead too, get their reasons back and the trigger's `run_at` is
    cleared, so the agent is never sent to work on a branch another session
    now has or on a pull request that is over.
  A run already going is left alone, since it holds the message. Not covered:
  a killed session whose lead's trigger is re-armed by hand, alone, before the
  undo brings the others back.
  A chain waiting for a message to be picked up never gives up, and looks again
  less often as the message ages (`pickupWait`: a quarter of its age, between
  two minutes and a quarter of an hour). Turning on what is already on with a
  new choice drops the reasons the choice no longer wakes for, and with none
  left the chain's mark goes too. On a trigger a person paused, the same call
  changes the choice and leaves the trigger paused (no second trigger), with
  the reasons waiting for the resume; turning it on with no choice is asking
  for it to run, so that resumes it (the page's Resume button). The page and `cast pr shepherd status`
  read a paused trigger from its own status (`wakeLimits.paused`,
  `shepherd.trigger_status`), because the pull request row stays enabled.
  A message taken back keeps every reason its last wake was built from
  (`shepherd_last_wake_reasons`, beside the headline an older row has alone);
  a pull request that cannot be told in it (its trigger is paused) is left out
  and keeps its reasons for the resume. A review counts as new to the session
  from the later of its own time and the moment codecast learned of it, so a
  late webhook is not lost behind a review handed over directly.
- The news is limited per session: at most six noise wakes an hour over all its
  pull requests (`NOISE_PER_HOUR`; the stamps sit on the lead,
  `shepherd_noise_wakes`). Past the limit a noise reason waits and goes out
  when the hour allows, or rides along with the next wake that needs work.
  Work is never held back and does not count. A chain whose reasons are all
  noise and whose session is at the limit schedules one call for the moment the
  limit frees, not a polling chain.
- A wake that finds the session mid-run retries with waits growing to two
  minutes until the run's own limit has passed (`lib/prWakeRetry.ts`). A run
  of another pull request's trigger has no such limit for this one: after its
  twenty tries the wake looks again every quarter of an hour until that run
  ends, since a machine asleep on one pull request is not a reason to lose
  another's comment. A killed session keeps the reasons of its pull requests
  while it is killed, and the undo starts their chains again. One live
  chain per pull request, named by `shepherd_wake_chain_until`: a deadline (the
  retries' total wait plus slack, with a fraction so two chains never share a
  number) that is also the chain's identity, passed to each retry as `chain`. A
  wake that finds the run going joins the chain only while the deadline is in
  the future, else starts a new one. A retry whose `chain` is not the number on
  the row stops at once and writes nothing, so a reasons list left by older code
  or a lost scheduled call cannot pass for a live chain, and an old chain's end
  cannot clear a newer chain's reasons. The handover clears the mark, giving up
  clears it with the reasons (its own chain only), and turning the shepherd off,
  closing out, binding to another session and turning it on after off clear it where they clear the reasons (turning on what is already on keeps both). A retry
  scheduled before the mark existed carries no `chain` and counts as a new
  wake. A retry writes only when the list changed.
- What the wake prompt lists (`lib/prOutstanding.ts`): line threads whose last
  word is not the author's or the owner's (a line note anyone wrote in codecast
  counts as the author's, so a teammate's is left out too), and the page's ordinary comments read
  as one conversation. The wake that first lists a page comment stamps it
  (`shepherd_listed_at`); it leaves the list when the author or owner speaks
  after that stamp, and a GitHub edit clears the stamp. The page has no threads,
  so one answer clears every comment listed in the same wake. A wake that
  replaces one no run has finished with (`last_run_at` is older than that wake,
  `lib/prWakeUnread.ts`) counts the comments that one stamped as not yet listed,
  and stamps them again, so they stay across any number of unread wakes. A
  claimed run is no proof: the machine claims first and sends after. A comment
  already answered may be listed once more after the shepherd is turned off and
  on. A wake reads the newest 1000 comments and reviews
  (`lib/prWakeContext.ts`), and says "at least" when there are more. The newest 25 show,
  in time order, with a line counting the older ones (which are not stamped). A
  page comment keeps 2000 characters, a line comment 400, and a cut says so and
  links the comment.
- A dismissed review stays in the history as `dismissed` and counts for nothing
  in the review decision. The decision is the newest verdict of each reviewer;
  one request for changes outranks any number of approvals.

A team install that lands, or gains repositories, backfills the pull requests
already there (`githubApp.backfillInstallationPulls`) through the quiet upsert
`pull_requests.syncPRFromGitHub`, which replays no "opened" moments. A page
opened on a pull request the backfill did not reach asks GitHub for it once
(`githubApp.fetchPull`).

Opening Commits or Checks also calls `prDetails.refresh`, including for rows
already cached and for closed or merged pull requests. The action verifies PR
access before resolving a credential, reads the requested details, and stores
them through `prDetails.apply`. The normal PR feeder carries the result into
the local store. The page keeps cached rows visible while loading and shows a
retry on failure. An empty list is shown only after a successful read.

Checks include check runs and commit statuses on the head commit. A changed
head rejects an in-flight result, and check webhooks newer than the read are
preserved. The PR detail subscription observes commit and check contents, so
updates with unchanged counts still repaint. Commit reads paginate up to
GitHub's 250-commit PR endpoint limit; a larger known count is retained.

## S3. Outbound: codecast to GitHub

Every change made here reaches GitHub, through the App's installation token
unless the act needs a person's name on it:

| Act | Path | Token |
| --- | --- | --- |
| Comment on a line or the conversation | `codeComments.create` then `mirrorToGitHub` | App |
| Reply | same, posted under the parent's GitHub id; waits while the parent is still in flight | App |
| Edit, delete | `mirrorEditToGitHub`, `mirrorDeleteToGitHub` | App |
| Resolve, unresolve a thread | `mirrorThreadResolution` through GitHub's GraphQL review thread mutation | the person's, then the App's |
| Review with a verdict | `reviews.submitReviewWithNotes`: one GitHub review carrying every pending note | the person's only |
| Merge, close, reopen, draft, ready, reviewers, title, body | `prCli.*` verbs | the person's, then the App's |

A GitHub installation token cannot resolve a review thread ("Resource not
accessible by integration"), so resolution prefers the resolver's own token.

Nothing on the outbound side writes the pull request row. GitHub answers every
act with a webhook, and the inbound handler is the one writer. That is what
keeps the two sides from disagreeing.

## S4. The review is a batch

![A review submitted in codecast reaches the owning session as one message; everything GitHub reports arrives as a webhook and wakes the session through its standing pr_shepherd trigger](../diagrams/pr-shepherd-wake.svg)

A note written with the review switch on is a `review_comments` row with
`pending_review: true`. It is the author's alone: every read path hides other
people's pending notes, nothing announces it, nothing mirrors it. The notes
leave together, one of two ways:

- **To GitHub**, as one review with a verdict and a summary
  (`reviews.submitPending` from the page, `cast pr review` from the terminal).
  GitHub's comment ids come back and stamp the rows. When a session owns the
  pull request (`shepherd_conversation_id`), the same submission then hands the
  whole review to that session as one message: the verdict, the summary and
  every note (`reviews.deliverSubmittedReview`). The delivery is best effort and
  reported in the result as `delivered_to`; a session that cannot take the
  message never fails a review GitHub already holds. The delivery stamps the
  `reviews` row with `session_delivered_at`. GitHub's webhook for the same
  review can land before that stamp, so when the review's author holds a
  codecast account the webhook schedules its wake 20 seconds out
  (`prShepherd.wake` with `unless_delivered_review`) and the wake stands down
  when it finds the stamp. The session hears such a review once, also when it
  goes along in a batch. A review by anyone else wakes the session, after the
  first wait.
- **To a session**, as one message with no verdict
  (`reviews.handPendingToSession`). The notes stay pending, so the same batch
  can still go to GitHub after the agent has acted.

Both messages come from one builder, `buildReviewBatchPrompt` in
`@codecast/shared/comments`, which `cast review send` also uses. A verdict
changes the opening line and what the agent is asked to do; the notes render the
same way on every path.

`cast pr comment --hold` adds a note from the terminal, `cast pr notes` lists
them, `cast pr review` sends them.

`cast pr shepherd on` (`prCli.shepherd`, then `prShepherd.bindShepherd`) binds
the owning session and creates its standing trigger, an `agent_tasks` row with
the `pr_shepherd` event filter. `wakeShepherd` sets that trigger's `run_at`
with a prompt rebuilt from the current row; a merge or close retires it. A
session's card (`conversations.pr_status`) keeps its newest open pull request as
it always did and lists the rest of its open ones in `others` (the last opened
first, which never moves, so a check run rewrites nothing; at most 20: id,
repository, number, title, state), written in the same patch and
only when something changed. A line's `state` is the shepherd's own word for it
(`ci_red`, `changes_requested`, `conflicts`...), so the card can tell which one
needs something: it draws one chip, the one that most needs something, and a
"+N" that opens them all in the same order (`lib/prCardChoice` on the web, over
the primary, the others and the session's linked pull requests, each once).
Every line on the card carries its pull request's own team, and a reader is
shown the lines they may open (`prStatusFor`, `prStatusCargo`, `lib/access.ts`):
the first of them leads the card, and a reader who may open none has no card. A
link's viewer has none at all (`lib/shareLinkFields`). Nothing about who reads the
session is decided when the card is written, so a change of its visibility or of
its owners needs no redraw. A rebind draws the card again, for the session the
pull request left.

## S5. One action layer

`prCli.ts` is the server behind `cast pr` and behind the pull request page.
Every verb resolves the caller from a CLI token or a signed in session, resolves
the pull request from whatever the caller named (a number, `owner/repo#n`, a
URL, a session, a branch), picks a token, makes one GitHub call, and answers
with GitHub's own words when GitHub refuses. The page calls these verbs by
name; the CLI reaches them through `/cli/pr/*` routes in `http.ts`.

## S6. The page

`/pr/:owner/:repo/:number` reads the pull request and its comments from the
store (`pullRequests`, `codeComments`); reviews still come from
`reviews.getReviewsForPR` through `useQueryNoThrow`. Its four views,
Conversation, Files, Commits and Checks, are paths of their own
(`.../files`, `lib/prView.ts`), on keys `1` to `4`. The header names the state, the merge standing, the review
decision, the labels and the assignees, and carries the verbs: the review menu
(what is waiting, the verdict, submit or send to the session), merge with its
method and branch deletion, and the rest behind one more button.

Files carry the review. Every row of the diff shows a `+` in its gutter under
the cursor, and that button opens the composer on the line; clicking a line
number selects the line, shift click extends the run, and `+` on a selected row
comments on the whole run. `DiffView` draws that button only for a surface that
owns its comments (`onLineComment`): a diff inside a message keeps its single
handle in the message's margin, which the pull request page has no room for,
because its diff sits flush inside a clipped card. A switch above a fresh
line's composer chooses between holding the note and posting it now; a held note is drawn dashed; the tree
counts open threads and held notes per file and dims files marked viewed. `n`
and `p` walk the open threads, `m` marks the file viewed and moves on, `r`
opens the review menu. While notes are held, `PRReviewBar` pins the review to
the bottom of the page and `r` opens the menu there. The conversation nests each
review's line notes under it, and hides the empty "commented" reviews GitHub
wraps a lone reply in.

## S7. Shepherding without the App

A repository the GitHub App does not serve has no webhooks and no `pull_requests` row. A person can still shepherd one of its pull requests from their own machine: the machine's `gh` reads it, and codecast keeps what it read in `watched_pull_requests`. The wake rules are the ones S2 describes. There is one set of them (`wakeSession`, `buildWakePrompt`, `prOutstanding`, `prWakeReasons`, `prWakePlan`, `prWakeUnread`), and they read a row of either table through `lib/shepherdRows.ts` (`WakeRow`, `shepherdRowsOf`, `readWakeRow`).

**The setting is per machine and off by default.** `cast pr shepherd polling on|off|status` writes `shepherd_polling` in `~/.codecast/config.json` (also settable with `cast config shepherd_polling true`). With it off the daemon loads nothing and sends nothing: `hostWorkTicks.ts` reads the setting before it imports `watchedPrPoll.ts`.

**Turning one on.** `cast pr shepherd on <number or link>` asks the server first. When the App serves the repository the answer is the usual row. When it does not, the CLI reads the pull request with `gh` and posts what it read, with the comments and reviews already on it, to `/cli/pr/watch`. If `gh` cannot read it (signed out, no access, not found) the command says so and turns nothing on. With polling off it says how to turn it on. `off` and `status` fall back the same way. A session can shepherd both kinds of pull request at once.

**The table.** One row per person per pull request, `user_id` and `workspace: "user:<id>"`, no `team_id`: nobody else can read it. The card's line for it carries no team, so only the session's own person is shown it (`prStatusFor` reads a line with no team as the owner's alone). A teammate who may read the session, a summary reader and a share link get the App's lines and never this one. The message that wakes the session goes to the session itself and is not a card. The row is in the account deletion list and the session delete and temporary-session plans (`lib/conversationRows.ts`). It holds the fields of the pull request the card and the rules need, `notes` (the newest 40 comments, line comments and reviews, for the briefing), `seen` (up to 300 `kind:id@time` keys of notes already counted), `read_at` (the machine's time of its newest look), `looked_at` (the server's time of the last write), `problem`, and the `shepherd_*` fields under the names `pull_requests` uses.

**Who can see what.** Every lookup by repository and number goes through `by_user_repository_number` with the caller's id first. An id that is not the caller's answers exactly as an id that does not exist, so asking about a pull request never reveals that someone else watches it. A report is accepted only from the owner's token, only for a row the owner turned on, and never creates a row. The session named when turning on must be the person's own.

**What the machine reports.** Each note carries its author as GitHub gave it: login, id, type and association. The machine never says whether a note may wake the session. The server decides with `mayWakeShepherd`, which for a watched row has no team to fall back on: only GitHub's own association (OWNER, MEMBER, COLLABORATOR) counts. Each look also names the account gh is signed in with, and the row keeps the last five (`readers`), since two machines may be signed in to different ones. The session posts through one of them, so their words never wake the session, even when the person has not linked GitHub to codecast. The rule of S2 for an owner with no linked GitHub account (only a teammate with a linked one wakes the session) holds here only while the row names no account, since a watched row has no team to ask. Because only the association counts, a teammate whose organization membership is private does not wake the session here. Everything reported is untrusted. Every field has a size limit and every list a count limit, checked on the server (`LIMITS` in `lib/watchedPrReport.ts`: 30 pull requests per person, 10 reports per call, 100 notes per report, 2000 characters per body), and the briefing fences each note with its author through the same prompt builder as S2. The `gh` token never leaves the machine. The query and its variables go to `gh api graphql` on stdin, and nothing sent to codecast carries a credential.

**One look, one wake.** A report is applied in one mutation per pull request: it checks `seen`, stores the notes it counted and wakes the session in the same transaction. So two machines reporting the same comment, a daemon restart that reports everything again, and a duplicate call each wake once. A machine never sends a time. It says how long ago it looked (`read_ago_ms`, its own clock against its own clock), and the server works the time out on its own clock (`lookTimeOf`, clamped to between now and five minutes ago), so two machines whose clocks are ten minutes apart are never compared. A report older than the row's newest look is ignored whole and answers `stale`, so a late answer from a slow machine cannot undo a newer one. The machine does not count a stale answer as sent: it looks again and says it on the next cycle. Turning on sends the same field.

**A message nobody took.** The rule of S2 holds: what a wake listed counts only once a run has finished after it. A note keeps the time a message listed it (`listed_at`), as a page comment keeps `shepherd_listed_at`, and the next wake lists again the notes whose time is that of an unread message.

**The first report.** The line between "was already there" and "is new" is the set of notes the machine read when the person turned it on, kept in `seen`. It is not a clock. Anything the machine has not counted wakes on the next look, so a comment written between turning on and the first report is heard, and what was on the pull request at turn-on wakes nothing. Turning on again for the same session keeps `seen` and what is pending.

**Cadence and cost.** The daemon looks once a minute. It asks codecast for its list only every 5 minutes (an empty list also every 5 minutes) and otherwise reuses the list that came back with its last report. It reads up to ten pull requests in one GraphQL request, one alias each, and reports them in one call, which is as many as the server takes. Of each pull request's newest commit it reads up to a hundred checks and the rollup's own state, puts the failing first, then the running, then the rest, and only then cuts to the forty it stores. When GitHub's rollup says failing or pending and nothing in the list says so (more checks than were read), one check called "other checks" stands in for the rest, so the stored state is never green while the whole is not. Measured with `rateLimit` on ten open pull requests of a public repository, the request costs 2 points of the 5000 an hour (1 point for a single pull request), so a look every minute is about 120 points an hour. A quiet pull request is reported every 9 minutes, and the server writes the time of the look down at most every 10 (`LOOK_REFRESH_MS`), on the row and on the session's card, which needs it to say that the machine went quiet. So 1440 looks a day are at most 144 writes of each for a pull request where nothing happens. While a problem lasts the same holds: it is said again every 9 minutes and written again on the row and the card at most every 10 (the card keeps the time it was said, `problem_at`), so a problem costs at most 6 writes an hour of each. The machine's `gh_watch` is written again with every such write, so the mark on a card and the fix it leads to grow old together. A problem that nobody said again for 30 minutes reads as a machine that is off. Failures back off from a minute to 15 minutes. A rate limit answer, or a remaining budget under 50, stops the machine until GitHub's own reset time, and while it waits it says "rate limited" again every 9 minutes, so the card does not read the wait as a machine that went off. A cycle slower than a minute is never joined by the next: the second leaves at once.

**Paging.** The first request holds the newest 50 comments and 20 reviews (30 line comments each). When the oldest of them is newer than what the server already holds (`since`), the machine reads up to 3 more pages backwards. If that is still not enough, or a review has more than 30 line comments, the oldest words are left out and the daemon's log says so. Edits to comments older than the first page are not seen. A comment older than everything counted so far, which a deletion can let into the newest hundred, is not news. The machine cuts each text to 2000 characters before it sends it.

**The chip.** `conversations.pr_status` is the same row it was and gains an optional `watch` (`looked_at`, `problem`, `device_id`, `problem_at`) on the primary and on each of `others`, so an older client reads it as before. A watched pull request has no codecast page: its number opens GitHub in a new tab (`lib/watchedPrLink.ts`). The card says something only when the person has to act, and where it says it depends on the stop (`watchStopped` in `contracts/watchedPr.ts` names the group):

| `watch` state | Card | Hover | Session panel |
|---|---|---|---|
| looking, no `problem` | nothing | nothing | nothing |
| `signed_out`, `no_access` | a mark beside the number that leads to the fix | the sentence | the mark and "gh signed out" or "gh no access" |
| `rate_limited` | nothing | the sentence, on the chip | "rate limited", dim |
| last look, or a problem's last telling, older than 30 minutes (`LOOK_STALE_MS`) | nothing | the sentence, on the chip | "machine off", dim |
| `not_found` | nothing | nothing | "not found", dim |

A rate limit ends by itself and a machine that is off is normal, so neither gets a mark. The "off" state is derived at render from `looked_at` (or, for a problem, `problem_at`) on the coarse clock, so nothing is written for it. A chip re-renders on that clock only when what it says changes, and one with nothing watched not at all. What needs the person wins the card's one chip: `watchedNeed(state, stopped)` ranks a line whose `problem` is `signed_out` or `no_access`, and still being said, before everything else (-1), in the one table the server's `cardStatus` and the web's `prNeed` both read. A problem that went stale no longer leads, when the card is next drawn or written. The mark is its own target beside the number (a link cannot hold a link, so the chip is a wrapper with two targets, and in the "+N" list and the panel's stack the mark stands beside the row or the button). The press area reaches past the glyph and the chip stays as tall as it was. A press leads to `/settings/devices?machine=<id>`, the machine's own row, open, with `GhWatchCard`: the command `gh auth login` with Copy. For no access the card names the repository. An older cli sends no machine, so the mark leads to the page itself, and an id that no longer exists opens the page as it is. The phone draws no watch state.

**Several machines.** A person may watch one pull request from several machines, and each says what it sees. The row keeps the last look of each (`machines`, at most five, a machine the cli does not name is one called ""), and its `problem` and `problem_device` are what they add up to (`lib/watchedMachines.ts`): no problem while any machine looked cleanly in the last 30 minutes, whatever another says, else the newest machine's problem. A machine with a problem shows at once, and when the machine that looked cleanly goes quiet, the next report of the one with the problem puts its problem on the card. The cli sends its device id with each request, and the server uses it only when it is one of the caller's own devices (`ownDevice`), so an id that is someone else's, or none, counts as no machine. A machine's first look of a row is written at once, then its quiet looks at most every 10 minutes (`LOOK_REFRESH_MS`).

**What a machine says of its gh.** `devices.gh_watch` (`problem`: `signed_out` or `no_access` with the repositories, `at`) is what the devices page shows on the machine's row: "gh is signed out" or "gh has no access to <repos>", counted in its pool's "N needs attention". It can name a private repository, so it is written only by the poll (`watchPoll`), read only by the owner's `listDevices`, and left out of every teammate projection (`listAgentBoxes` and the other lists name their fields). A look that says signed out sets it. Any look that got an answer from GitHub proves gh is signed in, so a clean look, a pull request that is gone and a repository gh cannot open each lift "signed out", and a clean look or a gone pull request lifts that repository's no access. A rate limit says nothing of who gh is. GitHub answers a private repository the login cannot open exactly as it answers one that does not exist ("Could not resolve to a Repository"), so that is `no_access`, and its words cover a mistyped name: check the name, or sign gh in with an account that can read it. A pull request GitHub cannot find in a repository it can open is `not_found`. Only repositories still watched are kept, so turning one off lifts its no access. It is written when its state changes, and again, with a new time, only when a look of that call supports it and the last write is 10 minutes old, so that a machine that stops polling does not stay signed out for good: the page ignores a report older than 30 minutes. A machine that reads well writes its row about every 10 minutes and its device never. With nothing left to watch the poll clears it.

**Ends.** A merged or closed pull request stands the shepherd down and deletes the row. So does the end of its trigger when it was not a kill (a cancel, a failed last retry): `patchTask` turns the row off and schedules the give-back (`prShepherd.handBack`), which deletes the row once that write is over (`dropSpentWatch`) and reads the card again, and it deletes nothing that was bound again meanwhile or that `shepherd off` or the merge deleted first. A kill keeps the row, disabled, so the undo can turn it back on. A trigger that is brought back after a cancel finds no row: the pull request is watched again with `cast pr shepherd on`. Only shepherded rows count toward the limit of 30 and the poll's list, so a kept row pushes no live one off. `shepherd off`, deleting the session, a temporary session ending, and deleting the account delete it too.

**When the App takes over.** A comment or review that a webhook stored between the App's row being made and the takeover woke nobody. At the takeover, one newer than anything the machine had counted, from someone who may wake the shepherd, gives one wake.

**What the route names.** `/cli/pr/watch` answers `status` with the short id of the session behind the row. It is a `hides` route (`lib/noMemory.ts`): the gate sets `agent_read` and `no_memory`, and the answer names no session that an ordinary agent may not know of, and none to a session that runs without memory.
