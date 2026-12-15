# Shared MCP servers: one server and one key for every machine

A workspace's admins register a remote MCP server once. Its key is kept by the
backend, in an entry of the Vault that only the registry can touch, and is used
only to call the server. Every member's sessions then reach the
server through codecast, and no machine, session or log ever holds the key.

This is built in three pieces, each its own change. The registry (the part
built so far) holds the servers, their keys and their tools. The gateway runs a
call for a session and logs every one. The local stand-in lets an agent's own
config point at a shared server by name.

## Scope of the first step

- Remote servers only: https, MCP streamable HTTP transport, called from the
  backend (the Convex deployment, codecast.sh or self-hosted).
- Tools only, and only tools a person turned on. Resources, prompts and requests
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
`cast mcp ls | tools | add | key set | refresh | enable | disable | rm` (see
`cast mcp --help`).

## What the next pieces plug into

The gateway adds a call-log table and a `tools/call` action beside the registry's
functions, and uses these: `mcp_servers` by `(workspace, name)`, `mcp_server_tools`
by `(server_id, name)` where `enabled`, serving the stored definition and calling a
tool only while the hash of that definition equals `approved_hash` (it never serves
what the server says now, only what a person approved), scrubbing what a call
returns the way a listing is scrubbed, `keyFor` for the endpoint and header, and
`McpSession.request` in `lib/mcpHttpClient.ts` for the call, which already
applies the guard on every request. The local stand-in only forwards `tools/list`
and `tools/call` over the daemon's connection to those.
