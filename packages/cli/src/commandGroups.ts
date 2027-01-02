/**
 * The command groups that load only when you name them.
 *
 * ES imports are hoisted (fastPath.ts), so a static `import` in index.ts is
 * paid by every invocation: `cast --help`, `cast state` and a mistyped verb once
 * each loaded the browser engine, worktree backends, ssh plumbing and
 * capability walkers before printing anything.
 *
 * So a group is split in two. Here: the token, its aliases, the positional
 * terms the root help prints, and the description — enough to render
 * `cast --help` and to answer a typo, and nothing that imports anything. In the
 * group's own module: the real command with its options, its subcommands and
 * its actions, reached through `load()` at the moment argv names the group.
 *
 * The description lives HERE and the group module reads it back
 * (`commandGroup("state").description`), so the line a placeholder renders in
 * the root help and the line the real command renders are the same string
 * rather than two copies that drift. The rest of the help term — the arguments
 * and whether the command takes options — is held to the real registration by
 * commandGroups.test.ts.
 *
 * Two rules keep it lazy, both enforced by bench/bootGraph.guard.test.ts:
 *   - `load()` is a dynamic `import()`, never a static one. That is what keeps
 *     the group off the graph from source and in the compiled binary alike.
 *   - no module on index.ts's own graph may static-import a listed group
 *     either, or the group is back on every invocation's bill sideways.
 *
 * Adding a group is one entry: its token, its description moved here out of the
 * module, and a `load()` that imports the register function, in place of the
 * `registerXCommand(program)` line index.ts had (ct-49521, ct-49544). A register
 * function under `computer/` or in `guide.ts` that index.ts also calls directly
 * fails commandGroups.guard.test.ts. ct-49546, ct-49848, ct-49849.
 */

import type { Command } from "commander";
import type { CommandGroup, GroupDeps } from "./commandGroupTypes.js";
import { DATA_COMMAND_GROUPS } from "./commandGroupsData.js";
export type { CommandGroup, GroupDeps } from "./commandGroupTypes.js";

export const COMMAND_GROUPS: readonly CommandGroup[] = [
  // Live artifacts (liveArtifactCommand.ts): one module, three groups, verbs from the shared specs.
  {
    token: "board",
    description: "Read and edit boards: canvases people and agent sessions work on together",
    load: () => import("./liveArtifactCommand.js").then((m) => m.registerBoardCommand),
  },
  {
    token: "sheet",
    description: "Read and edit sheets: spreadsheets people and agent sessions work on together",
    load: () => import("./liveArtifactCommand.js").then((m) => m.registerSheetCommand),
  },
  {
    token: "data",
    description: "Read and edit dashboards: data views people and agent sessions build together",
    load: () => import("./liveArtifactCommand.js").then((m) => m.registerDataCommand),
  },
  {
    token: "datasync",
    description: `Folders outside your repos that every machine of yours shares, such as a tool's local data

  cast datasync        the shared folders: where, declared by which repo, how much
  cast datasync now    sync them now (the daemon does within seconds of a change)
  cast datasync add <dir>   share a folder under $HOME without a repo declaring it
  cast datasync held        deletions and changes kept back while only new files are passed on (cast datasync hold)
  cast datasync get <id>    download the file one of those entries names; apply <id> makes it the shared one, keep <id> does not

A repo declares one in .codecast/workspace.toml: [host] data = ["~/.local/share/<tool>/<dir>"].`,
    load: () => import("./dataSync/command.js").then((m) => m.registerDataSyncCommand),
  },
  {
    token: "sharing",
    hasOptions: true,
    description: "See and change what syncs to codecast and what each team sees of it",
    load: () => import("./sharing/command.js").then((m) => m.registerSharingCommand),
  },
  {
    token: "review",
    description: "Collect review notes on files and lines, then hand the batch to a session",
    load: () => import("./reviewCommand.js").then((m) => m.registerReviewCommand),
  },
  {
    token: "workspace",
    aliases: ["ws", "worktree"],
    description: `Manage isolated git worktrees for parallel agent work

  cast ws acquire fix-auth        create it, or attach to it: prints its path, branch and ports
  cd "$(cast ws path fix-auth)"   its absolute path
  cast ws ls                      every tracked workspace
  cast ws destroy fix-auth        run its teardown and remove the worktree
  cast ws archive                 old worktrees this host would record and remove (a dry run)
  cast ws unarchive fix-auth      bring an archived one back
  cast ws hold <path>             never let codecast remove it`,
    load: () => import("./workspace/cli.js").then((m) => m.registerWorkspaceCommand),
  },
  {
    token: "land",
    description: `Find the work every worktree and cloud host holds that main does not, release finished trees, and level a checkout onto its upstream`,
    load: () => import("./land/cli.js").then((m) => m.registerLandCommand),
  },
  {
    token: "dev",
    args: ["[service...]"],
    hasOptions: true,
    description: `Start (or reuse) this checkout's dev server on its own port and print the URL`,
    load: () => import("./workspace/devCli.js").then((m) => m.registerDevCommand),
  },
  {
    token: "remote",
    description: `Move sessions to and from cloud hosts, and mirror a cloud session's edits here`,
    load: () => import("./remote/cli.js").then((m) => m.registerRemoteCommand),
    policy: { key: "cloud_hosts_disabled" },
  },
  {
    token: "run",
    args: ["[args...]"],
    description: `Run one command on a cloud host against this checkout and get its output and exit code back, without moving the session

  cast run -- bun test src/foo.test.ts     snapshot, send, run, stream, copy back outputs
  cast run --host i-0abc -- cast check cli
  cast run wait <id>                       follow a run again after this process died`,
    load: () => import("./run/cli.js").then((m) => m.registerRunCommand),
    policy: { key: "cloud_hosts_disabled" },
  },
  {
    token: "cloud",
    description: `Move this laptop's environment to a cloud machine and report what made it

  cast cloud                    carry repos, uncommitted work, tools, agent config and logins to
                                your machine on codecast's account, then list what did not make it and why
  cast cloud --dry-run          what would carry and what would stay, changing nothing
  cast cloud --host <id>        the same, to a host of your own`,
    load: () => import("./cloud/cli.js").then((m) => m.registerCloudCommand),
  },
  {
    token: "git-credential",
    hidden: true,
    args: ["[operation]"],
    hasOptions: true,
    description: `Git credential helper: a GitHub App installation token for this cloud host`,
    load: () => import("./cloud/gitCredential.js").then((m) => m.registerGitCredentialCommand),
  },
  {
    token: "flow",
    description: "Flows: the team's library (ls, show, run, import, publish, validate), this repository's pipeline, its live flows (show, on, off), and a flow's profile, finders, steps, trials, deploys, judges and moments",
    load: () => Promise.all([import("./flowCommand.js"), import("./lineCommand.js"), import("./flowVersionsCommand.js"), import("./flowRetire.js")]).then(([f, l, fv, fr]) => (program: Command, deps: GroupDeps) => {
      const flow = f.registerFlowCommands(program, deps.flow);
      l.registerLineSubcommands(flow, deps);
      fv.registerFlowVersionCommands(flow, deps.flow);
      fr.registerFlowRetireCommand(flow, deps.flow);
    }),
  },
  {
    token: "change",
    description: `Code changes (chg-N): what ships, from edit to live, with a task or without one

  cast change ls [--task ct-N] [--mine] [--all]
  cast change show chg-N
  cast change create "<title>" [--summary "..."] [--task ct-N] [--branch b]
  cast change link chg-N --task ct-N | --no-task
  cast change edit chg-N --title "..." --summary "..."
  cast change note chg-N "<text>" [-t blocker]
  cast change drop chg-N [--note "why"]      Stops its run and closes its pull request

cast flow run makes a change for the work it ships, so create is only for one named ahead of its code.`,
    load: () => import("./changeCommand.js").then((m) => m.registerChangeCommand),
  },
  {
    token: "migrate",
    description: `Move many sessions between this machine and a cloud host at once`,
    load: () => import("./migrate/cli.js").then((m) => m.registerMigrateCommand),
  },
  {
    token: "hosts",
    description: `Remote machines: what runs on them, and what they cost`,
    load: () => import("./hosts/cli.js").then((m) => m.registerHostsCommand),
    policy: { key: "cloud_hosts_disabled", allow: ["ls", "sleep", "rm"] },
  },
  {
    token: "devices",
    aliases: ["machines"],
    description: `Your machines and your team's: who can use them, their versions, settings and keys

  cast devices                          every machine of yours and every team machine opened to you
  cast devices show <device>            one machine: version, sharing, settings, keys, repos
  cast devices share <device> [team]    let a team start sessions on it (they run as you); unshare closes it
  cast devices rename <device> [name]   what every screen calls it; no name goes back to the automatic one
  cast devices reserve <device> <job>   keep it for one job: only work sent by name lands there; unreserve opens it
  cast devices allow <device> [session] on one kept for its records: who may still go on over a usage limit
  cast devices update <device>|--all    update codecast there now
  cast devices rm <device>|--stale      clear offline machines from the list
  cast devices set <device> hooks off   a snippet or machine setting; stable solo|team|off
  cast devices set <device> app_push on|off       a listed machine pushes through the codecast GitHub App; for its person to decide
  cast devices key <device> set <provider>        a provider key, sealed to that machine
  cast devices login <device> <provider> [--start] a cloud agent sign-in there
  cast devices setup <device> browser|computer    agent tool setup there
  cast devices ssh-host <device> [host] print or set how attach commands reach it

A device is an id prefix or part of its name. Cloud instances themselves: cast hosts.`,
    load: () => import("./devices/command.js").then((m) => m.registerDevicesCommand),
  },
  {
    token: "publish",
    args: ["[target]","[args...]"],
    hasOptions: true,
    description: `Publish an HTML/markdown file or a directory bundle to a shareable codecast.sh/a/<slug> URL

Re-publishing the same path updates the same URL (version history kept).

Subcommands:
  cast publish ls [--all]                  List your newest 200 published pages, or every one
  cast publish rm <slug|path>              Unpublish
  cast publish rollback <slug|path> <n>    Restore version n as a new version
  cast publish open <slug|path>            Print + open the share URL
  cast publish versions <slug|path>        Version history (+ rollback/diff hints)
  cast publish comments <slug|path>        Read viewer comments; --resolve <id> | --resolve-all
  cast publish viewers <slug|path>         View count + who opened it (email gate)
  cast publish links <slug|path>           share / manage / edit / source / live URLs
  cast publish set <slug|path> [flags]     Change gates or title WITHOUT republishing
  cast publish install <slug|url|path>     Open Codecast's install sheet for a page on this computer
  cast publish uninstall <slug|url|path>   Open Codecast's confirm to uninstall an installed page
  cast publish apps                        Pages installed as apps on this computer`,
    load: () => import("./publish.js").then((m) => m.registerPublishCommand),
    policy: { key: "public_sharing_disabled", allow: ["ls", "rm", "comments", "viewers", "install", "uninstall", "apps"] },
  },
  {
    token: "cap",
    description: `Capabilities across your machines: skills, plugins, MCP servers, hooks`,
    load: () => import("./capabilities/cli.js").then((m) => m.registerCapabilityCommand),
  },
  {
    token: "decide",
    args: ["[question]","[args...]"],
    hasOptions: true,
    description: `Hand your human one decision: question, options, and the context to choose

The decision appears in their queue and renders as a card in the conversation;
the answer arrives back in this session as a message. Default is blocking:
post it, then end your turn.

Subcommands:
  cast decide ls [--mine]             This session's decisions, with ids and answers; --mine: every pending decision you hold
  cast decide ls --answered-since <t> Cards answered on a team's tasks since t, oldest first, with a cursor (--team, -n; no session)
  cast decide ls --answered-since <t> --calibration   Those cards grouped by their confidence, each band with how often people answered as recommended
  cast decide edit [id] [flags]       Change the open decision in place; every ask flag applies (question, -o, --context, --report, --doc, --kind, --task, --station, --stack, --category, --option-page, --advisory/--blocking)
  cast decide cancel [id]             Withdraw the open decision
  cast decide show <sd>               One decision with its document, ladder and holder
  cast decide recommend <sd> <n>      A role on the ladder recommends option n and hands the card to its people (--note -)
  cast decide pass <sd>               A role on the ladder hands the card to its people with no recommendation (--note -)
  cast decide answer <sd> <n>         Answer: n | "1,3" (multi) | "2>1>3" (rank) | --form k=v (form)
                                      --for-human: from a session, as your human, only at their explicit word
  cast decide brief                   How a decision is put to a person: the brief every line's decision follows
  cast decide kit [page.html]         The decision page kit for a --report page: its guide, or that page written as it will be served
  cast decide kit page.html --serve   That page served over local http for the cast browser, rebuilt on each load

Ask flags: --task ct-N (default: the bound task) --station s --stack ds-N --category c
  --proposal xp-N   the expectations proposal it settles (an answer opening Apply lands it, Keep closes it)
  --kind single|multi|rank|form --doc file.md|- --spec spec.json --option-body n=file.md
  --option-page n=file.html|slug|url   a page per option (a file publishes like --report); spec: "page" per option
  --public         open the card's pages to anyone with the link; without it a new page opens only for
                   its owner, the card's team and anyone it asks, signed in

Examples:
  cast decide "Which schema wins?" -o "Frontmatter wins" -o "Path wins" --context -  <<'EOF'
  The daemon writes note ids from the file path; the web index derives
  them from frontmatter. Renames keep one id and change the other, so
  the same note indexes twice. Either side can be authoritative.
  EOF
  cast decide "Approve dropping agent_runs_v1?" -o "Approve :: frees the last migration" -o "Hold" \\
    --context "Nothing wrote to it in 40 days. Not recoverable without a backup restore." \\
    --report drop-analysis.html
  cast decide "Back off or switch keys?" -o "Back off" -o "Switch keys" --advisory --default 1 \\
    --context "429s for 4m. Backing off costs ~20m of throughput."
  cast decide "Let this cloud host use your Chrome?" \\
    --run "cast browser extension link --host i-0b91" --on laptop   # a step only they may take: Yes runs it on their laptop
  cast decide edit --context - <<'EOF'          # new facts: rewrite the open decision's context
  …
  EOF
  cast decide cancel                           # the question no longer applies`,
    load: () => import("./decideCommand.js").then((m) => m.registerDecideCommand),
  },
  {
    token: "stack",
    args: ["[sub]", "[args...]"],
    hasOptions: true,
    description: `Decision stacks: an ordered set of decisions your human clears in one sitting

  cast stack create "<title>" [--policy auto-default:24h]
  cast stack ls [--all]
  cast stack show ds-N
  cast stack add ds-N sd-N
  cast stack remove ds-N sd-N
  cast stack reorder ds-N sd-a,sd-b      # every member, in the new order
  cast stack policy ds-N [--auto-default 24h | --no-auto-default] [--due 3h|tomorrow|2026-09-20 | --no-due]

A person gives a stack to a role on the stack's page, signed in; the role then answers every open category for its members.`,
    load: () => import("./stackCommand.js").then((m) => m.registerStackCommand),
  },
  {
    token: "signal",
    description: `Findings: file what a finder saw; each joins one problem

  cast signal add --source <finder> --kind <kind> --title "<one line>" [--fingerprint <key>] [--detail -] [--url <url>] [--subject <ref>] [--goal-hint <metric>]
  cast signal ls [--task ct-N] [--source <finder>]
  cast signal show sg-N`,
    load: () => import("./signalCommand.js").then((m) => m.registerSignalCommand),
  },
  {
    token: "deploy",
    args: ["[targets...]"],
    hasOptions: true,
    description: `Release: send every deploy target main has moved past, in the order .codecast/deploy.toml declares, and wait until each is live

  cast deploy                   every release target main moved past, and the push targets it waits on
  cast deploy cli mobile        just those targets, whatever their policy
  cast deploy --dry-run         what it would send, wait for and leave alone, and why
  cast deploy --files "<paths>" only the targets these files touch`,
    load: () => import("./deployCommand.js").then((m) => m.registerDeployCommand),
  },
  {
    token: "line",
    hidden: true,
    description: "The older name for cast flow's working commands: the same subcommands, the same output",
    load: () => import("./lineCommand.js").then((m) => m.registerLineCommand),
  },
  { token: "private", args: ["[session-id]"], hasOptions: true, description: "Manage private conversations (hidden from team view)\n\nExamples:\n  cast private --check [session-id]    # Is this session (default: the current one) private? Exits 1 when it is not\n  cast private --list                  # List every private conversation\n  cast private <session-id>            # Mark as private\n  cast private <session-id> --remove   # Make visible to team", load: () => import("./privateCommand.js").then((m) => m.registerPrivateCommand) },
  { token: "advise-close", hidden: true, args: ["<session>"], hasOptions: true, description: "Whether closing a session from the inbox loses anything (Close advice teams)", load: () => import("./closeAdviceCommand.js").then((m) => m.registerAdviseCloseCommand) },
  {
    token: "mod",
    aliases: ["mods"],
    description: `Mods: extend codecast with panes, commands and blocks agents can draw, written as one hooks module

  cast mod new <name>          scaffold one that already works
  cast mod dev                 push on every save, print its logs
  cast mod push | publish      one dev push | a numbered version with source
  cast mod inspect             what it hooks, calls and reads vs what it is granted
  cast mod ls | logs <name> | versions <name> | pull <name> | rollback <name> <v>
  cast mod enable | disable | rm <name>

codecast-mod.json declares what a mod adds and touches: permissions, panes,
commands, fences, sidebar, objects (new kinds like bug-14), local (a half the
daemon runs where you approve it) and agents (guidance cast mod guide prints).
The API, every element and every event are typed in codecast-mod.d.ts in the
mod's folder (cast mod types rewrites it).`,
    load: () => import("./modCommand.js").then((m) => m.registerModCommand),
  },
  {
    token: "obj",
    aliases: ["objects"],
    description: `Bugs, incidents and the other objects your mods declare (bug-14, inc-3): file them, list them, move them along

  cast obj kinds                         every kind, its statuses and fields
  cast obj ls <prefix> [--status s] [--all]
  cast obj create <prefix> "<title>" [--set field=value]... [--body -]
  cast obj show <id> | set <id> [--status s] [--set field=value] | done <id> | archive <id>

Short ids render as live pills wherever codecast shows prose.`,
    load: () => import("./objCommand.js").then((m) => m.registerObjCommand),
  },
  {
    token: "notify",
    args: ["[session]", "[level]"],
    hasOptions: true,
    description:
      "How loudly a session reaches you: every message, needs input, muted\n\n" +
      "Sets this session's own notification level, the same choice as the\n" +
      "Notifications item in the session menu on the web and the phone. all pings\n" +
      "on every reply (bursts folded to one push), needs-input pings every time it\n" +
      "waits on a person, mute silences it, default goes back to the usual rules.\n" +
      "Project, folder and teammate mutes are set in the app. cast notify focus\n" +
      "lets only sessions serving your top priorities buzz you.\n\n" +
      "Examples:\n" +
      "  cast notify jx7c6zk all\n" +
      "  cast notify jx7c6zk needs-input\n" +
      "  cast notify jx7c6zk mute\n" +
      "  cast notify jx7c6zk default\n" +
      "  cast notify --list        # every session with its own setting\n" +
      "  cast notify focus 10 --workspace Codecast",
    load: () => import("./notifyCommand.js").then((m) => m.registerNotifyCommand),
  },
  { token: "priorities", description: "What you are driving at, inferred from your own sessions, and how far along each is", load: () => import("./prioritiesCommand.js").then((m) => m.registerPrioritiesCommand) },
  {
    token: "shortcuts",
    aliases: ["hotkeys"],
    args: ["[query]"],
    hasOptions: true,
    description: `Keyboard shortcuts: see and rebind the person's codecast shortcuts; every open window follows at once

  cast shortcuts [query] [--changed] [--json]     every action, its chords, * where rebound
  cast shortcuts find <chord>                     which actions a chord fires
  cast shortcuts set <action> <chord...>          replace an action's chords
  cast shortcuts add <action> <chord>             add one, keeping the others
  cast shortcuts unbind <action> | reset <action> | reset --all

An action is its id (session.next) or words from its name ("next session").
Chords read the way people write them: ctrl+j, cmd+shift+k, alt+enter, ?.
cmd means ⌘ on a Mac and Ctrl elsewhere. A chord another action holds is
refused unless --steal (take it) or --keep-both (yours fires first).`,
    load: () => import("./shortcutsCommand.js").then((m) => m.registerShortcutsCommand),
  },
  {
    token: "goals",
    hasOptions: true,
    description: `Goals: the workspace's active initiatives with their metrics, project charters and principles, as one document

  cast goals [--brief] [--json] [--project <ref> | --task <ct>] [--team <name|id|personal>]

--brief is the compact shape a prompt reads. Each metric prints with its goal_ref
(in-N:key); a project's goal_ref is its short id. --task reads the brief a problem
is grounded against: its own project's, else its workspace's.`,
    load: () => import("./goalsCommand.js").then((m) => m.registerGoalsCommand),
  },
  {
    token: "env",
    aliases: ["envs"],
    description: `Environments: the worlds a repo declares (.codecast/envs.toml) that predict a goal, by level L0..L5, and the attempts run on them

  cast env ls | run <key> [--candidate <label>] [--split dev|held] | show <key|ea-N> | link <key> --to L5:<metric> ...
  cast goal envs <in-N> set L0=<key> L2=<key>`,
    load: () => import("./envCommand.js").then((m) => m.registerEnvCommand),
  },
  {
    token: "climb",
    description: `The climb's stations: hill-climb one goal metric through its environments (the climb flow, cast flow run climb --task <ct-N>)

  cast climb gauge|admit|screen|confirm|guard --dir <run_dir/climb>   each exits 0 go on, 3 nothing to promote, 4 spending limit reached
  cast climb status --dir <dir> [--summary|--json] | refuse <cand-N> -m <why> | experiment --goal <in-N> --metric <key> --lift 0.08`,
    load: () => import("./climbCommand.js").then((m) => m.registerClimbCommand),
  },
  {
    token: "expectations",
    aliases: ["expectation", "expect"],
    description: `Expectations: how a project should behave, each line with its sources, versioned and changed only through proposals

  cast expectations show [--project <ref>] [--at <version>] [--brief] [--json]
  cast expectations show <ex-id | xp-N>          one line or proposal; the id names its project
  cast expectations propose <file|-> [--project <ref>] [--hold]
  cast expectations apply|drop <xp-N>
  cast expectations routine [--project <ref>]

--brief is what a judge reads: the active lines with ids under the version a
finding cites. A proposal that only adds lines, each in a person's quoted,
dated words, applies on its own; any other change waits for the project's person.`,
    load: () => import("./expectationsCommand.js").then((m) => m.registerExpectationsCommand),
  },
  {
    token: "card",
    description: `The change card: one change and its proof, the page a person answers Ship, Revise or Drop on

  cast card build --task ct-N [--eval-result eval-result.json] [--proof proof.json]
    [--wrong -] [--change -] [--recommend ship|revise|drop --why -] [--out card.json] [--publish] [--json]

Assembles the card from the task (problem, goal, verify, review, PR), the eval result, the
branch diff and the run cost; validates it and names every field that is missing or wrong;
writes card.json and card.html. --publish attaches the page to the task as evidence.`,
    load: () => import("./cardCommand.js").then((m) => m.registerCardCommand),
  },
  {
    token: "image",
    args: ["<target...>"],
    hasOptions: true,
    description: `Upload images (files or URLs) or video files and print stable links that render inline in messages: images as pictures, videos in the cast player`,
    load: () => import("./imageCommand.js").then((m) => m.registerImageCommand),
  },
  {
    token: "state",
    args: ["[args...]"],
    hasOptions: true,
    description: `Pin the current state of this thread: the standing answer to "where does this stand?"

The text renders pinned above the composer in the dashboard and on the inbox
card, so the human sees the situation the moment they open the session instead
of reading back through it. First line: what this session is working on, plain
and unlabeled. You own it: rewrite it whenever the answer changes, and clear it
when it stops being true. The dashboard shows how many messages have passed
since you wrote it, so a stale state is visible as stale.

Subcommands:
  cast state                     Print the pinned state of this session
  cast state "<text>"            Pin (or replace) the state
  cast state clear               Remove it
  cast state show <session>      Print another session's state

--status answers WHO ACTS NEXT and files the session in the inbox at turn end:
  working   still moving (default)
  blocked   its own person must act, or a colleague who cannot wake you → Needs You
  done      the asked-for work is delivered; offered follow-ups leave it done
            (a You: line is refused) → Done
  dormant   a machine or an answer to your card wakes you; name it → Sleeping
done and dormant cover exactly the turn that declares them: after the next
wake, declare again or the session returns to Needs You.

A goal the session keeps working toward across turns is cast loop, set by
the person with /goal in the composer; the state only says where things stand.

Examples:
  cast state --status dormant "Waiting on CI run 8841; tr-42 re-checks at 3pm"
  cast state --status blocked - <<'EOF'
  Migration to wake signatures waits on a prod key
  Done: rewrite · tests green
  You: add the key to the repo secrets
  Next: the last check, once the key is in
  EOF
  cast state --status done "Shipped: all four fixes verified in the browser"
  cast state clear               # the state no longer holds`,
    load: () => import("./stateCommand.js").then((m) => m.registerStateCommand),
  },
  {
    token: "loop",
    description: `Keep this session working toward a goal until a review says it is met

After every turn a review reads the goal and what the turn's tools showed
(command output, test results, file contents; never what the agent says about
it) and answers: met, continue with the next step, blocked on the person, or
paused. Continue sends the next step into the session; met and blocked stop
the loop and pin the outcome (blocked files the session under Needs You).
It stops on its own at 50 rounds, 3 rounds without progress, or 30 minutes
with nothing happening. The composer's /goal and the goal bar above it write
the same goal. (cast goal is the company's goals; this is one session's.)

  cast loop set "Make bun test packages/billing pass"
  cast loop show                 # state, round, the review's last finding
  cast loop pause | resume | clear

set and resume start unattended turns, so they run only in a person's
terminal. An agent asks the person to set the goal (/goal in the composer);
show, pause and clear work from an agent's shell.`,
    load: () => import("./loopCommand.js").then((m) => m.registerLoopCommand),
  },
  {
    token: "say",
    args: ["[text...]"],
    description: `Tell the person reading this thread something: the reply they see

In a role's or the workspace agent's thread the person sees only what you say
this way and their own messages; everything else you write is working notes.
Say each thing once, whole: what you found, what you did and where it went,
what you need from them. Markdown renders, so a table, a link, a page URL
alone on a line or a cast-canvas block reads as it would anywhere.

Examples:
  cast say "Shipped the fix. CI is green on main."
  cast say - <<'EOF'
  The funnel this week:
  | Stage | Now |
  |---|---|
  | Introductions | 24 |
  EOF`,
    load: () => import("./sayCommand.js").then((m) => m.registerSayCommand),
  },
  {
    token: "text",
    args: ["<who>", "[text...]"],
    description: `Text a person from codecast's number: your own person, or a teammate who paired a phone

  cast text me "Deploy is green; nothing needs you."
  cast text me "Which customer reported the export bug? I need a name."
  cast text @jason "Your PR's checks are red on main; fix or revert?"
  cast text me - <<'EOF'
  ...
  EOF

Their reply comes back into this session as a message, so a question by text
gets its answer here. Refused when they have not paired a phone, texted STOP,
or (for a teammate) turned off texts from teammates' agents. Keep it to one
screen; put detail in the session and text a pointer.`,
    load: () => import("./textCommand.js").then((m) => m.registerTextCommand),
  },
  {
    token: "alert",
    args: ["<title>", "[body]"],
    hasOptions: true,
    description: `Alert the person who owns this session: their phone and their bell

  cast alert "Deploy blocked" "Waiting on the DNS change for api.acme.dev"
  cast alert "Prod is down" "Rolling back now" --urgent
  cast alert "Review ready" --link https://github.com/acme/app/pull/12

Only your own session's owner, never anyone else, and a few alerts per session
every ten minutes. --urgent breaks through Focus; --link takes an https URL or
a codecast path. For a question with options, use cast decide instead.`,
    load: () => import("./alertCommand.js").then((m) => m.registerAlertCommand),
  },
  {
    token: "integrations",
    aliases: ["integration"],
    description: `Connect Slack, GitHub, Linear, Gmail and Notion; sync issues into tasks`,
    load: () => import("./integrations.js").then((m) => m.registerIntegrationsCommand),
  },
  {
    token: "pr",
    description: `Pull requests: their state, their checks, their reviews, and the session shepherding each one

A pull request reference is a number (123), an owner and name with a number
(owner/repo#123), a GitHub or codecast URL, or nothing at all. Nothing means
the PR this session is bound to, and failing that the PR for the branch you
are standing on.

Subcommands:
  cast pr ls                     Open pull requests, newest change first
  cast pr create -t "title"      Open one with gh (-b body, --draft, --base)
  cast pr show [ref]             Everything known about one
  cast pr events [ref]           Its timeline
  cast pr watch [ref]            Live state changes, one line each
  cast pr shepherd on|off|status Bind a session to a PR until it merges
  cast pr shepherd polling on|off|status
                                 Let this machine's gh watch PRs the GitHub App does not serve
  cast pr open [ref]             Its codecast page
  cast pr comment [ref] "text"   Comment on GitHub from here
  cast pr threads [ref]          Its review threads, open ones first
  cast pr resolve <thread> [ref] Settle a thread (unresolve reopens it)
  cast pr notes [ref]            The line notes held for your review
  cast pr review [ref] --approve Approve, request changes, or just comment
  cast pr merge [ref]            Merge it (--squash by default; --admin bypasses protection)
  cast pr auto-merge [ref]       Merge once checks pass (--off to cancel)
  cast pr update-branch [ref]    Merge the base branch into it
  cast pr close [ref]            Close it without merging

A review with line notes is one batch: hold each note, then send them with
the verdict. --request-changes and --comment need a body.

  cast pr comment 123 --hold --file src/x.ts --line 42 "this leaks"
  cast pr review 123 --request-changes -b "two problems, notes inline"`,
    load: () => import("./prCommand.js").then((m) => m.registerPrCommand),
  },
  {
    token: "ship",
    description: `Ship: land a change the project's way, or record that a surface deployed

Subcommands:
  cast ship run --task ct-42            Ship a task's change: checks, PR, shepherd (same as the web's Ship)
  cast ship run --session <id>          Ship a session's diff
  cast ship run --pr 123                Ship a pull request; this one merges once green
  cast ship run --task ct-42 --dry-run  Print what Ship would do, start nothing
  cast ship checkout --dry-run          Plan shipping everything uncommitted in this shared checkout, by session
  cast ship checkout --plan             Ship that plan: commit, replay onto upstream, level, check, deploy, push
  cast ship land                        Land a flow run's checked commit on main with no pull request (a direct repository's ship command)
  cast ship mark --surface backend      Mark HEAD of this checkout as deployed
  cast ship mark --surface web --sha <sha> --version 1.2.3`,
    load: () => import("./shipCommand.js").then((m) => m.registerShipCommand),
  },
  // Outside data and the person's own data (commandGroupsData.ts): sources, events, mail, iMessage, activity.
  ...DATA_COMMAND_GROUPS,
  {
    token: "vault",
    aliases: ["secrets"],
    args: ["[args...]"],
    description: `The team's keys, logins, files and saved sign-ins, for agents. Values never go in argv, chat or your own output

  cast vault [ls --stale]                     every secret, open requests first (--json)
  cast vault run stripe-test -- npm test      the command gets STRIPE_TEST (or the vars cast vault show names)
  cast vault run -- npm test                  every var this repo's [vault] in .codecast/workspace.toml maps
  cast vault run --env-file .env.vault -- …   an env file's vault://<name> values filled in
  cast vault run --env-file <(echo STRIPE_KEY=vault://stripe-test) -- npm test   a var name of your choosing
  cast vault get stripe-test                  the raw value on stdout, for a pipe or < <(…), never $(…)
  eval "$(cast vault env stripe-test)"        export lines
  cast vault otp github-bot                   a login's current 2FA code
  cast vault request stripe-test --why "…"    ask a person; a message arrives when it is filled
  cast vault add|rotate|fill <name>           store a value from a hidden prompt, stdin, --file or --from-env
  cast vault save-signin vercel.com           save the agent browser's sign-in; cast browser open loads it
  cast vault show|rm <name>                   details and recent use; delete
  cast vault restore <name> [number]          list, or put back, a value rotate replaced in the last 7 days
  cast vault restrict <name> --use @ana       close one open to the team (team admins)
  cast vault admins-only                      close every open secret to the admins (team admins)
  cast vault ask-first <name> on              each session's first read waits on a person's approval

Exit 3 from get, run, env or otp: an Ask first secret waits on a person. Nothing was read; stderr names the decision.
Missing a credential? Request it, never ask for it in chat. Prefer run over get.
Local markdown folders moved to cast files.`,
    load: () => import("./secrets/command.js").then((m) => m.registerVaultCommand),
  },
  {
    token: "switch",
    hasOptions: true,
    description: `Change the agent or model on this session without forking

Stays on the same conversation. A divider lands in the thread
("now using Codex"). A provider switch replaces this process.

Examples:
  cast switch --agent codex
  cast switch --model opus
  cast switch --agent claude --model sonnet
  cast switch --agent codex --fork     # optional: a new session instead`,
    load: () => import("./switchCommand.js").then((m) => m.registerSwitchCommand),
  },
  {
    token: "browser",
    aliases: ["br"],
    hasOptions: true,
    description: `Drive a real Chrome: snapshot pages, click, type, screenshot, read console`,
    load: () => import("./browser/cli.js").then((m) => m.registerBrowserCommand),
    policy: { key: "browser_control_disabled" },
  },
  {
    token: "preview",
    args: ["<url>"],
    hasOptions: true,
    description: `Offer a page to your human as a pane beside this session (alias of cast browser pane)`,
    load: () => import("./browser/paneOffer.js").then((m) => m.registerPreviewCommand),
    policy: { key: "browser_control_disabled" },
  },
  {
    token: "app",
    hasOptions: true,
    description: `Drive and verify the codecast app itself: doctor, goto, sweep, wait-settle, as-user`,
    load: () => import("./app/cli.js").then((m) => m.registerAppCommand),
  },
  {
    token: "computer",
    description: `Drive a native app (macOS, or Linux on X11) through its accessibility tree (cast browser is still the tool for web pages)`,
    load: () => import("./computer/cli.js").then((m) => (program: Command) => m.registerComputerCommand(program)),
    policy: { key: "computer_control_disabled" },
  },
  {
    token: "sim",
    aliases: ["simulator"],
    description: `iOS simulators from this machine's pool, on a laptop or a cloud Mac: acquire, boot, install, launch, screenshot, tap, type, swipe`,
    load: () => import("./sim/cli.js").then((m) => m.registerSimCommand),
  },
  {
    token: "agent",
    aliases: ["agents"],
    hasOptions: false,
    description: `Agent definitions and chains: named roles every launch surface runs as

A definition binds a client, a model, an effort, a tool policy and a
system prompt under one name. \`cast exec --as reviewer\`, \`cast spawn --as
reviewer\`, \`cast trigger add --as reviewer\` and a workflow node's
\`definition=reviewer\` all resolve it. Definitions are workspace rows,
edited here or in Settings > Agent Library, and travel as markdown files
with frontmatter (the pi and Claude Code agents/*.md shape).

A chain runs definitions in order; each step's output feeds the next.

Examples:
  cast agent ls                              # definitions and chains
  cast agent show reviewer                   # the markdown form
  cast agent create reviewer --agent codex --model gpt-6.2-sol --effort high \\
    --tools Read,Grep,Bash --safe -d "Reviews a diff" - <<'EOF'
  You are a senior reviewer. ...
  EOF
  cast agent import ~/.claude/agents/*.md    # bring existing roles in
  cast agent export reviewer > reviewer.md
  cast agent rm reviewer
  cast agent chain create implement --step scout:"Find code for: {task}" \\
    --step planner:"Plan: {task}\\n{previous}" --step worker:"Do it: {previous}"
  cast agent run implement "add retries to the sync loop"   # = cast exec --chain`,
    load: () => import("./agentCommand.js").then((m) => m.registerAgentCommand),
  },
  {
    token: "exec",
    args: ["[prompt...]"],
    hasOptions: true,
    description: `Run a prompt on any agent harness, print the result, and exit

Print mode for every harness we launch. It is the scripting analog of \`claude -p\`.
Unified flags (agent, model, effort, permission, output format, resume) map
onto that client's native headless form. The process is the session: stdout
is the result, the exit code is the agent's, and there is no inbox card.

Not \`cast spawn\` (starts a session in your inbox and returns immediately).
Not \`cast ask\` (searches conversation history).
Not \`cast claude\` (raw pass-through to the Claude binary).

Examples:
  cast exec "summarize this repo"
  cast exec --agent grok --model grok-4.6 --effort high "review the diff"
  git diff | cast exec --agent claude --model sonnet "write a commit message"
  cast exec --output-format json --max-turns 4 "list the public API"
  cast exec --resume abc123 "continue from there"
  cast exec --dry-run --agent codex "what would run"
  cast exec - <<'EOF'
  Multi-line prompt, exact newlines preserved.
  EOF`,
    load: () => import("./execCommand.js").then((m) => m.registerExecCommand),
  },
  {
    token: "guide",
    args: ["[topic]"],
    hasOptions: true,
    description: `Print a capability guide from this binary (the one that will run the commands)

Same text \`cast install\` writes into CLAUDE.md, headed by this cast's version
and daemon build id — so a guide can never describe a different binary than
the one in your $PATH.

Examples:
  cast guide --list          Every topic, one line each
  cast guide browser         The full Browser guide
  cast guide tasks --json    Machine-readable {topic, version, build_id, body}`,
    load: () => import("./guide.js").then((m) => m.registerGuideCommand),
  },
  { token: "release", description: "What needs action on deploys and releases now: cast release sweep [--team <t>] [--json] [--new] [--quiet] lists each exception with the command that acts, and exits 0 only when one exists (a precheck)", load: () => import("./releaseSweepCommand.js").then((m) => m.registerReleaseCommand) },
  { token: "repo", description: "A repository's lease across machines: cast repo lease --repo <owner/name> [--holder <text>] [--note <text>] -- <cmd...> runs cmd in its turn behind every merge that asked first; cast repo leases [owner/name] lists its recent grants (default: this checkout's) with their waits and holds", load: () => import("./land/repoLeaseCommand.js").then((m) => m.registerRepoCommand) },
  { token: "slot", description: "Named slots on this machine: at most a few holders of one name at once, none while memory is short (cast config <name>.per_machine <n>)", load: () => import("./slotCommand.js").then((m) => m.registerSlotCommand) },
  { token: "force-update", args: ["[version]"], hasOptions: true, description: "Set the minimum CLI version machines update to: every machine (platform staff) or a team's (its admins raise, lower or clear it)", load: () => import("./forceUpdate.js").then((m) => m.registerForceUpdateCommand) },
  { token: "ci", description: "codecast's own CI: cast ci run <sha> [--repo <dir>] [--landing <branch>] [--unsandboxed] | request <sha> [--landing <branch>] [--again] [--os <lane>] | record --file <dir>/verdict.json | show <sha> [--json] | failures [--since 7d] [--json] | log <sha> <job> | post <sha> [--json]", load: () => import("./ciCommand.js").then((m) => m.registerCiCommand) },
  { token: "opencode", description: "OpenCode logins that stay apart from this machine's own: cast opencode profile add <id> | list | remove <id> [--yes] [--force]", load: () => import("./opencodeProfileCli.js").then((m) => m.registerOpencodeCommand) },
  { token: "register", hasOptions: true, description: "Register this agent session for messaging only (run from a Claude Code SessionStart hook)", load: () => import("./relay/commands.js").then((m) => m.registerRegisterCommand) },
  { token: "unregister", hasOptions: true, description: "End this agent session's messaging-only registration (run from a Claude Code SessionEnd hook)", load: () => import("./relay/commands.js").then((m) => m.registerUnregisterCommand) },
  { token: "relay", hasOptions: true, description: "Deliver messages to registered herdr and paseo agent sessions on this machine", load: () => import("./relay/commands.js").then((m) => m.registerRelayCommand) },
];
