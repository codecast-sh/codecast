/**
 * The lazy command groups for data from outside the workspace: what a running
 * product reports (sources, events, replays, metrics, connectors), the
 * person's own mail and iMessage, and the person's activity (timeline, typed).
 * A slice of COMMAND_GROUPS kept in its own file so neither file outgrows the
 * line ratchet; commandGroups.ts's header holds the rules, and this file is a
 * leaf like it (bench/bootGraph.guard.test.ts): type imports only.
 */

import type { CommandGroup } from "./commandGroupTypes.js";

export const DATA_COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    token: "sources",
    description: `Sources: the feeds of errors, jobs, checks and metrics from a running product

  cast sources ls
  cast sources add sdk|http <name>        Prints its ingest key and records it in codecast.json
  cast sources add sentry <name> --org <slug> [--projects a,b]
  cast sources add posthog <name> [--project-id <id>]
  cast sources add app <name> --base-url <url>   The product's connector (cast connector), no secret
  cast sources show|pause|resume|rm|test <source>
  cast sources set <source> --moment-storage host|codecast   Change one setting, keep the rest
  cast sources set <source> --moment-retention 30d|keep     How long codecast keeps moment bodies
  cast sources set <source> --judge-on api|subscription     Where its judges make model calls
  cast sources key rotate <source>

add and key rotate record the source in the checkout's codecast.json (--write
<path>, --no-write), which the product commits and reads instead of env vars.
An app source is called with codecast's signature, so it needs no secret.
Sentry and PostHog read through the workspace's connection, which holds the
host and token: cast integrations connect <provider>`,
    load: () => import("./sourcesCommand.js").then((m) => m.registerSourcesCommand),
  },
  {
    token: "events",
    description: `Events: what a running product reported, grouped, with the transitions that wake triggers

  cast events ls [--source s] [--since 2h] [-w]     Transitions: new, regressed, spike, check failed...
  cast events groups [--status open] [--kind error]
  cast events show eg-N
  cast events resolve eg-N [--in <release>]
  cast events ignore eg-N`,
    load: () => import("./eventsCommand.js").then((m) => m.registerEventsCommand),
  },
  {
    token: "mail",
    description: `Your mail through Whisk, from any session nobody else can read

  cast mail ls [--unread] [--since 2d] [--from ana] [--all]
  cast mail search "<gmail query>"
  cast mail read <thread>
  cast mail draft --to a@b.co --subject "..." --body "..."
  cast mail send --to a@b.co --subject "..." --body "..."   Asks the person first
  cast mail reply <thread> --body "..." [--all]             Asks the person first
  cast mail archive <thread...>

send and reply file a decision card showing the message and exit 3; once the
person answers Send, run the same command with --approval sd-N.`,
    load: () => import("./mailCommand.js").then((m) => m.registerMailCommand),
  },
  {
    token: "imsg",
    description: `Your own iMessage, through your Mac, from any session nobody else can read

  cast imsg ls [--unread] [--since 2d]
  cast imsg read <who>                      A chat id, phone, email, contact or group name
  cast imsg search <text...> [--chat <who>]
  cast imsg unread
  cast imsg send <who> <text...>            Asks the person first
  cast imsg enable | disable                On the Mac: the person's opt-in and grants
  cast imsg remote grant|revoke --host <id> On the Mac: let a cloud host's sessions reach it

From a cloud host the verbs run on the person's Mac. send files a decision card
showing the recipient and text and exits 3; once the person answers Send, run
the same command with --approval sd-N.`,
    load: () => import("./imsg/command.js").then((m) => m.registerImsgCommand),
  },
  {
    token: "timeline",
    description: "A workspace's work as major events, oldest first: tasks opened and closed, changes landed",
    hasOptions: true,
    load: () => import("./timelineCommand.js").then((m) => m.registerTimelineCommand),
  },
  {
    token: "typed",
    description: "When you typed messages into codecast sessions, on every machine and workspace: time, session and length, no text",
    hasOptions: true,
    load: () => import("./typedCommand.js").then((m) => m.registerTypedCommand),
  },
  {
    token: "viewed",
    description: "Which session each of your devices had open, and when, on every workspace: time, session and device, no text",
    hasOptions: true,
    load: () => import("./viewedCommand.js").then((m) => m.registerViewedCommand),
  },
  {
    token: "replay",
    description: `Replays: what a person did before something broke, as text, as frames of the page and as a repro

  cast replay ls [--source s] [--group eg-N]
  cast replay show rp-N [--at 1:23]
  cast replay snap rp-N@1:23 | rp-N@1:00-2:30 [--every 10s]
  cast replay repro rp-N [--base-url https://app] [--out file]
  cast replay import --source <posthog|sentry> [--since 30d|all] [--status|--stop]`,
    load: () => import("./replayCommand.js").then((m) => m.registerReplayCommand),
  },
  {
    token: "metrics",
    description: `Metrics: watched numbers that alert when they cross a line, and HogQL passthrough

  cast sources ls                                    the source names --source takes
  cast metrics ls
  cast metrics add <name> --source <source> --hogql "<q>" --above|--below <n> [--every 1h]
  cast metrics show|rm mw-N
  cast metrics backfill [mw-N] [--source <source>]   fill a chart with past values now
  cast metrics query "<hogql>" --source <source>

--source is a posthog or app source's name as cast sources ls prints it, not the provider.`,
    load: () => import("./metricsCommand.js").then((m) => m.registerMetricsCommand),
  },
  {
    token: "connector",
    description: `App connector: read and act through the readers and actions your product declares

  cast connector ls | readers|actions|calls|refresh <source>
  cast connector read <source> <reader> [--arg k=v] [--args -]
  cast connector do <source> <action> [--arg k=v] [--yes] [--idempotency-key k]
  cast connector grant|revoke <source> <action>   (a person grants in the browser; this prints where)`,
    load: () => import("./connectorCommand.js").then((m) => m.registerConnectorCommand),
  },
  {
    token: "mcp",
    description: `Shared MCP servers: one server and one key for the whole workspace

  cast mcp ls | tools <name> | refresh <name>
  cast mcp add <name> <https-url> [--header H] [--scheme S] [--team T | --personal]   (admins)
  cast mcp key set <name>                      The first key, from a hidden prompt or stdin; only the backend ever reads it, and a person replaces it in the app
  cast mcp disable <name> <tool...|--all> | rm <name>   (admins; rm of a server with a key is a person's, in the app)
  cast mcp enable <name> <tool...>             Prints where a person turns tools on: the app
  cast mcp describe <name> [tool]              What a tool takes: its stored definition, the one a person approved
  cast mcp call <name> <tool> [--arg k=v ...] [--args -]   Call a tool that is on; the backend makes the call and returns the answer as text
  cast mcp calls <name> [--limit n]            Who called what, when and how it ended (admins)

An admin registers a remote (https, MCP streamable HTTP) server once. Its key
is held by the backend alone, to call the server: no machine, session, member
or log ever holds it. A tool starts off, and only a person turns one on, in the
app, after reading what it is. A tool the server changes turns off again. The
server's read only claim is a hint. A call runs only for a tool that is on and
still the definition a person approved, only for a session of that workspace,
and every call is logged without its arguments or its answer.`,
    load: () => import("./mcpCommand.js").then((m) => m.registerMcpCommand),
  },
  {
    token: "server",
    description: `Your servers: extra servers and the folders that sync to them, and what a self-hosted server's access proxy wants

  cast server ls                               The default server and each extra one, who is signed in, and the folder rules
  cast server add <name> <url> [--web-url u]   Store an extra server; then cast server login <name> [token|-]
  cast server rule add <folder> <name>         New sessions under the folder sync to that server (longest match wins, the rest to default)
  cast server rule ls | rm <folder>            A session syncs to one server, ever: a rule only decides where a NEW session goes
  cast server which [folder]                   The server a folder's sessions sync to
  cast server rm <name> [--force]              Remove an extra server and its sign-in from this machine
  cast server headers ls                       Each server with headers set and their names, never a value
  cast server headers set <name> [--server u]  The value comes from a hidden prompt or stdin, never an argument
  cast server headers rm <name> [--server u]
  cast server cert show                        Each server with a certificate set, never a key or passphrase
  cast server cert set --cert f --key f [--server u]  Or --p12 f. A passphrase comes from --passphrase-file, stdin or a prompt
  cast server cert rm [--server u]

Any other command takes --server <name-or-url> (or CODECAST_SERVER). Without it, the folder rule for the
current folder picks the server, and a folder no rule covers uses the default one. Every command names the
server in --help and when it fails.

For a server behind Cloudflare Access (CF-Access-Client-Id, CF-Access-Client-Secret) or Pangolin
(P-Access-Token-Id, P-Access-Token). They are kept in ~/.codecast/access-headers.json, mode 0600,
and sent only to that server's exact origin, never after a redirect to another one. A client certificate
(nginx ssl_verify_client, Cloudflare Access mTLS, Caddy client auth) is kept as the paths of its files in
~/.codecast/client-certs.json, mode 0600, and presented the same way.`,
    load: () => import("./accessHeadersCommand.js").then((m) => m.registerServerCommand),
  },
];
