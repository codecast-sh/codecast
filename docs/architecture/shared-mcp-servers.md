# Shared MCP servers: one server and one key for every machine

A workspace's admins register a remote MCP server once. Its key is kept by the
backend, in an entry of the Vault that only the registry can touch, and is used
only to call the server. Every member's sessions then reach the
server through codecast, and no machine, session or log ever holds the key.

This is built in three pieces, each its own change. The registry holds the
servers, their keys and their tools. The gateway (below) runs a call for a
session and logs every one. The local stand-in lets an agent's own config point
at a shared server by name.

## Scope of the first step

- Remote servers only: https, MCP streamable HTTP transport, called from the
  backend (the Convex deployment, codecast.sh or self-hosted).
- Tools only, and only tools a person turned on that the server marks read only. Resources, prompts and requests
  the server starts on its own (sampling, elicitation) do not pass through.
- Stdio servers, per-machine placement and tools that change things come later.

## Data

Three tables (`mcpServersSchema.ts`):

- `mcp_servers`: `workspace` (access: `team:<id>` or `user:<id>`, one equality
  against a key the viewer holds), `team_id` (routing), `short_id` (`mcp-N`),
  `name` (unique in a workspace), `url`, `key_secret_id` (the registry's own
  Vault entry), the header and scheme the key travels in, and the last refresh
  (when, by whom, why it failed), and the tool counts (`tools_total`,
  `tools_enabled`), which every write that changes a tool keeps up to date so a
  list never reads the tools to count them, and `tools_left_out` (how many tools
  the last refresh left out for unsafe text, absent when none).
- `mcp_server_tools`: one thin row per listed tool, with `enabled`, who turned it
  on and when, `summary` (the first line of the description, cut),
  `definition_hash` (a hash of the stored definition: name, whole description,
  schema and the server's hint), `approved_hash` (the hash a person turned it on
  for), `changed_at` (when a refresh found another definition and turned it off)
  and the server's `read_only_hint`.
- `mcp_tool_details`: the server's whole description and its input schema (a
  schema's property descriptions are text an agent reads), one row per tool. It
  is read only through `toolDetail`, for the review, and never in a list: a
  server with big schemas cannot make the list too big to read. A schema over
  16,000 characters is stored as a bare object schema.

A regulated team destruction (`regulatedDeletion.destroyTeam`) removes all three,
and the key entry with its secrets. An ordinary `teams.deleteTeam` is a restorable
retire: it leaves the servers, the tools and the encrypted key at rest where no
member can reach them, as it does every other workspace table and Vault entry.

The gateway reads a server by `(workspace, name)`, a tool by `(server, name)`
with `enabled`, and the key through `keyFor` in `mcpServers.ts`.

## Who may do what

| | Member | Admin of the workspace |
|---|---|---|
| See a server, its host and its tools | yes | yes |
| See the full address | no | no (the host only: a path can hold a token) |
| Add a server, set its first key, refresh | no | yes (an agent's token too) |
| Replace a key, remove a server that holds one | no | yes, signed in (a person) |
| Turn a tool on, in the app, signed in | no | yes |
| Turn a tool off, in the app or with a token | no | yes |
| Call a tool that is on, from a session of the workspace | yes | yes |
| Read the call log | no | yes |

A personal server is its owner's alone. A person outside the team sees nothing:
a server in another workspace is "not found", not "forbidden".

## The key

`cast mcp key set <name>` reads the key from a hidden prompt or stdin. The
backend stores it in a Vault entry of its own, named after the server
(`mcp-N-key`), marked `managed_by: "mcp_server"` from the moment it exists
(`lib/managedSecret.ts`). The Vault treats a managed entry as not there:

- `findSecret` and `rowsFor` drop it, so `show`, `events`, `reveal`, a CLI read,
  `rotate`, `restore`, `updateMeta`, Ask first, Touch ID, `remove` and every
  approval path answer "No secret ..." to every member and to the admin alike;
- the Vault page's list and the redaction list the daemon fetches never carry it;
- its short id is on no row the registry returns, and the Vault keeps no events
  or versions for it.

So the key changes only through the admin-only key set, which overwrites the value
in place and keeps no earlier one, and removing the server deletes the entry with
it. The entry is Ask first, and the registry holds it to the Vault's rule for that:
an api token, what an agent holds, fills a key that is missing and never replaces
one or removes a server that holds one, because a key swapped for one the agent
chose sends the next call's traffic to that key's owner. A person signed in to the
app does both, from Settings, Shared MCP servers (the CLI holds a token, so
`cast mcp key set` on a held key and `cast mcp rm` on a keyed server answer with
where to go). A server whose entry went missing counts as having no key and gets a
fresh one on the next key set.
The registry never lets a caller point a server at an existing Vault entry,
because that would let an admin's agent send any key in the Vault to an address
it chose.

The backend decrypts the key inside the action that calls the server, builds
one header from it (`Authorization: Bearer <key>` by default, any other
non-reserved header, or none) and drops it when the call ends. A key must be one
line of plain ASCII, so it cannot split a header, and at least 8 characters, so it
can be told from ordinary words in what a server writes back (a shorter one would
either go unscrubbed or redact common words and drop every tool named with it).
What the registry returns, logs or stores:

- no function returns the key, its ciphertext or a fingerprint of it;
- an error is a sentence the client wrote (a status, a host), never a response
  body, and a message the server wrote (a JSON-RPC error, a tool's description or
  schema) is scrubbed of the key, the header value, the address and the address
  path (some URLs carry a token in it) before it is kept or shown, and a tool whose
  name holds any of them is dropped. The key is also matched as JSON writes it
  (a quote or a backslash escaped), because a schema is stored as JSON text, and
  whole in lower or upper case. A
  description is scrubbed whole and cut to 2,000 characters after, so a key that
  straddles the cut is found;
- characters a person cannot see and a model reads are taken out of every
  description, schema string, error and server name (`stripUnsafeText` in the
  shared contract): C0 and C1 controls but newline and tab, line and paragraph
  separators, bidi marks, overrides and isolates, the zero-width characters and
  U+FEFF, and the Unicode tag block (a server could hide instructions in it).
  This also strips U+200D, so an emoji sequence it joins reads as its parts. It
  runs before the scrub and before any cut, so padding cannot push a key across
  a bound, and a zero-width character cannot split one;
- a lone half of a surrogate pair becomes U+FFFD and every cut keeps a pair
  together, so the text a person approves, the text that is hashed and the text
  the database stores are the same;
- a tool is left out of the listing, as one whose name holds the key is, when
  its schema has a property name, or any string inside an `enum`, `const`,
  `default`, `pattern` or `required` value (nested ones and object keys too),
  that the strip or the scrub would
  change, checked on the whole scrubbed schema before it is cut to size: the
  model sends those back as they are, so a
  property renamed `[endpoint]` could merge with another, and a value that lost a
  joiner (a ZWJ emoji) would be one the server rejects. Descriptions are text a
  person reads, so they are stripped and scrubbed, not refused. Each tool left
  out is counted: a refresh says "3 tools left out: unsafe text in their
  definition" (also `cast mcp ls`, `cast mcp tools` and the server's row in the
  app), so a server whose tools were all left out does not read as one with none;
- nothing in the module logs.

## The address

The URL is one a person typed, so it gets the guard from issue sync
(`lib/outboundUrlGuard.ts`) unchanged: https only, no user name, query or
fragment, loopback, private, link-local and carrier-grade NAT addresses refused
on the resolved IPs, once when the server is saved and again before every
request, and a redirect is an error that is never followed. An operator can admit
private hosts for MCP servers with `MCP_ALLOWED_PRIVATE_HOSTS`, a list of its own
that parses by the same rules as `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` (see
SELF-HOSTING.md).

## Tools

`cast mcp refresh <name>` runs `initialize`, the `initialized` notification and
`tools/list` (following the cursor), then ends the session, all under one
60 second deadline, and it stops reading an event stream once the answer is in.
The listing is the server's claim, so it is bounded and re-shaped
(`normalizeTools`): at most 200 tools, text cut and scrubbed, a schema over
16,000 characters replaced by a bare object schema.

- A tool starts **off**. Only a person turns it on, signed in to the app, one tool
  at a time, through the shared review. The review reads the tool's whole stored
  definition (`toolDetail`) and shows the tool, the server's host, the server's
  description whole, its input schema in a block that opens on demand and its read
  only claim as a claim. Confirming sends the hash of what it showed, and the switch
  is refused ("the tool changed since you opened it: review it again") when the
  stored definition has moved since, so a refresh that lands after the page rendered
  or a stale cached row never approves what the person did not see. The review
  pins the first definition it loaded, shows only that, and confirms only with its
  hash: a refresh that lands while the review is open blocks the confirm ("Changed
  while open") and the person opens the review again to read what changed. The
  review's read is live and not the store's because it is a detail fetched on
  demand, not a registered feed; the pinned hash and the server's hash check are
  what tie an approval to what was shown. An api token,
  which is what an agent holds, can turn a tool off and never on, and
  `cast mcp enable` only prints where to do it. There is no turn-everything-on.
  `disable --all` exists.
- `readOnlyHint` is stored and shown as "server says read only". It decides nothing.
- The person approves the definition they saw. Turning a tool on stores its hash
  (`approved_hash`). A refresh that finds another name, description, schema or hint
  turns the tool off, records `changed_at`, and reports it ("changed, now off") in
  its result, in `cast mcp tools` and in the app. A person turns it on again after
  reading what changed. A change is caught when a refresh runs, not before: until
  then the stored definition is the one that was approved, which is what the
  gateway serves.
- A refresh deletes the row of a tool the server no longer lists and inserts a new
  tool off. A tool that disappears and comes back starts off again.

## Managing servers

Settings, Shared MCP servers (`/settings/mcp-servers`) is where people see and
switch. Members see each server (host, key set or not, last refresh) and its tools.
An admin turns a tool on through the review and off in one press, sets or
replaces a server's key in a dialog (the key goes to the backend and is never in
the store), and removes a server through the confirm review, all by the server's id: the
backend checks the row's `workspace` against the workspaces the person holds
(never the team it is routed to). The list counts tools from the tools it holds,
and no read carries a server's address, only its host (a path can hold a token,
and `cast mcp tools --json` run by an agent would put it in a synced transcript).
Adding a server and
refreshing stay on the CLI, and the page says which command does it:
`cast mcp ls | tools | add | key set | refresh | enable | disable | rm | describe | call | calls`
(see `cast mcp --help`).

## The gateway

An agent on a machine already runs `cast`, so it reaches a shared server the way it
reaches a connector: with a command, and the backend does the work. No new
process, port or config is added to the machine, and the key is never on it.

- `cast mcp describe <name> [tool]` prints the stored definition of a tool that
  is on (its description and input schema), or lists the tools that are.
- `cast mcp call <name> <tool> [--arg k=v ...] [--args -]` runs one call and
  prints the answer as text. `--arg` is read by the type the stored schema
  declares, `--args` takes a JSON object. A tool that reports its own failure
  prints its text and exits 1.
- `cast mcp calls <name>` prints the log, for the workspace's admins.

The CLI sends the session it runs in. The backend (`mcpGateway.call`) then does,
in order, and each refusal is a sentence that says what to do. Every string a
caller sends is bounded first (a server name of at most 40 characters, a tool
name of at most 128, a session id of at most 200), and a longer one is refused
before anything is read or stored.

1. **The server and the session.** The server is found by name in the workspaces
   the caller holds. A session that is given must be known to codecast and the
   caller's own (a teammate can see a team visible session and still may not call
   under it), and a session id that does not resolve is refused, never read as
   no session. The server name, the tool name and the session id are printable
   characters only (no spaces, no control characters), so nothing a caller types
   can reach a row, an error or the terminal as an escape sequence. The server
   name is read with its edges trimmed, the way the lookup reads it. A session
   keeps to its own workspace (its team when it is team visible, else its
   owner's), so a personal session does not spend a team's key by
   accident. That is advisory, not a wall: the session is the client's word (`cast`
   sends the one it runs in), and a call that names none is allowed and reaches any
   workspace its caller belongs to. The membership check is the access rule itself,
   and a call with no session is marked as such in the log (`no_session`), so an
   admin can see who left it out.
2. **The minute.** At most 30 calls a minute from one session (or, with no
   session, one person's own), 60 from one person across all their sessions and
   120 from one workspace, counted from the log over a rolling minute. 30 leaves a
   busy agent room and stops a loop. 60 holds two busy sessions and bounds the log,
   since every session a person owns has a bucket of its own. 120 is what a
   server's own per-key limit (most allow 60 to 100 a minute) can take from a whole
   team. The session and person counts include refused calls, so a loop of
   refusals is held. The workspace count includes only calls that reached, or were
   about to reach, the server, so refused calls cannot lock a team out, and it is
   read only after the session and person rules have let the call through. A call
   held back does not count, so a client that waits is let through, and the
   attempts held back in one minute are counted on one row per person and server
   (however many sessions they rotate through), so a loop cannot grow the log.
   Each count reads one status at a time, bounded at its limit, through an index
   on the person or the workspace, status and time. The held row is found through
   an index on the person, the server, status and time, so rows of the person's
   other servers never crowd it out.
3. **The arguments.** A JSON object of at most 32 KB.
4. **The tool.** On, with an `approved_hash` equal to the stored `definition_hash`,
   and the stored description and schema still hashing to it. A tool a refresh
   found changed is off with `changed_at` and the refusal says so. And read only:
   the server marks it `readOnlyHint: true`, which is part of the approved hash.
   Step 1 is remote servers and read only tools, so a tool the server marks as
   writing, or leaves unmarked, is refused ("can change things, and only read-only
   tools can be called for now") even when someone turned it on. The hint is the
   server's own word, so a server can still mislabel a tool that writes: the
   person who turns a tool on carries that judgment, and reads what the tool says
   it does in the review before they do. The app and `cast mcp tools` mark a tool
   that is not read only as "not callable yet". `describe` lists a tool only when
   this same test passes.
5. **The server now.** Nothing refreshes a server on a schedule, so a server may
   change a tool, its description, its schema or its hint, after approval and
   before anyone refreshes. The call therefore opens its session, lists the
   server's tools, and reads the named one exactly as a refresh does (the same
   normalizing, scrubbing and leaving out of unsafe tools), hashing it with the
   same function. Unless that equals the `approved_hash` this call was held to, no
   `tools/call` is sent: the row is closed `denied` ("changed on the server"), and the
   tool turns off with `changed_at`, as a refresh would, until a person reads the
   change. A tool the server no longer lists, or lists only in a form a refresh
   would leave out, is the same. A person who approved a newer definition in the
   meantime is not undone. The extra list counts inside the call's one deadline.

Then the row is written (`started`) before the server is asked, so a call whose
action dies still leaves its trace. The key is decrypted in the action
(`keyFor`), and the call is `initialize` and one `tools/call` under one 60 second
deadline and the outbound guard on each request, then the close, which is best
effort on its own five second wait and so can run a little past the deadline. What
comes back:

- text parts are joined, an image, audio or resource without text is named and left
  out (`[image left out]`), and structured content stands in when there is no text;
- control characters (C0 and C1 but newline and tab), line and paragraph
  separators and bidi marks, overrides and isolates are taken out of the whole
  text first (`stripUnsafeText`), so every client gets clean text and a server
  cannot split a secret with one to dodge the next step. `cast mcp` shows any that
  still reach it as a visible escape;
- the key, the header value, the address and its path (and the key as JSON, in lower and
  upper case, as a URL and as base64 at any alignment would spell it) are taken out of the whole text, then it is cut to 50,000
  characters without splitting a surrogate pair (`truncated` says so). Scrubbing comes first, so a cut cannot leave
  half of a secret;
- a tool's own error (`isError`) comes back as the tool's text, and a server's
  JSON-RPC error comes back scrubbed and cut.

An answer is the server's text, not ours: treat it as data from outside.

### The log

A call is logged once it names a server the caller can use, and that is the line
between what is a row and what is not:

- **A row:** a call held back by the minute (one row per minute per person and server,
  counting the repeats), arguments that are too big, not JSON or not an object, a tool that
  is unknown, off, not read only, changed (on the server too) or no longer the approved definition, a key that no
  longer opens, and every call that was made, whether it worked or not. A call
  that never reached the server is `denied`, one that did and failed is `error`.
- **Not a row:** a caller with no sign-in, a server name that is unknown or in no
  workspace the caller holds, a session that is not known yet or not the caller's,
  a session and a workspace that disagree, and a server, tool or session name
  that is too long or not printable characters. With no server there is no
  workspace to write the row in, so the sentence goes back to the caller and
  nothing is kept. `cast mcp describe` and a `--arg` lookup are
  reads, not calls, and leave no row either.

`mcp_calls` holds, per call: the workspace (access), the server's id and name, the tool,
the person, whether it was a person signed in or a token, the session, when, how
long, how many bytes the server answered and how many bytes of arguments went out,
the outcome (`ok`, `error`, `denied`, `limited`, `started`) and, for a refusal or a
failure, a sentence this backend wrote. It holds no argument, no answer and none of
the server's own words: a server's error is kept as "The server answered with an
error" because a server may quote the arguments back. Every stored string is
bounded. Rows are kept 30 days (a billing month and the time an admin takes to
notice a surprise, short enough that the log is not a second store of what people
asked) and pruned every six hours in batches. A team's deletion removes them. The
log is read by workspace and server name, not through the server row, so a removed
server's last 30 days stay readable to the workspace's admins, and a server added
again under its name shows both sets of rows. A call that names no session shows as
"no session". A `started` row whose action died is never closed: it stays `started`
(shown as "Unfinished") until retention removes it.

Only the workspace's admins read it: Settings, Shared MCP servers, "Calls" on a
server in the app, and `cast mcp calls <name>`. A member's call is theirs to make
and not theirs to read back.

## The stand-in: `cast mcp connect`

An agent that speaks MCP and has no shell habit of calling `cast` names the shared
server in its own config, and a small local process answers for it:

```json
{ "mcpServers": { "azure": { "command": "cast", "args": ["mcp", "connect", "azure"] } } }
```

`--team <name|id>` or `--personal` picks the workspace when a name is held by more
than one. It is resolved on the first request that needs it and kept once known,
never at start, so `initialize` is answered whatever state the machine is in and an
unreachable Codecast or a missing sign-in is a tool error like any other. The config holds no key and no token. The process reads this machine's
sign-in when it makes a request, the same stored token the daemon and every `cast`
command use, so a machine signed in later, or a token renewed meanwhile, is picked
up by the next call. The server's own key never leaves the backend.

It is a stdio server speaking newline-delimited JSON-RPC 2.0, and it forwards
through the two routes `cast mcp call` uses, so every rule of the gateway above
applies unchanged and each call is logged the same way:

- `initialize` answers with the tools capability and the protocol revision the
  client asked for, when this knows it (2024-11-05 and 2025-06-18). 2025-03-26
  requires a server to accept JSON-RPC batches, so it is answered with
  2024-11-05, which a client that asks for it also knows. Any other is answered
  with 2025-06-18. A batch is refused whole with -32600.
- `tools/list` asks `describe` for the tools that are on and read only (a tool the
  server does not mark read only is not listed, since a call would be refused), then for the stored
  definition of each, and lists those: the description and schema a person
  approved, not whatever the server says today. A tool whose definition cannot be
  read is still listed, with an open schema. The whole answer comes within 20
  seconds whatever the backend does: each describe waits at most 10 seconds and is
  not retried, and a definition that is not in when the 20 seconds are up is listed
  as its summary with an open schema, the same as one that cannot be read. If even
  the list of tools is late, `tools/list` is a JSON-RPC error saying so.
- `tools/call` posts to `call` and returns the text as the tool's content.
- `ping` answers. Every other method is method-not-found (-32601), including the
  requests a server starts (sampling, elicitation, roots): nothing a shared
  server asks of its client is passed on. A notification, a line with no id, gets
  no reply, and neither does a response from the client, since this starts no
  request of its own. An id that is not a string or a number (null included) is
  refused with -32600 under a null id.

Nothing the gateway or the network does ends the process, which stops only when
its input does. A call the gateway refuses (the tool is off, the minute's limit,
the definition changed) is a tool result with `isError: true` holding the
gateway's sentence. An expired or missing sign-in comes back the same way and
says to run `cast auth` on that machine (the routes answer it as a 401 or as a 200
whose error starts with "Unauthorized", and both are read as that). No network and a backend that is down are
a tool error that says to call again. Only `tools/list` and a malformed request
are JSON-RPC errors, since neither is a tool call.

Standard output carries the protocol and nothing else: the command skips the
usual command log and daemon check that every other `cast` command runs first, and
the binding of a task or plan named in the environment (`CODECAST_TASK_ID`,
`CODECAST_PLAN_ID`), so it posts only what the agent asked and starts nothing
beside it. Everything it says goes to standard error. Requests run at once and each is answered as it
finishes, so a call that takes up to the gateway's deadline never holds back a
ping or a list. When input ends the process waits for the requests still running.

A request is one line of at most 1,000,000 characters (the backend refuses
arguments over 32 KB, so a real one is far smaller). What is past that, up to the
next newline, is dropped as it arrives and never held, and the line is answered
once with -32600 under a null id, so a client that never sends a newline cannot
grow this process without bound.

The call carries the session the agent's own environment names, or the one its
process tree names, and no session when neither does. It never takes the most
recently active session of the folder, which `cast mcp call` falls back to: the
backend accepts any session of the same person, so a guess would log, limit and
scope a call under another of their sessions. The process lives with one agent
session, so a session once found is kept and the lookup is not repeated for each
request of a listing. An agent that keeps its MCP servers through /clear or an
in-app resume keeps this process too, so its later calls stay under the session
the agent was started with: the same person and the same agent process, not a
guess.

### Why the agent config is written by hand

The capability library materializes a kit's files into an agent's config under an
ownership ledger, so it can update and remove what it wrote. A shared server is
not a kit: it has no files, versions or removal to track, and a list of servers
per workspace would be a second place for the registry's facts. So this step
documents the snippet above. A later
change can let the library write that entry once servers are also placed on a
machine.
