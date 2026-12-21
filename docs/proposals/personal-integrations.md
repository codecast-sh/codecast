# Personal integrations: mail, iMessage, and codecast's own number

Status: building under plan pl-1174. Decisions sd-5120, sd-5121 and sd-5122 are settled.

## The job

A person runs dozens of agents. Today those agents reach the person's mail and
texts only through two CLIs on one laptop (`whisk`, `imsg`). That has three
consequences:

- A session on a cloud host can't see either one.
- Waiting on a reply means a local poll loop.
- Nothing in codecast knows the data exists.

The person, in turn, reaches their agents only through the app. Codecast has
no way to text them when an agent is blocked, and no way for them to text back.

Three integrations close this:

1. **Codecast's own number** (Linq iMessage line). The person texts codecast,
   and codecast texts the person. The number is a front door to their agents
   and a channel for asks that need them.
2. **The person's mail** (through Whisk). Every session can read and draft it,
   on any machine. New mail is an event that wakes work.
3. **The person's own iMessage** (through their Mac). This works the same way
   as mail, relayed by the daemon that already runs there.

Calendar, contacts and voice follow once these are in place (phase 4).

## What exists today

| Piece | Where | State |
|---|---|---|
| Whisk app-token connect, sealed token, mail + calendar tools for the hosted assistant | `convex/whisk.ts`, `convex/lib/whisk.ts`, `platform/packages/assistant` | Built. Behind `WHISK_CONNECT_OPEN`. Only the hosted assistant uses it |
| Whisk Gmail engine: Pub/Sub push, sealed Google tokens, `gmail.modify` | `~/src/mail` | Production. Google verification is shared across Whisk and codecast (`lib/apps.ts:10`) |
| `whisk subscribe` | `~/src/platform/packages/cli-kit/src/subscribe.ts` | A local `cast trigger` with a precheck that polls every 5 min. Only runs on one machine |
| Linq adapter: chats, typing, tapbacks, media, contact card, groups, link-free opener, stranger handling, pairing codes | Averil `packages/server/src/gateway/adapters/linq.ts`, `gateway/inbound.ts`, `gateway/pairing.ts` | Production on Postgres/Hono. Not portable as code. The logic and quirks carry over |
| Linq HMAC verification and missed-webhook reconciler | Union `outreach/backend/src/middleware/webhookAuth.ts`, `jobs/reconcileLinqEvents.ts` | Production |
| iMessage core: chat.db reader, AppleScript send, tapbacks, scopes, unix-socket service | `~/src/imsg` (MIT, ours) | Production inside Averil.app |
| Mac relay: poll chat.db every 1 s, POST rows, SSE stream for sends | Averil `tools/imsg/src/bridge.ts` | Production. Relays the whole archive. Sends as the person with no approval by default |
| Signed macOS helper holding TCC grants | `packages/cli/src/computer/helperApp.ts` (`sh.codecast.computer`) | Built (Accessibility, Screen Recording) |
| Approval for consequential actions | `session_decisions` / `askCore`, `components/consequential` | Built |
| Inbound message channels | Slack only (`lib/slackHttp.ts`) | No SMS, iMessage or email channel |

## Design

### 1. Codecast's number

**One new line on Union's existing Linq partner account** (decision sd-5120).
Numbers are assigned by a Linq rep and can't be bought through the API
(`/v3/phone_numbers` lists and updates; there is no purchase endpoint). Union's
account held two lines, both used by Union's outreach. Codecast's line is
+1 650 792 7134 (Linq id 40185a1d-7ca0-4591-bf17-4ea9481cb9cf). Sharing an
account sets two rules:

- **Every send pins `from` to codecast's line.** Linq's advice is to leave
  `from` out so it can load-balance. On a shared account that would let
  codecast texts go out from Union's lines.
- **The webhook subscription is filtered to codecast's line** (`phone_numbers`
  on `POST /v3/webhook-subscriptions`), with its own target URL and signing
  secret. Codecast never receives Union's events. The subscription
  (c2658e71-de5a-41b5-a308-a2f56f2badc0) posts to
  `https://convex.codecast.sh/http/linq/webhook`; its secret is the vault's
  `codecast-linq-webhook-secret` and prod Convex's `LINQ_WEBHOOK_SECRET`.

Public URLs for HTTP routes outside `/cli/*` and `/api/webhooks/*` go through
the backend's own `/http/` prefix: the proxy in front of prod
(`infra/convex-host/Caddyfile`) sends only those prefixes to HTTP actions, so
`https://convex.codecast.sh/linq/webhook` answers 404.

**The number belongs to the person, never to strangers.** Linq forbids cold
outreach and flags a line that opens around 50 new conversations a day. Codecast
never texts a number first. Every chat starts with the person texting in, after
they pair the number in the app.

**Pairing.** In Settings > Phone, the person enters their number and texts the
6-digit code the screen shows to codecast's number. That proves the person
controls the phone and opens the chat inbound-first, which is the Linq rule.
The pairing is a new row on the `users` side:
`phone_links {user_id, handle (E.164), linq_chat_id, verified_at, opted_out_at}`.

A text from a number with no pairing gets one fixed reply with a sign-in link,
and wakes nothing (Averil's `strangers.ts` behaviour).

**Agents texting people** (added 2026-12-16). Any session can text a person
who paired a phone: its own person (`cast text me`) or a teammate on one of
the sender's teams (`cast text @handle`, matched like a chat mention, never by
display name). Each text opens with whose agent sent it and the session's
title, because one number carries every agent. A teammate can turn off
"Teammates' agents" in Settings > Phone; a person gets at most 20 agent texts
an hour, 6 from one teammate's agents (`channels/textRail.ts`).

**A reply goes back to what texted.** An inbound text is routed, in order:
STOP/START/HELP, a pairing code, a reply to an agent's text or a
blocked-session text, which is queued into that session (status
`delivered_to_session`), then a bare number answering a decision. A reply is
an iMessage reply to that text, or any text while that text is under 30
minutes old with nothing else said or asked (a decision text) in between. A
thread never outlives those 30 minutes, however often the person replies, so a
teammate's later texts reach their own agent and never stay in the sender's
session; the agent texts again to keep talking.
Everything else goes to the personal anchor as before (`replyTarget` in
`channels/linqInbound.ts`). The note the receiving session reads and the
transcript's "by text" row share one format, `shared/contracts/textArrival.ts`.

**What a text does.**

- *Inbound.* The text becomes a user message in the person's **personal
  anchor**, which is the standing session that answers for them.
  - The anchor routes it through its general tools: it answers, sends to a
    session (`cast send`), starts work, or answers an open decision.
  - We don't build a text-specific router. The anchor already has the context
    and tools. Per the prompt rules, it only needs to be told that the message
    came by text and that replies go back by text.
  - Replying to a codecast text is threaded with `reply_to`. If the text being
    replied to was a decision card, the anchor gets the decision id with the
    message.
- *Outbound.* A new delivery rail beside push in `notifications.ts` and
  `pushRouter.ts`, for the kinds the person turns on. The default is
  **decisions and blockers only**: a `cast decide` card, a session going
  `blocked`, and a deploy that failed. The rail obeys the same rule as push: it
  holds while the desktop is active.
  - A decision text carries the question and the numbered options. Replying
    "2" answers it.
  - Anything longer than one screen becomes a link to a native screen.
  - Links never go in the first message of a chat (Linq error 1005, the
    Averil opener fix).
- *Compliance.* STOP/START/HELP are handled before the anchor sees anything.
  Opt-out is recorded on `phone_links`. A reply ratio and a daily cap per line
  are tracked against Linq's guidance (7k a day per line; slow down on
  `NEEDS_ATTENTION`, pause on `DELIVERY_LIMITED`, both read from
  `phone_number.status_updated`).

**Plumbing (Convex).**

- `POST /linq/webhook` in `http.ts`. It verifies HMAC-SHA256 over
  `{timestamp}.{body}` from `X-Webhook-Signature` and `X-Webhook-Timestamp`,
  and rejects anything older than 5 minutes. This follows the Union middleware.
  Averil's secret-in-URL scheme isn't used.
  - Events are deduped on the Linq message id into a `channel_messages` table.
- `channels/linq.ts` holds the adapter: send, typing, reactions, contact card,
  attachments. It's ported from Averil as logic, not code.
- A reconciler cron runs every 10 min. It pages `listChats` and `listMessages`
  since a cursor and replays anything the webhook missed (Union's
  `reconcileLinqEvents`).
- Secrets: `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET` on prod Convex. The line's
  number is a config row, not an env var, so a second line needs no deploy.

**Group chats** (phase 4). The person adds codecast to a group with teammates.
Codecast answers there only when addressed, the way Averil does
(`linq.ts:535`). It's left out of v1.

### 2. The person's mail, first class

Whisk stays the engine. It holds the Google verification, the sealed Google
tokens and the Pub/Sub sync. Codecast never touches a Google token.

- **Open the connect.** Flip `WHISK_CONNECT_OPEN` once the Google project's
  user cap allows it. Settings > Integrations > Mail already exists
  (`useLaneMail.ts`).
- **Every session gets mail, server-side.** Today only the hosted assistant
  uses the Whisk token.
  - `cast mail …`: a thin verb set (`ls`, `search`, `read`, `draft`, `send`,
    `reply`, `archive`) served by `/cli/mail/*` routes. The routes call Whisk
    with the person's sealed app token.
  - The result: a session on a cloud host, or on someone else's machine the
    person owns, works the same as one on the laptop.
  - The `whisk` CLI keeps working. `cast mail` is the path that needs no local
    login.
- **Mail is an event.** Whisk already gets Gmail push.
  - Add one outbound webhook from Whisk to codecast, `POST /whisk/events`
    (public URL `https://convex.codecast.sh/http/whisk/events`, Whisk's
    `CODECAST_EVENTS_URL`), signed with the app secret. It fires for new incoming mail on connected
    accounts.
  - Codecast turns that into `cast trigger --on mail` (filters: `from:`,
    `thread:`, `lane:`). `whisk subscribe` then becomes a server trigger with
    no precheck poll.
  - The local precheck path stays as a fallback for older clients.
- **Sending is the person's.** `cast mail send` and `reply` go through the
  consequential confirm flow unless the person asked for that send in the same
  thread.
  - The agent states which message it's acting on. The decision card shows
    the recipients and the body.
  - Drafts need no confirm.
  - This replaces today's prose rule ("make sure they asked").

### 3. The person's own iMessage

- **The daemon is the relay.** It replaces Averil.app and the `imsg` binary
  borrowed from inside it.
  - `~/src/imsg` is ours (MIT) and already exports `./messages`, `./service`
    and `./permissions`. It becomes a vendored `@platform/imsg` package.
  - The Full Disk Access and Automation grants go on the existing signed helper
    `sh.codecast.computer`. It already holds Accessibility and Screen Recording.
    The helper runs `imsg serve` as its child, which inherits the grants, on
    `~/.imsg/service.sock`. This is the same trick Averil uses.
  - imsg (about 189 MB) ships in neither the CLI nor the helper. Each CLI
    release signs it once and publishes it to R2 at
    `https://dl.codecast.sh/imsg/<sha256>/imsg`, and bakes that sha256 into the
    CLI. `cast imsg enable` downloads it and checks the hash. The helper spawns
    only that downloaded imsg, and only after it passes the designated
    requirement `anchor apple generic and identifier "sh.codecast.imsg" and
    certificate leaf[subject.OU] = "WRG9THCK9Q"`.
  - Setup is one more row on https://codecast.sh/setup/computer.
  - The spike (`personal-integrations-imsg-spike.md`) confirmed the grants
    carry across helper updates: the helper's designated requirement is its
    bundle id plus the Developer ID team, with no binary hash. The helper is
    launched disclaimed, so it is its own responsible process and `imsg serve`
    started from it inherits its grants.
  - Messages is an explicit opt-in on each Mac. Once on, `~/.imsg/service.sock`
    lets any process of that user read all messages, and Full Disk Access has
    to be turned on by hand in System Settings.
- **Relay less than Averil does.** Nothing is mirrored to the server by
  default. Reads are live calls from a session to the daemon on the person's
  Mac:
  - The session runs `cast imsg read <who>`.
  - The call is routed to the Mac, the same way `cast computer` remote calls
    are routed (`remoteGrant.ts`).
  - The result comes back.
- **Events without a mirror.** The daemon watches chat.db (1 s watermark, as
  `bridge.ts` does). It posts only an event envelope (chat id, sender handle,
  timestamp, no body) to `cast trigger --on imessage`, filtered by `from:` or
  `chat:`. The woken session reads the body live.
- **Sending** goes through the same confirm as mail. Codecast's own Linq chat
  with the person is excluded from the relay, so the two never echo.

### 4. Privacy: who can see a session that read your texts

This is the hard part. A tool result is part of the transcript, and transcripts
are visible to the team by default. Memory records a personal anchor running in
a team-shared repo whose decisions and transcript reached colleagues. Reading a
person's texts or mail inside a team-visible session would publish them.

The rule (decision sd-5121), implemented as `personalDataAccess` in
`convex/lib/personalData.ts`:

- Personal tools (`cast mail`, `cast imsg`, inbound texts) run only in a
  session that is private to the person who owns the data.
- A team-visible session that calls one is told to fork a private session for
  that step. The general fork path does this; no new mechanism is needed.
- Ownership is checked against the data owner, not the caller. An agent that
  works for Samvit can never read Ashot's mail.

The rule applies per session through `patchConversationVisibility`, so linked
work items get the right workspace key.

Besides team visibility, the check refuses a share link, a public profile pin,
a co-owner, and a team that owns the session. A personal anchor takes its
privacy from its project path, so the Phone settings screen checks the
anchor's conversation, and offers to make it private when it isn't.

### 5. Phones

The phone app gets native screens, per the UI rules. It never opens a web
page:

- Settings > Phone (pair, unpair, which kinds text you).
- Mail and Messages rows in Integrations.
- A text-answered decision shows as answered in the decision queue.

## Phases

```
P0  phone_links + channel_messages tables, privacy rule for personal tools
P1  Linq line: webhook + HMAC, pairing, inbound to anchor, decision/blocker texts, STOP, reconciler
P2  Mail: cast mail verbs server-side, Whisk -> codecast event webhook, --on mail triggers, send confirm
P3  iMessage: @platform/imsg, helper FDA grant, daemon live reads, --on imessage events, send confirm
P4  Calendar events as triggers, contacts lookup, Linq group chats, Linq voice (call codecast's number -> a call with your anchor)
```

P1 and P2 are independent and can run in parallel. P3 depends on the helper
grant check. P0 lands first, because every later phase obeys the privacy rule.

## Outside dependencies

- **A third line on Union's Linq account** (ct-105994). A person asks the
  Linq rep. The account key is Union's `sec-272`.
- **Google user cap** for opening Whisk connect to the public (CASA). Already
  tracked in `codecast-for-everyone.md`.
- **A Whisk change** (the event webhook) in `~/src/mail`.
