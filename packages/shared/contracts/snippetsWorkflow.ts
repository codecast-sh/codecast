// The sections of the agent instructions (snippets.ts) that take a change
// through its gates: workflows and flows, the typecheck a flow's "check"
// segment runs, the pull request a change is reviewed on, and the decision a
// person answers at an approval gate. The publish guide's reference text is
// here too. In their own module so snippets.ts stays under its line pin;
// snippets.ts re-exports them.

import type { SectionSpec } from "./snippets";

export const WORKFLOW_SNIPPET_END = "<!-- /codecast-workflows -->";
export const WORKFLOW_SNIPPET = `
## Workflows

Workflows are DOT graphs with loops, conditions and approval gates, bound to a task or plan (\`cast workflow run flow.cast --task ct-N\`). Flows are the team's library of them: whole flows that take a change to done, and segments (check, review, eval, decide, ship). Run a library flow that fits; extend one and fill its slots when a step needs this change's own work; write a whole flow only when nothing fits.

\`\`\`bash
cast flow ls                    # the library, the workspace's default flow marked
cast flow run --summary "<why>"  # this session's edits, default flow
cast flow run change            # or through a library flow by name
cast flow run - <<'EOF' … EOF   # a flow written here (extends a backbone, or whole)
\`\`\`

To add a check to the project's pipeline or tweak a station's prompt (Review's, say), run \`cast flow edit\` (\`cast flow edit change add lint --after pr --fix brief --run "bun run lint"\`), never a rewrite of the flow file.

\`cast guide workflows\` shows the graph syntax, segments, slots, import and every \`cast flow edit\`.
${WORKFLOW_SNIPPET_END}
`;

/** What `cast guide workflow` prints after the body: the detail an install leaves out of CLAUDE.md. */
export const WORKFLOW_REFERENCE = `
\`\`\`bash
cast workflow run flow.cast --task ct-N     # or --plan pl-N; the dashboard shows progress and gate buttons
cast workflow list                          # available templates
cast workflow push                          # push a workflow to the web UI
cast workflow runs [--change chg-N|--task ct-N|--plan pl-N] # status, change or task, current node, gate, a failed run's reason (-l: machine, run id)
cast workflow show chg-N                    # one run, by its change or task (ct-N): each station's status, time, outcome and session
cast workflow cancel chg-N --reason "<why>" # stop a run; the why (superseded, stuck, wrong change, dropped) stays on it
cast workflow resume chg-N --at verify      # a failed run again from a station (id or label)
cast role line @handle [--set <slug>]       # read or set the workflow a role's tasks run on (default: line)
cast flow profile                           # this repo's flow: commands, finders, limits, where each value comes from
cast flow set <key> <value> | unset <key>   # edit .codecast/line.toml in place: checked, then published to the app
cast flow finder set <id> --source … | rm <id>   # the sources that file signals into the flow
\`\`\`

\`\`\`dot
digraph my_flow {
  graph [goal="$task_title"]
  start [shape=Mdiamond]
  implement [label="Implement", backend=claude, prompt="..."]
  verify [label="Verify", shape=parallelogram, script="npx tsc --noEmit"]
  review [label="Review", shape=hexagon]
  exit [shape=Msquare]
  start -> implement -> verify
  verify -> review [condition="outcome = success"]
  verify -> implement [condition="outcome = failure"]
  review -> exit [label="[A] Approve"]
  review -> implement [label="[R] Revise"]
}
\`\`\`

A node with \`flow="<slug>"\` runs that segment in place: its steps join the graph under the node's name, its plain ends go on by the node's own edges, and \`<node>.exit\` in their conditions names which end it reached. A segment's stop ends the run in its words, unless the node routes \`outcome = failure\`. A flow says what it is on its graph line (\`graph [kind="segment", label="Review", description="...", takes="task,branch"]\`). \`takes="change,branch"\` says it can run a change that no task asked for: its scripts, prompts and commands then name the work \`$run_ref\` (the change, else the task) and say things with \`cast flow note\`, never \`$task_id\`. The \`label\` is the flow's name wherever a person meets it, on the chip beside its sessions and decisions and on its runs: one or two plain words a teammate would say, such as "Change" or "Review", with what it does in \`description\`. A graph that declares a kind joins the pool, and the repo's own flows live in \`.codecast/flows/<slug>.cast\`.

\`\`\`bash
cast flow show <flow>               # its steps, who does each, where each sends the work, and its slots
cast flow validate <flow|file|->    # read it with its segments and slots expanded and name what is missing
cast flow run [flow] --task ct-N    # a task's change (or --change chg-N, --branch, --pr); --title and --summary say what it is; no flow: the workspace's default; no change: this session's own edits
cast flow import <wf_id>            # a Workflow-tool run becomes a flow: your draft until you make it general, then cast flow publish
cast flow publish <flow>            # a repo flow into the team's pool, on the Line page's Flows view
\`\`\`

A prompt or script can live in its own file: \`prompt="@flow/implement.md"\`, relative to the graph. Flows that share most of their steps share them rather than copy them: a variant names its base with \`extends\` and writes only how it differs. A node it writes overrides the attributes it names, \`[removed]\` takes one out, and a node it gives edges keeps exactly those, so each node's routing is read in one file. A station's prompt takes in a shared part at a line that is only \`@include <file>\`. An edit to the base or a part reaches every line on it; \`cast workflow validate <file>\` prints what a variant changes, adds, removes and routes.

\`\`\`dot
digraph trial {
  graph [extends="live.cast"]
  review [prompt="@trial/review.md"]      // its own prompt; every other station is live's
  push [removed]
  review -> card [condition="outcome = success"]
  review -> build
  card [shape=hexagon]
  card -> exit
}
\`\`\`

A finished change goes through a flow before it ships, its run drawn live in the conversation. Asked to change the project's pipeline (add a lint check, tell Review about a house rule, skip a step, run e2e only when some paths change), make the edit with \`cast flow edit\`, never by rewriting the flow: it writes one line in \`.codecast/flows/<flow>.cast\`, validates it, and prints the edit for the conversation. It commits nothing; the edit ships through the pipeline like any change.

\`\`\`bash
cast flow edit change add lint --after pr --fix brief --run "bun run lint"   # red goes back to the session; or --agent, --person; --when "<globs>"
cast flow edit change guide review "Also check the migrations"      # appended to the inherited prompt (prompt replaces it)
cast flow edit change run lint "bun run lint --changed"
cast flow edit change skip decide | when e2e "landing/**" | undo review
\`\`\`

Each line desugars into the edges you would write by hand (the graph hashes the same), and \`cast flow show <flow>\` prints them in words:

\`\`\`dot
digraph change {
  graph [extends="change"]
  lint   [after="pr", fix="brief", label="Lint", shape=parallelogram, script="bun run lint"]  // pr -> lint -> checks; red goes back to the session
  review [guide="@change/review.md"]          // appended to Review's inherited prompt; review__review [...] edits a segment's station
  e2e    [after="pr", fix="brief", when="landing/**", shape=parallelogram, script="bun e2e"]  // runs only when $change_files touches it
  decide [skip=true]                          // ci_card -> merge; what only Decide reached goes too
}
\`\`\`

A heavy command station takes a place in one of the machine's named slots before its script runs: \`local_ci [..., machine_slot="local_ci", no_slot="pr"]\`. It waits while the slot's places are all held (\`cast config local_ci.per_machine <n>\`, 2 unless set) or, past one holder, while the machine is short of memory, up to its \`timeout\`, which starts counting only once it runs. A wait that runs out is the outcome \`no_slot\`, which goes to the station \`no_slot=\` names (here on to the pull request, without Local CI) and stops the run without one; it is an attribute, not an edge, so a station placed with \`after=\` or \`before=\` can say it. \`cast slot ls\` lists each slot's holders and waiters, and \`cast slot run --name <slot> [--wait 15m] -- <cmd>\` runs any command in one (exit 75 when the wait runs out); work in a worktree of its own runs in \`--name worktree\` (one per 16 GB of memory unless \`cast config worktree.per_machine <n>\`).

A backbone leaves part of itself to the flow that extends it: a node marked \`slot="<what it must do>"\`, with \`flow=\` for the steps it runs when nothing fills it. A flow naming it by \`extends="<flow>"\` fills the slot with \`subgraph <slot> { ... }\`, whose steps run in its place as a segment's would: written as a chain they start at the first and leave by the slot's own routes after the last, or they name their own start and exit. A subgraph fills only a slot or a node of its own flow, so the backbone's other stations stay as the team keeps them, and a backbone with an empty slot does not run. \`cast flow run -\` and \`cast flow validate -\` read the graph from stdin, keep it in \`.codecast/session-flows/\` (outside git) as this session's draft, and check it, slots included, before anything starts. A flow written for one change extends a library flow that leaves no slot the same way, placing its own steps with \`after=\`:

\`\`\`dot
digraph flaky_fix {
  graph [extends="change", label="Ship, flaky test"]
  reproduce [after="pr", prompt="Run the flaky test until it fails and name the race"]
  prove     [after="reproduce", shape=parallelogram, script="bun test --rerun-each 20"]
}
\`\`\`
`;

export const CHECK_SNIPPET_END = "<!-- /codecast-check -->";
export const CHECK_SNIPPET = `
## Typechecking

Typecheck TypeScript with \`cast check\`, never \`tsc --noEmit\`. One \`tsc --watch\` per tree and project rechecks only changed files, so answers take seconds and ten sessions asking cost the same as one; fresh \`tsc\` runs rebuild everything and push the machine into swap.

\`\`\`bash
cast check            # the projects your changes reach (--all: every one in .codecast/check.toml)
cast check web        # one project by name, or any directory or tsconfig path
cast check --fresh    # restart a watcher that lost track, then ask
\`\`\`

If a pass is running or queued, wait on it rather than run your own \`tsc\`. A worktree holds a program of its own (gigabytes per project), so give worktrees only to the agents whose edits would collide, and make each with \`cast ws acquire <name>\`, which puts it under \`.codecast/worktrees/\` with its env files, ports and install and removes it with \`cast ws destroy <name>\`; never a raw \`git worktree add\` at a path of your own. When a check is red with errors nobody wrote, suspect the \`.codecast/check.toml\` entry before the code. \`cast guide check\` covers that file.
${CHECK_SNIPPET_END}
`;

/** What `cast guide check` prints after the body: the detail an install leaves out of CLAUDE.md. */
export const CHECK_REFERENCE = `
\`\`\`bash
cast check --json          # { project, errors, diagnostics } for each project
cast check-status          # the watchers on this machine, their memory and learned sizes (--stop stops them all)
\`\`\`

The exit code says whether the code or the tool failed. 0 is clean and 1 is type errors. 70, 75 and 124 mean the tool failed and the code has no verdict yet: a watcher died, ran out of memory or did not start (70); the queue stayed full or the watcher's answer was stale (75); the pass outlived the wait and keeps running (124). Whenever a failure has a next action, the last stderr line is \`cast: hint: <next action>\`. Do that, rather than reading the code for errors that are not there.

A tree lists its programs in \`.codecast/check.toml\` as a \`[projects]\` table of \`name = "path/to/tsconfig.json"\`. Commit it so every worktree inherits it (if the repo ignores \`.codecast/\`, add \`!.codecast/check.toml\`). A repo with more than one program needs it; without it only the tsconfig nearest your directory is checked, which may not be the program your change reaches.

tsc runs with an 8 GB heap. A program that outgrows it gets a larger one, in gigabytes, from a \`[heap_gb]\` table below \`[projects]\` (\`web = 12\`); the memory a watcher reserves counts it. It does nothing when bun checks the tree.

A \`[bun]\` table runs one \`bun check\` per ask instead of a watcher, on the bun it pins: \`version = "1.5.0"\`, and under \`[bun.sha256]\` the sha256 of that version's npm package for each platform (\`darwin-aarch64\`, \`darwin-x64-baseline\`, \`linux-aarch64\`, \`linux-x64-baseline\`; \`https://registry.npmjs.org/@oven/bun-<platform>/-/bun-<platform>-<version>.tgz\`). cast fetches it once per machine and leaves the machine's own bun alone; one it cannot fetch is 70. A top-level \`checker = "bun"\` (above every table) takes the machine's own bun instead, 1.4.4+ (\`CAST_CHECK_BUN\` names one), else 70, and \`checker = "tsc"\` keeps the watchers. An ask shares a run in flight on an unchanged tree; \`--fresh\` never shares. From bun 1.5 a run checks only what changed since the last one, and \`--fresh\` checks every file. Runs wait for a few slots (\`CAST_CHECK_BUN_RUNS\`) and free memory, and never stop a watcher.

Point each entry at the tsconfig the package's own \`typecheck\` script runs, not necessarily the plain \`tsconfig.json\`: a build that narrows \`rootDir\` often keeps a widened \`tsconfig.typecheck.json\`, and checking the build config reports hundreds of files-outside-root errors.

Sessions in one checkout share a watcher. A worktree's first pass starts from the closest finished pass among the repository's checkouts and rechecks only what differs. Work in the shared checkout unless parallel edits would collide, and never give every agent of a fan-out a worktree by default. A new watcher starts while the memory its project has been measured to need fits in what the machine has free now, and none beyond the first while the machine is under memory pressure; first builds run a few at a time (\`cast check-status\` shows both). Past that an ask waits in a queue for up to three minutes, then exits 75: ask again, it keeps its place. A watcher asked in the last 15 minutes is stopped for another only once the ask first in line has been queued 90 seconds (counted from when it joined the queue), a pass nobody waits on gives its room up, and a watcher stops after 45 idle minutes.
`;

export const CHECK_SECTION: SectionSpec = {
  headings: ["## Typechecking"],
  endMarker: CHECK_SNIPPET_END,
};

export const PR_SNIPPET_END = "<!-- /codecast-pr -->";
export const PR_SNIPPET = `
## Pull requests (cast pr)

\`cast pr\` reads and steers a pull request from the shell: its checks, reviews, threads, and the session that owns it until it merges. Every verb takes a number, \`owner/repo#123\`, a URL, or nothing (the pull request this session is bound to, else the one for your branch).

**Review as a batch.** Hold a note on each line you have something to say about, then send them as one review with one verdict; nothing reaches GitHub or the author until you submit. A note names a file and line and says what should change or what you want to know; it never pastes the code. Use this rather than \`gh pr review\` or posting comments one at a time.

\`\`\`bash
cast pr show [ref]                                        # state, checks, reviews, open threads, owner
gh pr diff 123                                            # read the change
cast pr comment 123 --hold --file src/x.ts --line 42 "…"  # hold a note on a line
cast pr review 123 --request-changes -b "…"               # send the batch: --approve | --request-changes | --comment
cast pr threads [ref]; cast pr comment 123 --reply <thread> "…"; cast pr resolve <thread>
\`\`\`

The review goes out on GitHub as the human you run as, so the verdict is theirs. **Owning a pull request:** \`cast pr shepherd on [ref]\` binds this session to it, and you are woken when it moves: make each change, push to the same branch, reply to the notes you addressed, and resolve their threads. Do not merge unless a human asked you to. \`cast guide pr\` has the rest.
${PR_SNIPPET_END}
`;

/** What `cast guide pr` prints after the body: the detail an install leaves out of CLAUDE.md. */
export const PR_REFERENCE = `
\`\`\`bash
cast pr ls                                  # open pull requests across your teams (--repo, --mine, --shepherded, --state)
cast pr events [ref]                        # timeline: pushes, reviews, checks, merges
cast pr watch [ref]                         # one line per change; the first frame is silent
cast pr open [ref]                          # the page in codecast (--print for the URL only)
cast pr create -t "<title>" -b -            # open one with gh; the bound task's change guide becomes its walkthrough (--dry-run)
cast pr notes 123                           # what you are holding (--discard throws them away)
cast pr comment 123 "…"                     # say something on the conversation now, outside a review
cast pr resolve <thread> [ref]              # settle a thread you answered (unresolve reopens it)
\`\`\`

Every read takes \`--json\`. \`-\` reads a note's body from a heredoc. Read the change with \`gh pr diff\` or \`git diff main...<branch>\` in a checkout. GitHub refuses a verdict on the human's own pull request, and says so. If the pull request has an owning session, the whole review reaches it as one message the moment GitHub accepts it. \`cast pr shepherd on --for <session>\` binds another of your sessions; the /cast-ship skill does this when it opens one.
`;

export const PR_SECTION: SectionSpec = {
  headings: ["## Pull requests (cast pr)", "## Pull requests"],
  endMarker: PR_SNIPPET_END,
};

export const DECIDE_SNIPPET_END = "<!-- /codecast-decide -->";
export const DECIDE_SNIPPET = `
## Asking for a decision

\`cast decide\` queues a question without stopping the human mid-thought. Each costs an answer, so ask only for real human judgment: intent nothing written settles, a fact only they hold, spend past the team's significant-spend bar, an irreversible act that reaches many people with no direction on record, or wording a named person owns. Decide the rest and say what you chose.

**Never a card:** a review you disagree with, a spent cap, round limit or budget, proof that could not run, a failed tool or check, your own mechanics, what reading answers, a status update, or deleting rebuildable data. Settle disagreements and proof yourself; broken machinery goes to its owner as a task. Never re-ask what \`cast decide ls\`, a ruling or the project instructions answered; act on it. When the answer deploys, spends, changes access or messages outside the team, pass \`--category production|billing|data|access|external|product|limit\`, making the card a person's alone; any other is \`review\` outside a run, open to a granted role.

**A choice about something people see is made by looking**: which version of a screen or feature, or whether to build or ship one. The card is its designs: real screenshots or a clickable prototype on each option, a one-line question, short labels, at most two sentences of background, no report. The option that takes a note is called Revise. Versions really differ; screens show invented records, never a client's.

\`\`\`bash
cast decide "Ship the new inbox?" -o Ship -o No -o Revise --design 1=new.png --design "1=phone.png :: Phone" --design 1=try.html --design today=now.png
\`\`\`

**Every other card carries a published page** (wording, policy, data, money), built first: \`cast decide brief\` says how and \`cast decide kit\` gives its pieces.

\`\`\`bash
cast decide "Ship <what the change does for people>?" \\
  -o "Ship :: what people get, when" \\
  -o "No :: nothing changes" \\
  -o "Revise :: tell the builder what to change" \\
  --impact "<1-5> :: what waits on it" \\
  --report page.html --context -  <<'EOF'
**What happened:** who found it, when, why it matters. **Before/after:** quoted.
**How many:** of how many. **Downside:** … **Recommended:** …
EOF
\`\`\`

A page on behaviour or wording shows before and after (the after from running the change) and every conversation it turns on in full. A batch is one card whose page shows every item whole, answerable all, none or some by name. Independent readers check each card with a page before anyone sees it: fix what they find with \`cast decide edit\`, and when they find no person is needed, cancel it and decide yourself. A \`presenter\` subagent can do all of this.

**The card is written for someone who was not here.** They know the product, not this session, and read it once on a phone. Ids, scores, coined and flow names mean nothing to them. The question is one short sentence: a built change asks "Ship" and what it does for people, answered Ship, No or Revise, each with a clause; any other decision asks its real choice as plainly, each option saying what happens to people, \`::\` and what sizes it. The context is labelled parts as above, each sentence a fact; detail goes on the page. Claim only what the session established; mark estimates.

**What you need from a person reaches them as a card they answer here, never a command to run or type.** A value only they hold (an email, a date): \`cast decide "<question>" --line "<label>"\`. A credential or account login: \`cast vault request\`. A sign-in: \`cast browser handoff\`. These three need no page. A step only they may take (a grant, a spend, a pairing, an approval): \`cast decide "<what Yes does, in plain words>?" --run "cast …" --report page.html\` runs it as theirs on Yes, its page saying what Yes does and if it can be undone. A refusal that posted an approval card has asked already: end your turn.

**Blocking is the default**: post, then end your turn; the answer arrives as a user message. \`--advisory --default <n>\` keeps you working on option n, only when that default is cheap to undo. When facts change, \`cast decide edit\` rewrites your open decision: start from it as it stands (\`cast decide show\`) and write each field whole for someone meeting it now. \`cast decide cancel\` withdraws one the work has moved past. \`cast guide decide\` has the rest.
${DECIDE_SNIPPET_END}
`;

/** What `cast guide decide` prints after the body: the detail an install leaves out of CLAUDE.md. */
export const DECIDE_REFERENCE = `
\`\`\`bash
cast decide "<q>" -o … -o … --option-page 2=alt.html   # an option with its own page (a file, a slug, or a url)
cast decide ls                                          # this session's decisions: id, answer, age, messages since (--mine: every pending one you hold)
cast stack remove ds-N sd-N | reorder ds-N sd-a,sd-b | policy ds-N --due tomorrow   # tend a stack; overdue sorts first
\`\`\`

A withdraw arrives after the human has read the ask, so get it right before posting. To see how a card renders, mount the component on a fixture row or open an answered one. The context renders as markdown, \`cast-canvas\` blocks included, and most decisions read faster as a picture; keep prose for the reasoning a picture cannot carry. A card that points back to a picture in the session leaves them choosing blind: an option chosen by looking carries it with \`--design\`. A bare question is useless: the queue shows nothing else unless they open the session.

\`--design n=<picture or page>\` puts a design on option n and repeats, so a choice of versions is \`-o "Photo first" -o "Form first" --design 1=photo.png --design 2=form.png\`: a picture is a file or an address, a prototype an html file or a published page, and \`:: a few words\` after it names one screen of several (Phone, Empty). The card draws them large with each answer under its design; a tap opens one full size, where the versions flip in the same spot and a prototype runs. An option with only a prototype shows the page itself. The card asks what should change: the option that takes that note is called Revise, and words typed there go with whichever option is pressed ("Ship: bigger map"). \`today=<picture>\` flips the screen as it is now against the new one. Pictures open signed in, for the people who may read the card, never for whoever holds a link; a page already published keeps the access it has. In an edit, an option given pictures loses its old ones, and \`today=none\` takes that one off. \`--spec\` takes the same as \`shots\` on an option and \`today_shots\`.

\`cast decide edit\` and \`cast decide cancel\` act on this session's open decision and keep its spot in the queue. An answered decision cannot be edited; act on the answer. Before ending a long turn and whenever you post, cancel open asks the work has moved past: an answer to a question that stopped mattering costs attention and earns nothing. Answers often land an hour later and disagree, and everything built on an advisory default is then work to unwind; if reversing would cost more than waiting, block. A card another session of your person asked that the work has outgrown (what it asks about already happened, or its session is gone) is withdrawn with \`cast decide cancel sd-N --note "<why>"\`, and that session is told; only its own session edits it.

\`--run\` takes one cast command, exactly as you would have pasted it, for an act its help calls a person's (\`--on laptop\` from a cloud host), and its \`--report\` page says who gets what, how much, and whether it can be undone. The card shows your question inline in the conversation with Yes and Not now, and the command only as a small terminal line at its foot, so the question says what Yes will do in their terms (who gets what, how much). Yes runs the command on this machine outside your session, and the answer arrives with its exit and output. Never run it yourself after posting; end your turn.

A decision is your human's to answer. When they tell you in this conversation to answer one ("approve sd-494", "go with option 2 on both"), \`cast decide answer sd-N <n> --for-human\` records it as their answer, carried by this session. Do it only on their explicit word or their explicit agreement to a choice you named, never on your own reading of what they would want, and never for a question you asked yourself. Some landings count only a Ship the person presses themselves; codecast refuses yours there and leaves the card open, so point them to it.
`;

export const DECIDE_SECTION: SectionSpec = {
  headings: ["## Asking for a decision"],
  endMarker: DECIDE_SNIPPET_END,
};

/** What `cast guide publish` prints after the body: the detail an install leaves out of CLAUDE.md. */
export const PUBLISH_REFERENCE = `
\`\`\`bash
cast publish report.html          # → https://codecast.sh/a/<slug>, stable per file
cast publish notes.md             # markdown renders as a clean reading page
cast publish dist/                # bundle: needs index.html; assets keep relative paths
cast publish app.html --watch     # republish on every save; viewers on <url>?live=1 auto-reload
cast publish report.html --task ct-N   # attach to the task as evidence at its current station
cast publish ls | rm <target> | open <target>
\`\`\`

\`[caption](url)\` adds your own caption to an embedded page. An embed opens 420px tall, or shorter when the page is, and the reader can expand or drag it; when the page needs a set height to read (a dashboard that should show whole), declare it in the page's head: \`<meta name="codecast:height" content="640">\`. Video and audio in a bundle upload to media hosting and keep their relative paths; \`<video controls>\` plays in the styled cast player (\`cast publish video\` covers chapters and skinning).

Versions are viewable (\`?v=N\`), diffable (\`?diff=A..B\`), restorable. \`--new\` mints a separate URL, \`--title\` overrides the title, \`--url\` prints only the page URL, and every command takes \`--json\`. The manage URL prints on the first publish only; \`cast publish links\` reprints it. Everything the page's owner panel does is also a command, so you need neither the file nor a browser (\`<target>\` is a slug or a path):

\`\`\`bash
cast publish versions <target>              # history + rollback/diff hints
cast publish rollback <target> <n>          # restore version n as a new version
cast publish comments <target>              # viewer comments (--resolve <id> | --resolve-all)
cast publish viewers <target>               # view count + who opened it (email gate)
cast publish links <target>                 # share / manage / edit / source / live URLs
cast publish set <target> --password p      # change gates or --title without republishing
\`\`\`

Gates, on publish or \`set\`: \`--password <p>\` (\`--password-stdin\` keeps it out of the process list, \`--no-password\` clears), \`--email-gate\` / \`--no-email-gate\`, \`--expires 7d|24h|30m|never\`, \`--edit-mode owner|link|team\`, \`--no-session\` / \`--session\` (the link back to this session), \`--no-comments\`.

In link edit mode the output also carries an edit URL that grants editing to whoever holds it; \`cast publish links\` reprints both. A comment reaches your session only when its author turns on "Send to agent": you (the owner link or your account) or a signed-in teammate who can see the page, whose words arrive marked as theirs; anonymous comments stay in the discussion. Each comment can name an element, a moment of the page's timeline and the page's view, and \`cast publish comments\` prints them. A page with several views (steps, tabs, screens of a flow) keeps the one showing in \`?view=<name>\`, set on the current query string (codecast's own params stay) with \`history.replaceState\` whenever it changes, and read at load: each comment attaches to the view it was made on and shows only there. The page shows viewers that you are working and reloads when you publish again, so answer a comment by republishing, then resolve it.

### Dashboards

A directory page can show live data. \`cast-data.json\` at its root names the queries; each runs as you, inside one workspace, and refreshes when someone views the page after its interval (at least 1m, default 15m). Publishing checks every query against the readers and your access and refuses with the reason.

\`\`\`json
{ "workspace": "team:<id>",
  "queries": {
    "spend": { "reader": "usage", "args": { "days": 30 }, "refresh": "1h", "title": "Spend" },
    "done":  { "reader": "tasks", "args": { "view": "done_per_day", "days": 30 } } } }
\`\`\`

Without \`workspace\`, the publishing session's workspace is used; the publish output names it. Readers and their args:

- \`tasks\` view status | project | assignee | done_per_day | created_per_day, days, project, board human | all
- \`sessions\` days, group_by none | person | agent, subagents (team pages count only sessions the team can see)
- \`usage\` tokens and USD spend per day: days, group_by none | person
- \`prs\` opened and merged per day (team workspace): days, repository
- \`signals\` days, group_by kind | source | none, source
- \`events\` external events per day: days, group_by, kind, source
- \`event_groups\` view series | top, bucket day | hour, days (up to 30), source, kind, status
- \`metric\` watch mw-N: its recorded points
- \`hogql\` source (a PostHog source), query: any HogQL, rows as PostHog returns them
- \`connector\` source, reader, args: an app connector reader, called as you and audited
- \`waiting\` what waits on you: your sessions the inbox files under Needs input (active in the last days, default 7, up to 30), open decisions asked of you, and tasks assigned to you in review or blocked; columns kind, ref, title, detail, since, url (a team page leaves out private sessions)

In the page, \`<cast-stat query="spend" field="spend" agg="sum" format="usd" label="Spend, 30 days">\` shows one number (agg last | sum | avg | min | max | count; format number | usd | percent), and \`<cast-chart query="done" type="line" x="day" y="done" title="Done per day">\` draws a chart (type line | area | bar | table; series="<col>" splits it; height in px). Both carry an "Updated" time and a Query toggle showing what ran (the reader, its args and the workspace, re-runnable with \`cast publish data\`), follow the page theme, and update themselves. A rollback brings back the queries that version declared. Scripts read the same results with \`cast.data(id)\` and \`cast.subscribe(id, cb)\`.

\`\`\`bash
cast publish data <target> [id]             # each query's text, workspace, refresh time and rows
cast publish data <target> --refresh        # run them now and wait: verify before sharing the link
\`\`\`

Team data on a page is readable by anyone with the link: say so when you share it, and gate it only when the human asks.

### Pages as apps

A page can be a working app with its own data, shared by everyone who opens it: a team tracker, an intake form, a poll, a planning board, a tool the human keeps using after you are gone. Every write reaches every open copy live. Declare its collections under \`"state"\` in \`cast-data.json\`; a single HTML file carries the same JSON in \`<script type="application/cast-data+json">\`.

\`\`\`json
{ "state": {
    "items":   { "write": "editors" },
    "votes":   { "write": "anyone" },
    "answers": { "write": "anyone", "read": "owner" },
    "notes":   { "write": "signed-in", "own": true } } }
\`\`\`

\`read\` is viewers (default) | editors | owner; \`write\` is anyone | signed-in | editors (default) | owner. Editors are you (the manage link or your account), edit-link holders in link mode, and teammates in team mode. With \`own\`, writers below editor change only rows they wrote. The page's gates stand in front of every read and write. Rows outlive republish and rollback, so you can keep improving the app while its data stays. Caps: 4 KB a row, 2000 rows and 1 MB a collection, 120 writes a minute per page from non-editors.

In the page, \`cast.state("items")\` gives \`.subscribe(rows => …)\` (live), \`.list()\`, \`.get(key)\`, \`.watch(key, value => …)\`, \`.set(key, value)\`, \`.insert(value)\` (returns a key that sorts by time), \`.patch(key, partial)\`, \`.remove(key)\` and \`.clear()\` (editors). A row is \`{key, value, by, agent, mine, created_at, updated_at}\`; \`by\` is the signed-in author or null, \`agent\` the session that wrote it (\`{session, title}\`) or null. \`cast.me()\` says who the viewer is and what each collection lets them do. Refused calls reject with the reason, so show it.

\`\`\`bash
cast publish state <target> [collection]                 # rows, newest last, and who watches the page
cast publish state <target> items --set seed='{"n":1}'   # write as your account: --insert <json> | --patch k=<json> | --delete k | --clear
\`\`\`

#### Sessions on a page

A session can take part in a page: it wakes when people change the data and answers on the page itself. That makes a page the place a person hands work to an agent and sees the result: a request desk, a review queue, an approval board, a form whose answers an agent processes.

\`\`\`bash
cast publish watch <target> [collection...]   # wake this session on each change (--spawn: a fresh session per wake)
cast publish unwatch <target>                 # stop
\`\`\`

Each burst of writes is one turn listing what changed (who, which row, the value), so a small row needs no read. Answer with \`cast publish state\`: the row shows in every open copy at once, marked as the session's, and a session's own writes never wake it. A watch is an event trigger (\`--on page_state --page <target>\` on \`cast trigger add\`), listed in \`cast trigger ls\`. Any session whose person can read the page may watch it, and writes what that person could write there. Give a page \`<cast-agent></cast-agent>\` to show viewers that an agent is watching and when it is working on their change; \`cast.agents(({watching, working}) => …)\` is the same signal for a page's own UI.

### Pages as desktop apps

Any page installs as an app on the person's Mac or Windows PC, from its Share menu (Install as app): its own name and icon in the Dock or taskbar, Launchpad and Spotlight or the Start menu, its own window, and live updates on every republish. Declare how it installs with an \`"app"\` block beside \`queries\` and \`state\` (a declaration may hold only \`app\`). Every field is optional:

\`\`\`json
{ "app": { "name": "Vitals", "icon": "icon.png",
    "window": { "width": 420, "height": 640, "minWidth": 320, "minHeight": 400, "resizable": true, "titleBar": "default" },
    "tray": { "icon": "tray.png", "width": 360, "height": 480, "tooltip": "Vitals" },
    "permissions": ["notifications", "menu-bar"] } }
\`\`\`

\`icon\` is a square PNG of at least 512 px in the bundle (without one, a monogram tile is drawn); \`tray.icon\` a monochrome PNG; \`titleBar: "hidden"\` lets the page draw its own, with drag regions marked \`-webkit-app-region: drag\`. Publishing refuses an unknown field or permission with the reason. A page with an app block gets an \`app:\` line in the publish output naming the install command and what it asks for.

What an app may do comes in three tiers. Every app gets what a browser tab gets plus \`cast.app.window.*\`, \`badge\`, \`info\`, \`permissions.*\` and \`on\`. App permissions are granted one at a time: \`notifications\`, \`menu-bar\` (a menu bar or tray item with a popover), \`shortcuts\` (global, two modifiers or more), \`overlay\` (always on top, every workspace, click-through), \`agent\` (ask the person's agent; runs as them and counts toward their usage), \`login\` (open at login). \`full-access\` adds files, programs and \`shell.open\`, and is offered only for the person's own pages or their team's, when the team allows it. Consent belongs to a version: after a republish, every non-default call answers \`needs-consent\` until the person approves again, in one tap when nothing new is asked.

\`window.cast.app\` exists only inside an installed app; check for it, so the page still works in a tab or on the phone:

\`\`\`js
cast.app.info()                                   // {slug, name, version, surface: "window"|"tray", platform, grants, requested}
cast.app.permissions.request(["notifications"])   // the person's consent sheet; resolves to the new grants
cast.app.notify({title, body, tag})               // click fires on("notification-click", {tag})
cast.app.tray.set({title, tooltip, badge})        // the popover shows this page at surface "tray"; tray.remove()
cast.app.shortcuts.register("CmdOrCtrl+Shift+K")  // fires on("shortcut", {accelerator})
cast.app.window.setAlwaysOnTop(true)              // overlay; setSize, setTitle, focus, minimize, close need no grant
cast.app.badge(3)                                 // 0 clears it
cast.app.agent.ask(prompt)                        // {answer}
cast.app.login.set(true)
cast.app.fs.readText(path) / writeText / list / stat / remove / watch(path, cb)   // full access; absolute or ~/ paths
cast.app.process.run(cmd, args, {cwd, env, timeoutMs})  // full access; no shell; {code, stdout, stderr, timedOut}
cast.app.shell.open(pathOrUrl)                    // full access
cast.app.on(event, cb)                            // notification-click, shortcut, tray-click, surface, version, grants, fs-change
\`\`\`

A refused call rejects with an Error whose \`.code\` says why (\`needs-consent\`, \`denied\`, \`not-allowed-by-team\`, \`not-your-page\`, \`mixed-version\`, \`bad-args\`, \`failed\`): show it. Inside an app the page carries no publish bar, its user agent ends in \` CodecastApp/<version> (<slug>)\`, and \`localStorage\`, IndexedDB and cookies work and persist, kept apart for each install.

Installing is the person's act. \`cast publish install\` opens Codecast's install sheet on this computer, where they choose the permissions and confirm; nothing is installed or granted until they do.

\`\`\`bash
cast publish install <target>     # open the install sheet in the desktop app (a URL's ?k= / ?m= keys go along)
cast publish uninstall <target>   # ask Codecast to remove it; the person confirms
cast publish apps                 # what is installed here, each with its granted version and permissions
\`\`\`

A menu bar app, as one file:

\`\`\`html
<title>Builds</title>
<script type="application/cast-data+json">
{ "app": { "name": "Builds", "tray": { "width": 320, "height": 400 }, "permissions": ["menu-bar"] } }
</script>
<main id="list">Open builds…</main>
<script type="module">
const app = window.cast?.app;
const info = app && (await app.info());
if (info?.surface === "window") {
  try {
    if (!info.grants.includes("menu-bar")) await app.permissions.request(["menu-bar"]);
    await app.tray.set({ title: "3 ✓", tooltip: "Builds" });
  } catch (e) { list.textContent = \`Menu bar off: \${e.code}\`; }
}
</script>
\`\`\`
`;
