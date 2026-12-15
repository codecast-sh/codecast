# Shared MCP servers: one server and one key for every machine

A workspace's admins register a remote MCP server once. Its key lives in the
Vault and is used only by the backend. Every member's sessions then reach the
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

Two tables (`mcpServersSchema.ts`):

- `mcp_servers`: `workspace` (access: `team:<id>` or `user:<id>`, one equality
  against a key the viewer holds), `team_id` (routing), `short_id` (`mcp-N`),
  `name` (unique in a workspace), `url`, `key_secret_id` (a Vault entry), the
  header and scheme the key travels in, and the last refresh (when, by whom, why
  it failed).
- `mcp_server_tools`: one row per listed tool, with `enabled`, who turned it on
  and when, the schema as JSON text and the server's `read_only_hint`.

The gateway reads a server by `(workspace, name)`, a tool by `(server, name)`
with `enabled`, and the key through `keyFor` in `mcpServers.ts`.

## Who may do what

| | Member | Admin of the workspace |
|---|---|---|
| See a server, its host and its tools | yes | yes |
| See the full address | no | yes |
| Add or remove a server, set its key, refresh, turn tools on or off | no | yes |

A personal server is its owner's alone. A person outside the team sees nothing:
a server in another workspace is "not found", not "forbidden".

## The key

`cast mcp key set <name>` reads the key from a hidden prompt or stdin. The
backend stores it as a Vault entry of its own, named after the server
(`mcp-N-key`), **Ask first from the moment it exists**. That has two effects:
no agent reads it without a person's approval for that session, and the redaction
list the daemon fetches never carries it. The registry never lets a caller point a server at an existing
Vault entry, because that would let an admin's agent send any key in the Vault to
an address it chose.

The backend decrypts the key inside the action that calls the server, builds
one header from it (`Authorization: Bearer <key>` by default, any other
non-reserved header, or none) and drops it when the call ends. A key must be one
line of plain ASCII, so it cannot split a header. What the registry returns, logs
or stores:

- no function returns the key, its ciphertext or a fingerprint of it;
- an error is a sentence the client wrote (a status, a host), never a response
  body, and a message the server wrote (a JSON-RPC error) is scrubbed of the key,
  the header value and the address before it is kept or shown;
- nothing in the module logs.

A person signed in to the app can still reveal the entry on the Vault page, as
for any team key. That is recorded in the entry's events.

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
`tools/list` (following the cursor), then ends the session. The listing is the
server's claim, so it is bounded and re-shaped (`normalizeTools`): at most 200
tools, text cut, a schema over 16,000 characters replaced by a bare object schema.

- A tool starts **off**. Only a person's `enable` turns it on, one tool at a time:
  there is no turn-everything-on. `disable --all` exists.
- `readOnlyHint` is stored and shown as "server says read only". It decides nothing.
- A refresh keeps the flag of every tool still listed, deletes the row of a tool
  the server no longer lists, and inserts a new tool off. A tool that disappears
  and comes back starts off again.

## Managing servers

`cast mcp ls | tools | add | key set | refresh | enable | disable | rm` (see
`cast mcp --help`). A web settings page is not built yet.

## What the next pieces plug into

The gateway adds a call-log table and a `tools/call` action beside the registry's
functions, and uses these: `mcp_servers` by `(workspace, name)`, `mcp_server_tools`
by `(server_id, name)` where `enabled`, `keyFor` for the endpoint and header, and
`McpSession.request` in `lib/mcpHttpClient.ts` for the call, which already
applies the guard on every request. The local stand-in only forwards `tools/list`
and `tools/call` over the daemon's connection to those.
