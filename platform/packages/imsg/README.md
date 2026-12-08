# @platform/imsg

The library half of [imsg](https://github.com/ashot/imsg) (MIT): everything an
app needs to reach a person's Messages on their Mac, without imsg's CLI, MCP
server or scopes.

- `./messages`: the chat.db archive (chats, messages, search, unread, handles),
  sending through Messages.app, and `MessagesBackend`, the one async surface
  both a local reader and the socket client implement.
- `./messages/fixture`: `buildFixture(dir)` writes a small chat.db in Messages'
  own shape, so every query runs in tests without Full Disk Access
  (point `IMSG_MESSAGES_DIR` at the dir).
- `./service`: `serveMessages` (the side that holds Full Disk Access and
  Automation, run as `imsg serve`) and `connectMessages` / `tryConnect` (the side
  without them), one JSON line each way over `~/.imsg/service.sock`, mode 600.
  A service started with `IMSG_WRITE_TOKEN` (or `writeToken`) answers
  `send`, `react` and `copyAttachment` only to a client presenting that token,
  so every other process of the person can read but not send.
- `./resolve`: what a person means by `<who>` (a chat id, an address, a
  contact's name, a group's name), ambiguous names refused with the choices.
- `./permissions`: the TCC readiness of a bundle for Full Disk Access and
  Automation, read from the OS and never probed (a probe is a prompt).

## Where it comes from

`src/` is `src/mac/` of `~/src/imsg` (and `src/resolve.ts` its `src/cli/resolve.ts`), which stays the home of the imsg CLI that
codecast's computer helper bundles and runs as `imsg serve`. The two copies
speak one wire protocol (`SERVICE_VERSION`), so a change to `src/mac` there is
copied here in the same change, and the reverse.

Codecast is the first consumer: `cast imsg` reads and sends through the service
its computer helper runs, and its daemon watches for new messages through it.
