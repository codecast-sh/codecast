# Vault: the team's passwords, keys and sign-ins, for people and agents

Status: built in two rounds (plan pl-941). The first round shipped the
Vault page, the CLI, requests, redaction, saved sign-ins and the `[vault]`
project map; the second added Ask first, previous values, `vault://`
references, the composer catch and health. "Open edges" at the end lists what
is known to be missing.

## Naming

The product is **Vault**: the web page at `/vault`, the CLI `cast vault`, one
item in it a **secret**. Code uses the `secrets` namespace (`secrets` table,
`convex/secrets.ts`, `cli/src/secrets/`), because the Files surface keeps its
older internal `vault_*` names (`vault_notes`, `lib/vault`, the daemon's vault
routes). The Files CLI moves to `cast files`; `cast vault` with a Files verb
(`open`, `search`, `mirror`, a directory path) names the new command instead of
failing silently. `/vault?f=…` and `/vault?graph…` deep links, already written
into notes and transcripts, still land on Files; the bare `/vault` is the Vault.

## Principles

Infisical (project secrets injected at run time, versions, access requests,
audit) and 1Password (items with fields, `op://` references, Watchtower,
sign in once and autofill) both start from a person handling a secret. Vault
starts from who actually consumes a credential here: an agent, inside a
transcript, sent to a model provider. That changes what "best" means.

1. **A value should never enter a model's context.** Whatever a command
   prints, the model reads and the transcript records. So the default way to
   use a secret is to have it substituted where it is needed, never printed:
   `cast vault run` puts values into a child process's env; references
   (`vault://name` in a `.env` or `[vault]` in workspace.toml) let a repo
   name its secrets without holding them; saved sign-ins load into the
   browser without passing through the agent. `get` exists for pipes and
   `$(…)`, and a bare `get` into the agent's own output is the one thing the
   guidance forbids. Redaction is the second line of defence, not the first.
2. **Ask through the right channel, at the moment of need.** Agents find out
   they need a credential halfway through a task. The request card puts a
   masked field in front of the person in the conversation and the inbox,
   then wakes the agent. A secret pasted into the composer is caught on send
   and offered as "Save to Vault" instead, so the habit people already have
   becomes the right one.
3. **Use is shared, risk is gated.** Every agent in the team can use a team
   secret without ceremony; that is the job. A secret marked **Ask first**
   (production database, live payment keys) needs a person's approval per
   session before any agent reads it: the read becomes a decision card
   ("jx7… wants live-stripe for: refund order 123", Approve for this session
   / Deny), and the approval is the audit record. A few crown jewels are
   also restricted to the groups and people who may use them (Access); the
   rest stay open to the team, which is the default.
4. **Every read is attributable.** Each read names its machine and the
   session or trigger it came from, when there is one, so "which agent used
   the prod key last Tuesday" is one click, and an agent's use of a secret
   shows up in its transcript as a card with the name, never the value.
5. **Nothing silently rots.** Rotation keeps the previous value for 7 days
   with one-click restore (a rotation that breaks prod is undone in seconds).
   The list carries health in structure, the way Watchtower does: never
   used, unused for 90 days, sign-in expiring or expired, Ask first. No
   score, no prose.
6. **Fewer concepts than either inspiration.** No vault-within-vault, no
   environments, no folders: a team has one Vault, personal secrets are a
   scope, names carry environment (`stripe-test`, `stripe-live`), and a
   repo's `[vault]` map says which names it uses. Every concept added has to
   remove more friction than it costs to learn.

## The job

A team's agents keep hitting the same wall: the work needs a credential (a
Stripe test key, the staging admin password, a signed-in Vercel dashboard)
and the agent has none. Today a person pastes the value into chat, where it
lands in a synced transcript, or exports it in one terminal, where no other
agent on any other machine can see it. Vault fixes that with one place the
whole team fills once and every agent reads from, on any machine, without a
value ever entering a transcript.

Four jobs, in the order people meet them:

1. **An agent needs a credential it does not have.** It asks with
   `cast vault request`. The person gets a card with a masked field, right
   in the conversation and in the inbox. They paste the value there, never in
   chat; the session wakes and continues.
2. **A person shares a credential with the team.** Web: Vault page, Add.
   CLI: `cast vault add`. One name, the value, optionally the env var it
   belongs in and the sites it is for.
3. **An agent uses a credential.** `cast vault run -- <cmd>` injects keys as
   env vars for one process; `cast vault get` prints one value for a pipe;
   `cast vault otp` prints the current 2FA code; `cast browser open` signs
   in by itself where the team saved a sign-in.
4. **A person signs in to a site once, for every agent.** "Save sign-in" takes
   the cookies of a site the person is already signed in to (their own Chrome,
   or the agent browser they just signed in through) and stores them as a
   team sign-in. Any agent's browser on any machine, cloud hosts included,
   starts signed in. Each use writes the refreshed cookies back, so the
   sign-in stays alive; when it does expire, a stored password and 2FA seed
   let the agent sign in again, and only when that fails does a person get a
   "Sign in again" card.

## What a secret is

One row per secret in `secrets`:

| field | meaning |
|---|---|
| `name` | slug, unique per workspace (`stripe-test`, `github-bot`). What agents type. Never id-shaped (`sec-5`, 32 letters and digits), since a lookup reads those as ids. |
| `kind` | `key` (one value), `login` (username, password, optional TOTP seed), `signin` (saved browser session for one site), `file` (multi-line: a .env, a service-account JSON, an SSH key) |
| `env` | env var names the value maps to (`STRIPE_SECRET_KEY`); a login maps `username`/`password` to two. Never a variable that makes a shell, loader, interpreter or build tool load code, trust a certificate or route its traffic (`PATH`, `LD_*`, `DYLD_*`, `BASH_ENV`, `NODE_OPTIONS`, `PYTHON*`, `GIT_SSH_COMMAND`, `CC`, `TMPDIR`, `XDG_*`, any `*_PROXY`, `*_CA_*`, `*_BUNDLE`, `*WRAPPER`, `*FLAGS`, `*OPTS`, `*OPTIONS`, `*CONFIG`, `*HOME` or `*DIRS` word, `CARGO_*` but a token, and the rest in `envNameProblem`), named or derived from the name: a team secret fills its teammates' process env. The rule is a blocklist of known names and families, so a tool variable outside them still passes until it is added |
| `sites` | hostnames it is for; `signin` and `login` use them to match a browser navigation |
| `sites_by_token` | a sign-in whose sites or cookies an api token set with no person vouching: whose token (see Saved sign-ins) |
| `note` | what it is for, plain text, not secret |
| `workspace` | ACCESS: `team:<id>` or `user:<id>` via `computeWorkspaceKey`; personal is a real value |
| `value_id` | the current value's `secret_values` row (below); never returned by a query |
| `status` | `ready` or `requested` (a request with no value yet) |
| `fingerprint` | first 4 and last 4 of a key, so a person can tell which one is stored without revealing it |
| `ask_first` | an agent's read needs a person's approval, once per session (see Ask first) |
| `touch_id` | revealing it, approving an Ask first read of it and turning either guard off take a passkey (see Passkeys); independent of `ask_first` |
| `has_otp`, `version_count` | stored when the value is written, so metadata never decrypts: whether a login holds a 2FA seed, and how many previous values `secret_versions` keeps |
| `value_updated_at` | when the value last changed (create, rotate, fill, refresh, restore): the version a sign-in's write-back names, always past the one it replaces, so two writes in one millisecond still differ. `updated_at` also moves on a metadata edit and is for display |
| bookkeeping | `created_by`, `updated_by`, `updated_at`, `rotated_at`, `short_id` (`sec-N`); a request's first asker in `requested_by` and `requested_from_conversation`, every later asking session in `also_requested_from` |

`secret_events` is the audit trail (`SECRET_EVENT_KINDS` in
`shared/contracts/secrets.ts`): created, updated, rotated, revealed (web),
read by an agent (with the session), injected, signed_in, refreshed,
requested, fulfilled, deleted, ask_first_on and ask_first_off,
approval_requested, approved, denied and withdrawn (each with its decision;
withdrawn is the asking session taking its question back), restored,
and redaction_sync (a value's first copy to a user through the redaction
feed, once per secret, user and value; a refetch of a value already sent
records nothing, so the activity window keeps the approvals and reads). Events carry the secret's short id, so `events` still answers after a
delete. The detail panel and `cast vault show` read it.

A read's event says where it came from (`lib/vaultTrail.ts`). The CLI names the
session of its own process, from its environment or the command line of the
agent above it, and none when neither has one (`secrets/vaultSession.ts`). It
sends its machine and, under a trigger's precheck, the trigger (`tr-N`) as
headers; a token bound to a machine names that machine whatever the header says,
and a trigger counts only when it is the caller's own. A read naming an id
one of the caller's sessions held earlier (`left_session_ids`; a switch to another
agent gives a session a new id) is written under that session, though Ask first
takes only the id it holds now. One naming a session the server does not know, or
an id several sessions used, is marked `unknown_session`. The staff setting
`systemConfig.setVaultUnknownSession` decides what else happens to it: `mark`,
the default, lets it through; `refuse`, followed by any triggers and device ids
to spare, returns nothing. The spared list goes by what the caller says, so it
is a convenience and no lock, and a read that names no session is not refused by
this rule. `cast vault show` prints all of it; the web panel shows no machine yet.

Four more tables hang off a secret, and a delete removes all four:

- `secret_values`: every ciphertext the secret holds, current or kept (AES-GCM
  of the JSON payload), one row each. The secret row and its versions point at
  it by id, so the list, `show` and `versions` never load a value: a value
  runs to 512 KB, and 30 of them inline would pass Convex's 16 MiB read cap
  for one function. Only the value paths read it, by id, a few per query.
  Rows written before the split carry an inline `value_enc` until
  `secrets:moveValuesOut` moves it.
- `secret_versions`: the value a rotate, a fill or a restore replaced, with
  its fingerprint, who replaced it and when, for 7 days
  (`SECRET_VERSION_TTL_MS`). A cron purges expired rows every 6 hours, with
  their values. A sign-in refresh keeps none.
- `secret_approvals`: one row per secret and conversation, `pending`,
  `approved` or `denied`, with the decision that settles it.
- `secret_uses`: how often agents read the secret, last when and from which
  session, counted from the read events a few seconds after a read. It is apart
  from the secret's row because every read loads that row, and a count written
  there failed the reads beside it on write conflicts. A secret not read since
  the counters moved still shows the ones on its own row.

### Entries a registry owns

A secret with `managed_by` set (today only the key of a shared MCP server,
[shared-mcp-servers.md](shared-mcp-servers.md)) is not the Vault's to show or
change. `findSecret` and `rowsFor` skip it, so no read, reveal, rotate, delete,
Ask first switch or approval reaches it, for a member or an admin, and it is in
neither the Vault list nor the redaction feed. Its registry writes the value and
deletes the row, and holds it to this section's Ask first rule: an api token fills
a missing value and never replaces or deletes a held one. New Vault entry points resolve secrets through those two and
inherit this.

## Encryption and where values travel

- At rest: sealed by `lib/sealed.ts` for one workspace, table, row and field, so
  a ciphertext copied to another place does not open. Vault values, shared MCP
  server keys, mod secrets, pasted-token connections with their endpoints, Kaneo
  webhook secrets, and the Slack, GitHub and OAuth tokens all go through it, and
  `lib/sealedPlaces.ts` names every place. A Slack or GitHub token also travels
  between functions sealed and is opened where the request is made.
- `VAULT_KEY_SOURCE` says what a new value is sealed under. Reads take every
  format whatever it says, and a value it does not know stops every write.

  | Setting | New values | For |
  |---|---|---|
  | `kms` | A data key per workspace, which only AWS KMS can unwrap. The backend holds no key that opens a value. | codecast.sh, once moved |
  | `env` | A key derived from `CONNECTION_SECRETS_KEY` | a deployment without AWS |
  | unset | The format before this one: AES-GCM under `CONNECTION_SECRETS_KEY` bound to the workspace alone, and Slack and GitHub tokens as they are | until it is switched |

- Under `kms`, each value carries its own wrapped data key, so opening one needs
  no other row. `data_keys` keeps the key the next write of a workspace uses.
  Each question to KMS names the workspace as its encryption context, so a data
  key opens only for the workspace it was made for and CloudTrail records which.
  An unwrapped key lives in the memory of the one action that asked: the runtime
  starts each action with fresh module state (checked on the backend revision
  codecast.sh runs, 2026-12-29). Only actions can do this. Queries and mutations
  have no network, and the runtime refuses them RSA encryption.
- KMS away or refusing: a write stores nothing and a read opens nothing, each
  with a sentence that says so. Nothing falls back to a local key, and a value is
  never reported damaged because KMS did not answer. An OAuth refresh asks for its
  key before it spends the old token. A GitHub sign-in goes on without storing a
  token.
- Queries return metadata only. Values leave the backend three
  ways, each writing an event first: `reveal` (a signed-in person, for one
  secret; a passkey for an Ask first one), `cliRead` (an api token, for one or more secrets, naming the
  session) and the daemon's redaction feed (an api token), which
  `redactionPlan` plans as references, writing a `redaction_sync` the first
  time each value reaches each user (not a use), and `redactionPart` opens a
  part at a time, asking again for each batch whether the user still holds it.
  The feed answers in salted digests, never in values (next point but one).
- Values never sync into the web store, IndexedDB, or a transcript. The web
  reveals into component state for the copy or the eye toggle and drops it.
- The daemon pulls digests of the values its user can read (version gated,
  memory only) into known-value redaction, so a value echoed by a command or
  pasted by a person is `[redacted:known:<NAME>]` before any transcript syncs.
  `/cli/vault/redaction-digests` sends, under a salt made for that reply, a
  length, two rolling hashes and a SHA-256 tag for each form of each value
  (`shared/contracts/valueDigest.ts`), and the daemon slides them over a text
  (`cli/src/digestMatcher.ts`). A value under 16 characters is hashed whole, so
  no part of it can be tried alone. One HTTP reply carries at most 20 MiB, so the
  daemon asks for the list in pages (`pages: true`, `lib/redactionPages.ts`).
  Each page is a reply of its own: its own salt, and its own look at what the
  user may hold, and it opens only its own part of the list. Pages go out in
  an order no change moves (entry id, then value id) and each names the place
  the next one continues from, so a change between two pages drops no other
  value and never makes the daemon begin again. It uses none until it has all,
  under the first page's version, so its next poll picks the change up. The
  reply's `Server-Timing` header says how long each step took, in counts and
  milliseconds only. A daemon from before the digests still asks
  `/cli/vault/redaction-values` for the values themselves; set
  `VAULT_VALUES_FEED=off` on the backend once no such daemon is left, and that
  route refuses (never with 404, which a daemon reads as "no Vault"). Each value is matched as written, JSON-escaped, base64 and
  base64url encoded at every byte offset (a Basic auth header carries
  `user:pass`), and percent-encoded (a URL's userinfo). The same matcher reads
  every file a wip snapshot push would upload, and holds the push back while
  one holds a known value. A file goes in whole, up to `SECRET_REDACTION_MAX`
  (8192) characters, and its secrets go in by themselves
  (`shared/contracts/filePieces.ts`). People store documents as files too, so a
  part of one counts only when something says it is a credential: a credential's
  name on it (dotenv, INI, YAML, JSON, a quoted value in code), a credential's
  label above it (`Recovery codes:`), a key block or a .netrc entry around it, a
  url's `user:password@`, or its own shape (a generated token, a card number, a
  recovery phrase). A file of three lines or fewer is taken to be the
  credential. Prose, code, paths, setting names and record ids stay readable. So
  a passphrase of ordinary words in a longer file that never says what it is, is
  not matched by itself: store it as a key or a login. Every line of a
  multi-line key goes in. A key that is only
  an IP address is no secret, nor is an email or a host's name in a sign-in's storage. A key or a piece longer than 8192 goes in as
  consecutive 64-character chunks, so printed whole it is redacted chunk by
  chunk. A key needs at least `SECRET_REDACTION_MIN` (6) characters,
  the matcher's floor for a Vault value; `validatePayload` refuses a shorter
  one. A sign-in
  goes in as its session cookies and its localStorage tokens (each long value,
  and each long string inside one that is JSON), since a single-page app keeps
  its session there. The values
  a rotate kept go in too while they are restorable, since a key rotated away
  after a leak still sits in logs and files; their expiry moves the version.
  An Ask first value goes in once it has reached the user's agents (an
  approval for one of their sessions, a read, a copy already in their daemon;
  never their own reveal on screen, since the feed's token is the agent's too)
  and stays until a new value, kept values included: a lapsed approval, an
  ended session or a switch to Ask first after a leak leaves the value in
  their agents' output, which must stay redacted. A user it never reached is
  not sent it, since the daemon and its agents share one token. An approval,
  a first reveal and switching Ask first either way move the redaction
  version.

## Signing people in

A signed-in client holds two things: a token that says who it is, good for a
year, and a refresh token that gets it the next one.

**The token.** `@convex-dev/auth` signs with `JWT_PRIVATE_KEY`, which is a
setting and so sits in the database. With `SIGN_IN_KEY_SOURCE=kms` a KMS key
signs instead (`lib/signInTokens.ts`): the library's mutation makes the session,
and the `signIn` action has the token signed, checks it against the published
key and answers. These tokens have an issuer of their own,
`<site>/sign-in`, with its key set (`SIGN_IN_JWKS`) at
`/.well-known/sign-in-keys.json`. One set for both keys does not work: the
library's tokens name no key, and the backend refuses such a token as soon as
the set holds two. So `auth.config.ts` lists both issuers, and tokens from
before stay good until the old set is emptied. A value of `SIGN_IN_KEY_SOURCE`
other than `kms` refuses to sign anybody in, so a typo does not go back to the
old key. Unset, the library signs as it always did.

**The refresh token.** The library's is two row ids. Each one handed out now
ends in a random third part, and only its hash is stored (`refresh_secrets`,
`lib/refreshSecrets.ts`). A token without that part is from before. It is taken
only for a row without a hash, and only until its session has used a new one,
plus two minutes for its other tabs. "Used" and not "handed out", because an
answer can be lost on the way, and then the client still has only the old one.
`SIGN_IN_OLD_REFRESH_TOKENS=refuse` takes none. A refused token ends no session.

**When the key service does not answer**, whoever is signed in stays signed in. A
refresh answers nothing, which clients treat as a lost connection: they keep what
they have and ask again. A sign-in says that signing in is unavailable for the
moment. A password reset, email verification or registration
can finish before signing fails. The form confirms the change and directs the
person to sign in with their password once signing works again.

**Calls.** Each issued sign-in or refresh token takes one `Sign` call. Rejected
credentials, redirects and code requests take none. Nothing asks first whether
signing works: only `keyServiceCheck` does, with a token nobody can use. Every open window
refreshes when it connects again, so a restart of the backend asks for one
per window at once.

## The GitHub App's key

Every installation token is bought from GitHub with a JWT the App signs. With
`GITHUB_APP_KEY_SOURCE=kms` a KMS key signs it (`lib/githubAppToken.ts`), and
`GITHUB_APP_PRIVATE_KEY` is not read. Any other value makes no token at all, so a typo
does not go back to the old key.

GitHub makes the pair and hands the private half out once, as a file. The setup script
imports it: wrapped on the person's computer for KMS alone, and kept there without an
end date. KMS never gives it back, and cannot restore it if somebody deletes it. No copy
is needed, since GitHub makes another key for the App at any time.

**When the key service does not answer**, no installation token can be made, and one in the
cache is sealed under the Vault's key, so it does not open either. Whatever codecast
does at GitHub as the App stops at once: statuses, starting CI and deploys, issues and pull
requests it fetches, and a cloud host asking for a token to push with. A token a host
already has works until its hour is over. Webhooks go on arriving.

**CLI releases** get a token of the App from the server, which signs it as above
(docs/architecture/cli-releases.md "The GitHub token"). Until that way has proven itself, a release the server
gives no answer makes its own on the release host, with a key of the App from the Vault
(`github-app-private-key`, `.codecast/release/finalize.toml`). That is a second
private key of the same App, never the one in KMS.

## Moving to the key service

Three KMS keys that never leave AWS: the Vault's master key, the key that signs
sign-in tokens, and the GitHub App's. The backend's credential may only make and unwrap
data keys with the first, naming a workspace, and only sign with the others, all from
the backend host's address alone.
`packages/convex/scripts/vault-kms-setup.sh` creates the keys, that user, a
CloudTrail trail and the alarms, and prints everything first unless given `--apply`.

**The account.** Use the AWS account the backend host already runs in. A second
account in the same organization is under the same management account, so it adds
little. The limit: whoever administers that account can rewrite a key's
policy, or copy the host's disk and run code on the host, and so reach every key.
They are trusted with that already. The `changed` alarm says when a policy was
rewritten; it does not prevent it. Before you start, and again after step 3, check that no
other user or role there can do it. It changes nothing, and names everybody who can and is not
in `--allowed`:

```bash
packages/convex/scripts/vault-kms-check.sh who --profile <admin> --account <12 digits> --host <instance id> --allowed <administrators>
```

**What stays.** The other settings are still in the database: webhook secrets, OAuth
client secrets, and the keys of the storage, call, mail and model providers.

**Who runs it.** `run.sh` refuses an agent's shell, except for the named run, with which an agent
makes the calls and changes below and no other:

```bash
CODECAST_PROD_RUN=vault-key-move CODECAST_PROD_YES=sd-N packages/convex/run.sh <call>
```

`sd-N` is the decision with a person's yes. Each call reads it first
(`packages/convex/scripts/decision-yes.mjs`): a card of the category `production` whose question or context
names `vault-key-move`, answered Ship or Yes on the card itself, at most 60 days ago. The person has to
be signed in: an answer a session carried, one by an API token alone and one in a tab an agent drives are refused. The way
back stays open after that. This keeps a session from starting without the yes or on the yes to
something else. It is no lock against one that sets out to forge it: a session on a person's
machine holds that person's sign-in and can edit the script. An answered card cannot be taken
back in codecast, so to stop the run, tell the session that has it.

- **Reads and the move of what is stored:** `connectionKeyRotation:keyServiceCheck`, `:check`
  and `:run`, `refreshSecrets:countOld`, `mailKey:kind`.
- **Settings, `key-move <verb>`** (`packages/convex/scripts/key-move.mjs`). The names are a fixed list, and each
  has its own conditions, read from production at that moment:

| | Refused unless | Undo |
|---|---|---|
| `state` | Shows what is set and since when: names, lengths, fingerprints | |
| `send <file>` | The file holds the seven settings of step 4 and nothing else, and names no other key than one already in use. It is no older than what production has | `unsend`, while no switch is on, nothing is stored under KMS, no stored value opens under no key, and `VAULT_KEY_SOURCE` was last changed 35 minutes ago |
| `switch VAULT_KEY_SOURCE`, `SIGN_IN_KEY_SOURCE`, `GITHUB_APP_KEY_SOURCE` | `keyServiceCheck` names that key | `back <name>`, while the old key is set, and for the App while GitHub takes it |
| `switch SIGN_IN_OLD_REFRESH_TOKENS` | The settings of step 4 were sent 14 days ago, and `JWKS` is retired | `back` |
| `replace RESEND_API_KEY <file> <save-to>` | The new key can only send, and does | `restore` |
| `retire CONNECTION_SECRETS_KEY <save-to>` | `VAULT_KEY_SOURCE` has been on for 7 days, `check` says `safe_to_remove`, and a recovery key is set | `restore` |
| `retire JWKS <save-to>` | `SIGN_IN_KEY_SOURCE` has been on for 7 days, and the new key signs | `restore` |
| `retire JWT_PRIVATE_KEY <save-to>` | The same, and `JWKS` was retired a day ago | `restore` |
| `retire GITHUB_APP_PRIVATE_KEY <save-to>` | `GITHUB_APP_KEY_SOURCE` has been on for 7 days, and the new key signs | `restore`, while GitHub takes the old key |

No `retire` goes through while a stored value opens under no key; it shows how many and where.
`retire` and `replace` save the old value to a new file (mode 600, outside any checkout) and
read it back before production changes. `restore` takes only such a file, unaltered, and never
overwrites something newer. Give the files and `<save-to>` by full path. No value is in an
argument, the output or the access log, which gets each change and its decision.
**Do not replace Convex's admin key between the first `retire` or `replace` and the end of step 11.** The saved
files are sealed with it, so `restore` refuses them afterwards. The old value can still be read in the file.

One thing that writes runs at a time on a machine, `connectionKeyRotation:run` included: a second is
refused at once and told which one holds `~/.codecast/key-move.lock`. One that was killed leaves that
file, and the refusal says what to look at before you delete it. Make the whole move from one
computer. The lock does not hold back `npx convex env set` by hand, the dashboard, or anyone else with
the admin key, so nobody changes a setting that way during the move. A deploy changes no setting. When
a setting changes in the middle of its push, Convex refuses the push ("Environment variables have
changed during push"): deploy again.

`key-move` reads what it judged by once more right before it writes, writes only the settings it
names, and compares them after. **The gap that is left:** Convex cannot write a setting only if it
still has a certain value, so a change by one of those others in the moment between that last read
and the write is written over, and shows only if it touched something the change rests on.

After each change it says what production has now, or that it cannot be told. A change that got no
answer can still land: it then reads until production has said the same for 2 minutes, and names the
command that shows it later. Until that has settled, change nothing else: a late `retire` can land after a
`back`. Every verb can be run again as it was, with the same files: it changes
only what is still missing. When production's own check of a new mail key fails, `replace` puts the
old key back only if it wrote the new one itself in that same call, production still has exactly
that one, it was never proven there (`<save-to>.proven` records that), and Resend still knows the
old one. Otherwise it touches nothing and says which key production has.

Three refusals against a step taken late: `restore` and `back` return to the App's old key only when
GitHub says it still takes it; `send` takes no file older than what production was last given for a
name that differs (a copy made today looks new, so delete old files); and `unsend` waits until 35
minutes after `VAULT_KEY_SOURCE` was last changed, a time it reads from Convex's own log.

Everything in AWS and at GitHub happens outside this run. A running action keeps the settings
it started with for up to 30 minutes, which is why the steps wait. Every value is readable at
every step, and nobody is signed out before the last step.

1. Deploy this code with `VAULT_KEY_SOURCE`, `SIGN_IN_KEY_SOURCE` and
   `GITHUB_APP_KEY_SOURCE` unset, and wait 35 minutes. Nothing stored changes, and each client that refreshes gets a refresh
   token of the new form. Undo: redeploy the version before, until step 6. Coming back
   to this code after that, a client that refreshed in between signs in again.
2. Make the recovery key on a computer that is not a server. Its passphrase is long
   and random (`openssl rand -base64 24`), since whoever finds the file can try
   guesses at it for as long as they like. Keep the private file and its passphrase
   in two places outside codecast and outside AWS:

   ```bash
   umask 077; openssl rand -base64 24 > passphrase
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -aes256 -pass file:passphrase -out vault-recovery.pem
   openssl pkey -in vault-recovery.pem -passin file:passphrase -pubout | grep -v -- ----- | tr -d '\n'
   ```

   The last command prints the public half, for step 4. Move both files to their two places
   apart from each other, and leave neither on the computer. The signing key needs no
   recovery: a new one can take its place (below).
3. On the GitHub App's settings page, make a new private key. GitHub downloads it as a
   `.pem` file and shows its fingerprint. Leave the keys that are there. Run the setup
   script with `--github-app-key <file.pem>` and without `--apply`, read the three policies,
   compare the fingerprint it prints, then run it with `--apply`. Delete the file, from the
   trash too. Confirm the subscription AWS mails to the alarm address.
   Undo: "Undoing it" below, and delete the new key at GitHub.
4. Add `VAULT_RECOVERY_PUBLIC_KEY='…'` to the file the script wrote and send it with
   `key-move send <file>`. Call `connectionKeyRotation:keyServiceCheck`: it must answer
   `ok: true` with `vault`, `sign-in` and `github-app` in `checked`. For the last, GitHub
   itself has said that the key is this App's. Wait 35 minutes. Undo: `key-move unsend`.
5. Try the credential from another address, which also tests an alarm. On a computer that is
   not the backend, with the file from step 4:

   ```bash
   packages/convex/scripts/vault-kms-check.sh elsewhere <file>
   packages/convex/scripts/vault-kms-check.sh alarm --profile <admin> --account <12 digits>
   ```

   The first tries all three keys, and each has to refuse. Step 4 showed the same calls work
   from the backend. The second says whether AWS then sent the `refused` alarm to an address
   somebody confirmed: ask again until 15 minutes have passed. **Go no further until both
   have passed**: without them nothing shows that the address counts, or that anybody would
   hear of it. Then delete the file.

   **The mail key,** only now: it is the first key in use that these steps delete, and
   `key-move replace` cannot see whether the two checks above passed. `RESEND_API_KEY` has to be a
   key with Sending access, since codecast only sends. One with Full access can also read back sent
   mail, sign-in codes included. The function `mailKey:kind` says which it is. It asks Resend for a
   domain that does not exist, which lists nothing. `sending` is right. On `full`, make a key at
   Resend with Sending access for codecast's domain alone, put it in a file of its own with mode
   600, and replace it: `key-move replace RESEND_API_KEY <file> <save-to>`. That refuses a key that
   can do more than send, sends one mail with it to Resend's own test address, saves the old key,
   and asks `mailKey:kind` again. Delete the old key at Resend 35 minutes later. On `unclear`, read
   the key's permission on Resend's own page. Undo: `key-move restore`, until the old key is deleted.
6. Run `connectionKeyRotation:check`. Each `unreadable` value was lost before this began: `places` says
   where they are. Have each saved again or deleted now, since step 10 is refused while there is one. Then
   `key-move switch VAULT_KEY_SOURCE`. New values are sealed under KMS from here. Save a test
   secret in the Vault, reveal it, and delete it. Wait 35 minutes. Undo: `key-move back`,
   wait 35 minutes, then run `run` with `{"dry":false}`, which writes what was sealed back in the
   old format, and `check` until `needs_older` is 0. Do that before redeploying older code, which cannot read the new one.
7. Three things, one after the other:

   **Signing in.** `key-move switch SIGN_IN_KEY_SOURCE`. Sign out and in again in one browser and on one phone,
   and watch the other windows stay signed in. Tokens the old key signed stay good.
   The switch rests on `keyServiceCheck` having signed a moment before. After it, a `Sign` that fails is met by
   whoever is signing in, and a reset, a verification or a registration has by then gone through and spent its
   code. So if a sign-in says it is unavailable, go back at once. Those people then sign in with their
   password, the new one after a reset, and need no other code.
   Undo: `key-move back`. Tokens KMS signed stay good for as long as `SIGN_IN_JWKS` is set, so
   leave that, and do not redeploy older code, which does not know their issuer.

   **The GitHub App.** `key-move switch GITHUB_APP_KEY_SOURCE`. Tokens last an hour, so look
   after more than one: codecast's status still arrives on a new pull request, and
   CloudTrail shows `Sign` with this key. Undo: `key-move back`, as long as step 10 has not
   taken the old key away.

   **CLI releases.** Only while `.codecast/release/finalize.toml` still names
   `github-app-private-key`: once it does not, no release reads that entry, and this step is only to delete it.
   Not before step 6, so that the Vault never holds this key under the
   old one. Make one more private key at GitHub, note its fingerprint, store it with
   `base64 < <file.pem> | tr -d '\n' | cast vault rotate github-app-private-key`, and delete
   the file. A release uses it only when the server gives no answer, so one that goes out does not
   show that this key works. Undo:
   `cast vault restore github-app-private-key`, within 7 days and before step 10.
8. `run` dry, then with `{"dry":false}`, then again: the second moves 0. A sign-in
   being refreshed is counted `changed` and moves on a run half an hour later. Undo:
   as in step 6.
9. `check` until `safe_to_remove` is true, which needs `needs_older` and `unreadable` at 0. `dead` counts sign-ins their own app's secret stopped
   opening earlier: those people have to connect again, and no key helps.
10. After a week with no alarm, take the old keys away. Each `retire` refuses until its
    conditions hold, saves what it takes, and is undone with `restore`:
    - `key-move retire CONNECTION_SECRETS_KEY <save-to>`, which takes
      `CONNECTION_SECRETS_KEY_PREVIOUS` along. Keep the saved file offline until step 11 ends.
    - `key-move retire JWKS <save-to>`. Within a minute, which is how long the set may be
      cached, no token the old key signed is taken. A client that still holds one refreshes
      and goes on; nobody signs in again.
    - A connection that was already open stays open with the token it began with, so
      close them all once: have Caddy reread its files (infra/convex-host/README.md,
      "Rules on the host"). Clients connect again by themselves.
    - A day later, `key-move retire JWT_PRIVATE_KEY <save-to>`.
    - Once a CLI release cut after step 7 has gone out on the server's token (its log says
      `CAST_RELEASE_TOKEN: this run was given its GitHub token`), `key-move retire GITHUB_APP_PRIVATE_KEY
      <save-to>`. After another day without trouble, delete the App's old private keys at
      GitHub: every one but those whose fingerprints you noted in steps 3 and 7. That ends each copy of
      them, wherever it is, and tokens bought with them end within the hour. **This has no
      undo**: a deleted key does not come back. If it was wrong, make a new one at GitHub, set
      it as docs/SELF-HOSTING.md says, and take `GITHUB_APP_KEY_SOURCE` back.
11. The old keys stay in Postgres as old revisions for as long as Convex keeps
    those (5 days, longer while the cleanup is behind: infra/convex-host/README.md),
    and in each nightly backup for 14 days after that. Then destroy the saved files. **This has
    no undo**: a backup from before the move cannot be opened afterwards.
12. Stop taking refresh tokens from before. This does not wait for step 11: do it two
    weeks after step 4, once step 10 has closed the open connections, since each client
    gets a new one as it connects again. Until this step, whoever holds a copy of the
    database, an old backup included, can still make one for each session that has not
    used a new one. `refreshSecrets:countOld` prints numbers only: `old` is how many sessions would have to sign in again, and `old_seen_7_days`,
    `old_seen_30_days` and `old_seen_90_days` how many of those last refreshed that
    recently. `given` is sessions handed a new one they have not used, which are still
    open to this too, and `moved` those that are safe. When you accept
    `old_seen_30_days` people signing in once more,
    `key-move switch SIGN_IN_OLD_REFRESH_TOKENS`. Only an app not opened since step 1 has to sign
    in again. Undo: `key-move back`, and those that have not signed in again yet work as
    before.

**A copy of the database from before step 11 ends holds both the old Vault key and values
it opens**, and moving the live rows does nothing about such a copy. Delete copies
nobody needs (manual dumps, disk snapshots). When one may have been read, replace the
values themselves: each Vault entry at its provider, the Slack app (reinstall), and
the Linear, Notion, Google, Whisk, Sentry, PostHog and Kaneo connections, the GitHub
sign-ins and the Kaneo webhook secrets (rotate or reconnect). The old sign-in key in such
a copy opens nothing once step 10 has emptied its set, and the refresh tokens in it
nothing once step 12 is done.

Those two steps stop new sign-ins from a copy. A session or an API token somebody got with
one earlier goes on working. When a copy may have been read, and only then, sign everybody
out after step 10. This is not in the named run: a person at their own terminal calls
`packages/convex/run.sh endSessions:run`, which counts, and with
`{"dry":false}` it ends every session and refresh token. Everyone signs in again once. With
`"api_tokens":true` as well, every CLI, machine and connected agent loses its token and stops
until its person signs it in again (`cast auth`). A run that answers `done: false` goes on
with the `before` it answered. There is no undo. A token already handed out ends with its
session through `patches/convex-auth-session.mjs`: without that patch it goes on naming its
person for the rest of its year.

### Undoing it

`key-move restore` whatever was retired. Then `key-move back VAULT_KEY_SOURCE`, wait 35
minutes, run `run` with `{"dry":false}`, and `check` until `needs_older` is 0. Take
`SIGN_IN_KEY_SOURCE` and `GITHUB_APP_KEY_SOURCE` back too. Only then `key-move unsend`, delete
the user's access key in AWS, and disable the Vault's key. `unsend` leaves
`SIGN_IN_JWKS` for a year, the life of a token, or empty it to have everyone refresh. Schedule
the Vault key's deletion only once no backup you would restore holds values sealed under it.

### Day to day

- **Alarms.** `refused` (the credential tried from another address or for something
  else), `elsewhere` (anyone else unwrapping or signing), `changed` (a key's policy, its
  life, a new access key, or the trail), `volume` (unwraps) and `signing` (sign-ins and
  refreshes). Set the last two from a week of real use, about three times the busiest
  five minutes, a backend restart included. CloudTrail names the workspace of each
  unwrap.
- **The host's address changes.** All three keys' policies name it, so change the
  policies first (both addresses, then the new one alone). Otherwise nothing opens and
  nobody can sign in.
- **Replacing the access key.** Create the user's second key, set both
  `VAULT_KMS_ACCESS_KEY_ID` and `VAULT_KMS_SECRET_ACCESS_KEY` in one request, wait 35
  minutes, run `keyServiceCheck`, delete the first key.
- **Replacing the master key.** AWS renews its material every year under the same id,
  which changes nothing here. For a new key, set `VAULT_KMS_KEY_ARN_PREVIOUS` to the
  old ARN and `VAULT_KMS_KEY_ARN` to the new one in one request, wait 35 minutes, and
  `run` as in step 8. The new key's policy has to name the same user.
- **Replacing the signing key.** These tokens name their key, so its set can hold two. Put
  the new public key beside the old one in `SIGN_IN_JWKS`, then set `SIGN_IN_KMS_KEY_ARN`
  to the new key. Take the old one out of the set to end its tokens: clients refresh.
- **Replacing the GitHub App's key.** A KMS key takes no other key's material, so this makes a
  new one. Make a private key at GitHub, move the old alias out of the way
  (`aws kms delete-alias --alias-name alias/codecast-github-app`), and run the setup script
  with the new file. Set the address it prints as `GITHUB_APP_KMS_KEY_ARN`, wait 35 minutes,
  run `keyServiceCheck`, then delete the old key at GitHub and schedule the old KMS key's deletion.
- **Restoring a backup** needs the KMS keys its values were sealed under.

### If the key service is lost

The AWS account is gone, or the key was deleted. Each data key is also stored
encrypted to the recovery key of step 2, so the values can be brought back.

Signing in comes first, and needs nothing from AWS: make a new pair
(docs/SELF-HOSTING.md, Step 1g), set `JWT_PRIVATE_KEY` and `JWKS`, and unset
`SIGN_IN_KEY_SOURCE`. Whoever is signed in stays so. For the GitHub App, make a new private
key at GitHub, set it as `GITHUB_APP_PRIVATE_KEY`, and unset `GITHUB_APP_KEY_SOURCE`. Then the values:

1. Export the database, and take the export and the recovery key to a computer that
   is offline. Remove the passphrase with `openssl pkey -in vault-recovery.pem -out rec.pem`.
2. Write a new `CONNECTION_SECRETS_KEY` (`openssl rand -base64 32`) to a file, and run
   `bun packages/convex/scripts/vault-recover.ts --export <dir> --recovery-key rec.pem --new-key-file <file> --out replacements.jsonl`.
   It writes each value sealed under the new key, prints counts only, and names what is
   `lost`: a GitHub token stored at sign-in, whose owner signs in again.
3. Set `CONNECTION_SECRETS_KEY` and `VAULT_KEY_SOURCE=env` in one request, then call
   `connectionKeyRotation:replace` with each line of the file, then
   `connectionKeyRotation:run` with `{"dry":false}`, which takes the digests again.
4. Set up a new key service and move to it as above. Destroy `rec.pem`.

Try this once a year on a backup.

### What was compared

| | Stops | Does not stop |
|---|---|---|
| **KMS called by the backend** (chosen) | The database, a backup or the settings in it opening a value or signing somebody in: the credential works only from the backend's address | Someone who runs code in the backend or holds its admin key, who can ask it to unwrap or sign while they are there. Each call is recorded. |
| A small key service beside the backend, holding the AWS credential in a root-only file | The same, and the credential is not in the database at all | The same people. One more service to run, patch and keep up: when it is down, nothing opens. Can be added in front of KMS later without changing what is stored. |
| A key in a file on the host | The database and backups alone | Anything that reads the host's disk. Convex functions cannot read files, so it needs the service above anyway, with no record of use and no way to take the key back. |

## Replacing the key

This is for a deployment that seals under `CONNECTION_SECRETS_KEY`. It holds Vault
values (kept versions included), shared MCP server keys, mod secrets, pasted-token
connections with their endpoints, and Kaneo webhook secrets, and it keys the value
digests. With `VAULT_KEY_SOURCE=env` it holds the Slack, GitHub and OAuth tokens
too. While that is unset, OAuth tokens (Google, Linear, Notion, Whisk) derive from
each app's own client secret and are not part of this
([Replacing an app's secret](#replacing-an-apps-secret)).

Reads try `CONNECTION_SECRETS_KEY`, then `CONNECTION_SECRETS_KEY_PREVIOUS` when
it is set; writes use the first only. `connectionKeyRotation:run` moves what is
stored to the first key (a dry run unless `dry` is false) and
`connectionKeyRotation:check` counts what still needs the second (`needs_older`). Both return
counts only, and a long walk returns `done: false` with a `next` to pass back as
`resume`.

A running action keeps the environment it started with until it ends, for up to
30 minutes (the backend's default; `V8_ACTION_USER_TIMEOUT_SECS` changes it).
That is why the new key is made readable before anything is written under it,
and why the steps wait.

1. Have this code on main and deployed. A deploy without it during the steps
   below would lose the fallback. Keep the old key, and the Convex admin key,
   somewhere that does not depend on the Vault. Run `check` with no second key
   set and note `unreadable`: rows lost before you began.
2. Set `CONNECTION_SECRETS_KEY_PREVIOUS` to the **new** key. Wait 35 minutes.
   Undo: unset it. Here and below, set even a single key from a `NAME='value'`
   file as in step 3: `env set NAME --from-file` stores the file's trailing
   newline as part of the key.
3. Swap both in **one** request: `CONNECTION_SECRETS_KEY` the new key,
   `CONNECTION_SECRETS_KEY_PREVIOUS` the old one. Two separate commands leave a
   moment when one key is unknown. Make a file outside every checkout that only
   you can read, `f=$(mktemp)`, never one in the repository, where a commit could
   publish it. Write both lines there in an editor, each value in single quotes:
   the CLI reads it as dotenv, which cuts an unquoted value at `#` and trims
   spaces. From
   `packages/convex`, with the CLI pointed at the deployment, confirm the file
   holds the live key as the previous one, in single quotes. This prints `same`
   or `DIFFERENT`, never a key (one that itself contains a single quote always
   prints `DIFFERENT`: it cannot be sent from this file):

   ```bash
   npx convex env get CONNECTION_SECRETS_KEY | node -e '
     const fs = require("fs"), name = "CONNECTION_SECRETS_KEY_PREVIOUS=";
     const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter((l) => l.includes(name));
     const live = fs.readFileSync(0, "utf8").replace(/\n$/, "");
     const same = live && !/[\x27\r\n]/.test(live) && lines.length === 1 && lines[0] === name + "\x27" + live + "\x27";
     console.log(same ? "same" : "DIFFERENT")' "$f"
   ```

   Only on `same`, send it with `npx convex env set --force --from-file "$f"`,
   which sends every line at once. On `DIFFERENT`, fix the file and compare
   again. Either way delete it when you are done or stop: `rm "$f"`. The undo
   below uses a file the same way.
   Undo: in one request again, set `CONNECTION_SECRETS_KEY` to the old key
   kept in step 1 and `CONNECTION_SECRETS_KEY_PREVIOUS` to the new key, since
   values may already be stored under it. Take the old key from step 1, never
   from what `CONNECTION_SECRETS_KEY_PREVIOUS` holds now.
4. Run `check` at once. `unreadable` must equal the count from step 1. If it is
   higher, the previous key is wrong: set `CONNECTION_SECRETS_KEY_PREVIOUS`
   alone to the old key kept in step 1, leave `CONNECTION_SECRETS_KEY` as it
   is, since new values are already written under it, and run `check` again.
   Swapping the two here would encrypt new values under the wrong key. Go on
   only when the count matches, and wait 35 minutes.
5. `run` dry, then `run` with `{"dry":false}`, then again: the second moves 0.
   Undo: set the keys as in step 3's undo and run it again, which moves
   everything to the old key.
6. `check` until `needs_older` is 0 and `safe_to_remove` is true. When
   step 1 counted unreadable rows it stays false; the same `unreadable` count
   with `needs_older` 0 means the same thing.
7. Unset `CONNECTION_SECRETS_KEY_PREVIOUS`. Undo: set it to the old key again.

A database backup taken before step 5 holds ciphertexts under the old key, so
restoring one needs that key as the previous one, then step 5 again.

## Replacing an app's secret

While `VAULT_KEY_SOURCE` is unset, the tokens of Google, Linear, Notion and Whisk
are encrypted under `GOOGLE_OAUTH_CLIENT_SECRET`, `LINEAR_OAUTH_CLIENT_SECRET`,
`NOTION_OAUTH_CLIENT_SECRET` and `WHISK_APP_SECRET_CODECAST`. Each takes a second
setting, `<NAME>_PREVIOUS`. While it is set, a stored token or a login begun
under it is still read. New tokens, new logins and every call to the provider use
the current secret only. Nobody has to connect again.

`LINEAR_WEBHOOK_SECRET`, `SLACK_SIGNING_SECRET`, `GITHUB_APP_WEBHOOK_SECRET` and
Whisk's events, which its app secret signs, accept a signature under
`<NAME>_PREVIOUS` the same way. Without the current secret they refuse
everything. Nothing is stored under the three webhook secrets, so for those steps 1, 2
and 5 are the whole replacement.

A running action keeps the settings it started with for up to 30 minutes, which
is why the steps wait, as in "Replacing the key".

The counts below are an answer only once a run returns `done: true`. One that
returns `done: false` stopped part way, perhaps before it reached any sign-in, so
its zeros prove nothing. Run it again with the same `dry` and with `resume` set to
the `next` it returned, until `done` is true. The counts carry on across those
calls.

1. Make the new secret at the provider and set `<NAME>_PREVIOUS` to it. Wait 35
   minutes. Run `connectionKeyRotation:run` dry to `done: true` and note `dead`:
   sign-ins that were lost before you began. A provider that ends the old secret
   at once leaves no time for this step: start at step 2.
2. Swap both in one request, as in step 3 of "Replacing the key": `<NAME>` the
   new secret, `<NAME>_PREVIOUS` the old one. Wait 35 minutes.
3. `connectionKeyRotation:run` is a dry run. `replacing_apps` must name the app,
   and `moved` is what will move. If `dead` is higher than in step 1, the previous
   secret is wrong: correct it before going on.
4. `connectionKeyRotation:run` with `{"dry":false}`, resumed to `done: true`. Then
   start again without `resume`, until one whole pass ends `done: true` with
   `moved` and `changed` both 0. `changed` counts sign-ins in the middle of a
   refresh: run it again after half an hour. The run also moves what
   `CONNECTION_SECRETS_KEY_PREVIOUS` still holds, when that is set.
5. Only after that pass, end the old secret at the provider, then unset
   `<NAME>_PREVIOUS`.
   Undo, at any step: put the old secret back as `<NAME>` with the new one as
   `<NAME>_PREVIOUS`, while the provider still takes it, and run step 4 again.

`connectionKeyRotation:check` answers for the connection key. Its `safe_to_remove`
says nothing about an app's previous secret, but its `needs_older` counts those
sign-ins too. A database backup taken before step 4 needs the old secret as the
previous one.

## Names across workspaces

A name may exist in a team and in personal at once. A name in more than one
of the caller's workspaces resolves by `pickSecretByName`
(`shared/contracts/secrets.ts`), the same rule on the backend and in the
CLI's planners: the repo profile's workspace when the CLI sends it as
`prefer` (reads, `[vault]`, `vault://`), a fill's requested row, else a
refusal that lists each row's short id. It is never silently the personal
one. A `[vault]` line or a `vault://` reference names a secret only by name,
so there the refusal asks for a rename instead, and it stops the command even
when the line is not `required`. `cast vault request` looks for the name in
every workspace the caller reads before asking: a ready secret anywhere is
named with its workspace and nothing is filed.

## Access

A personal secret is its owner's alone. A team secret carries an optional
`access` (`shared/contracts/secretAccess.ts`): a role for everyone in the
team (`manage`, `use` or `none`) and grants of `use` or `manage` to groups
(`team_groups`, `team_group_members`), people and the team's admins (`{ admins: true }`,
whoever is one when it is judged). Absent means everyone in the
team manages it, so a team that restricts nothing sees no change. A secret is
**restricted** when the team's role is not `manage`.

A person's role is the highest of the team's, their own grant, the grants
of the groups they are in and, while they are an admin, the admins' grant; there are no deny rules. `none` sees a locked row
(name, kind, short id, status `locked`, and who has access), never env, sites,
note, fingerprint, guards, usage or request text. A requested row is never
locked. `use` reads the value everywhere (reveal, `get`, `run`, `env`, `otp`,
sign-in) and holds it in the redaction feed. `manage` adds rotate, fill,
restore, edit, the guards, delete and access. Without an admins
grant, team admins hold no role by
being admins: they read any restricted secret's activity and can always change
its access (the override), which takes a passkey, notifies its managers
(of who gained or lost use or manage) and is recorded, so no secret is left unmanageable. The person who creates a
secret, and the one who fills a request, keep manage, and so does a manager
changing access: a change that leaves them out keeps their Can manage. A
manager steps down by setting their own grant to Can use, while someone else
still manages it.

**Admins only.** An admin switches a team's Vault to its admins alone in
Settings > Vault access (`teams.vault_admins_only`, `vaultAccess.setAdminsOnly`,
or `cast vault admins-only`, which only turns it on). Every secret open to the whole team narrows to
`{ team: none, admins: manage }` in pages (`narrowToAdminsPage`), then
settled as any narrowing is, so a value someone losing use held is marked
exposed. Settling reads per person and per kept value, so it runs after every
page has closed and in steps of its own (`settleLost`), and a large team cannot
stop the secrets from closing. One `vault_closings` row per team records how far
both got and the scheduled next step (`closeVault`); it goes when all is done.
A step that failed or was canceled reads as stopped: Settings shows what is
still open with Resume, which sends the switch's own value again. With no row,
the same value again does nothing, so a secret an admin opened since stays open. Once closed, Settings
keeps naming what the whole team can still use (`shared`). A secret already restricted keeps the people it names, one with `team: use` included: the whole team still reads it, and the review counts those apart (`adminsOnlyPreview`), and the open requests that keep a member who asked (`asked`). From then on a secret
that names nobody lands the same way (`defaultAccessFor`, at create and at
request); its author keeps manage, and a request's asker keeps use. Turning it
off changes only what lands next. Becoming an admin or stopping is
judged at once, and what follows (exposure, asks, approvals, the redaction
version) is settled in pages (`settleMember`, then `settleMemberApprovals` for
their approvals, which a secret can hold any number of), since a team can hold more
secrets than one transaction may read.

**The judge.** `lib/secretAccess.ts` `vaultAccessFor` reads the caller's
memberships and groups once and answers a role per row, reading the team off
`workspace`, never `team_id`. `findSecret` takes a required `need`; the value
paths judge again inside `recordReads` and `storeValue`, so a change that lands
mid-call takes effect. Every access, group and membership change moves the
team's redaction version.

**Who changes what.** Once a restricted secret exists, only a person signed in
changes its value, name, env, sites or access, or deletes it
(`heldForPerson`); a token sets access only where a value first lands (create,
a first request, fill: `--only` on a repeated request or a renewal is refused)
and may switch a guard on. A team admin's token may also close what is still
open: `cast vault restrict` (`setAccess` with a token) restricts a secret open to
the whole team, always with the admins on Can manage, and `cast vault
admins-only` turns that switch on, never off. Neither gives anyone a use they
lacked, and an admin can undo either on the web, so an admin's agent can lock a
Vault down without a person at the screen. A secret already restricted is refused
to a token, narrowing included. A widening goes through the
consequential confirm, takes a passkey on a secret with Passkey on, and is held in an
agent-driven tab; a change that would leave nobody able to manage the secret
is refused. A sign-in saved again from the person's own Chrome at their ask on
the web counts as theirs (`captureAskedFor`). All of it ends in
`lib/secretAccessWrites.ts` `afterAccessChange`: who lost use and who gained
it, exposure, the losers' approvals ended, an `access_changed` event with a
one-line detail, and a notice to the managers of a change they did not make.

**Exposure.** Every member's daemon held every team value, so restricting an
existing secret cannot take back the copies out. At a narrowing, the current
value is marked `exposed_at` when someone losing use is recorded holding it
(a read, a sign-in, a daemon copy, a reveal) while it was current, and each
live kept version by the same test. A value's spans as current
(`valueWindows`) run from when it was written to its rotation, plus the spans
it was current before a restore brought it back (`earlier_windows`, on the row
and carried onto its version when it is rotated away again). Only a rotate or fill storing a value
whose digest differs clears it; versions keep their digest and mark, so a
restore brings both back. A sign-in has no digest, so any rotate or fill clears
its mark (the panel says to sign out its other sessions first). The list and
the Access section show "Old value out" with Rotate.

**The redaction feed** holds a restricted secret's current value and its kept
values for every user with use, and the current value for anyone whose agents
read it, until the next value. A person who lost use and held only a daemon
copy stops receiving it. A kept value goes to someone without use (a session
give's reader included) only when it reached them while it was current, over
the same spans `markExposure` uses: from `current_from`, stamped as it is kept
so a purged or restored neighbour never widens it, to its rotation, and its
`earlier_windows`. A restored value therefore stays in the feed of whoever it
reached before. `recordRedactionSync` judges every
row again before a value leaves.

**Teammates' instructions.** Text from someone without use on a restricted
secret never makes a session's read ask: whoever runs the session has use, and
that is enough (Ashot, 2026-12-28; the card it used to file asked often and
decided nothing). A secret that must not be read without a person's yes is
marked Ask first; with a passkey on it, that holds against a hostile message.

**Asking for access.** A read of a secret its caller cannot use says who
manages it and how to ask. `cast vault request <locked name> --why` (or Ask for
access on the web) files an ask (`secret_access_asks`): from a session the
asker runs, a decision on that session addressed to the secret's managers
(`lib/secretAccessAsks.ts`), else a notice to them. Both quote the reason as the
session's own words, as an Ask first card does. Addressing only routes it:
Give needs manage or the admin override, a person signed in, never the asker,
a role, a policy or a session answering for them, with the `approve` passkey
on a passkey secret or an override. **Give for this session** writes an
approval (`via: "give"`) covering that session and the sessions it launches
under the same account; **Give always** adds a use grant; **Decline** holds the
asker's asks for that secret for a day. Deleting the secret withdraws its open
asks' cards. The answer is read from the option's
label, so the asker's session cannot edit the card or ask its question again
over it (`vaultFiled`, as for an Ask first card). The Access section lists live
session gives with their time left and ×. An agent's `cast vault request` card
for a secret its viewer cannot use rests as a locked line naming who can use
it, linked to its Vault detail.

**Leaving.** `endMembership` removes the person's group rows in the team
whether or not it holds a restricted secret yet; when it does, it removes their
grants on each in the same transaction (`leaveVault`), and a session give stands
only under the membership it was made in (`giveStands`), so access stops at once
and rejoining revives nothing. The rest runs a few secrets at a time
(`settleLeave`), since a team can hold more than one transaction may read: their
asks go (withdrawing their cards), their approvals and gives are deleted, each
secret is settled as a narrowing, and the admins hear of any left without a
manager. A team being deleted skips all of it.

## Surfaces

- **Web: Vault page** (`/vault`) (sidebar and palette). A list, one row per secret:
  kind glyph, name (a cyan shield when Ask first is on), env var or site,
  scope, and a right column that shows the health state's dot and time when
  there is one, else who used it last and when. A "Needs attention N" filter
  in the header narrows to the rows with a health state. Open requests pin to
  the top with their masked field inline, and Decline beside it. A decline is
  `secrets.remove` with `only: "requested"`: pressed on a stale card, or
  replayed from the outbox after someone filled the request, it keeps the
  value and answers `removed: false`. A row opens a detail panel: fields
  masked with reveal and copy, a 2FA row only when the login holds a seed,
  sign-in health, the Ask first switch, previous values with Restore, recent
  use by session (each a link), activity (an approval event carries a pill
  for its decision), rotate, delete. Activity and previous values paint from
  the store (`secretHistory`, one row per list per secret opened, metadata
  only), fed by the panel's `events` and `versions` queries, so a secret
  opened before shows them at once. Where the page is too narrow for both,
  the panel covers the list under an "All secrets" back row. A fill, rotate
  or restore paints on the row the moment it is pressed (`stageSecret`; the
  value goes only to its action), with a pending Activity line where the time
  goes until the server writes it. The row's changed field (a fill's
  `status`, a swap's `fingerprint`) takes a field lock, so a list push that
  lands before the action answers cannot put the old one back; the server's
  matching row retires it, and a refusal re-stages the old row. Delete is an
  ordinary local-first action.
- **Asks by age.** Requests and renewals nobody repeated in a week
  (`isOlderAsk`, `vaultModel.ts`) fold under one "Older than a week N" row at
  the end of the Asked for section, so the ones an agent waits on now stay on
  top; a press opens them in place. A request's why shows the pages it names
  (a host like `expo.dev`, a URL) as links (`splitLinks`,
  `shared/contracts/textLinks.ts`), on the web, the transcript card and the
  phone.
- **Access on the page.** A restricted row carries a chip (a group, one
  person, or how many), "Old value out" when exposed; locked rows sort last,
  dimmed, with "No access" and no env or sites. A lock chip in the header
  filters to restricted secrets, and a person's or group's name in the search
  finds the secrets naming them. The detail panel's Access section is shaped
  like a sharing dialog; a locked secret's panel shows who has it and Ask for
  access. The Add dialog restricts a new team secret to groups and people.
  Settings > Vault access holds the admins only switch and lists each group's people and the secrets it opens;
  admins edit it.
- **Cmd+K.** A secret's name, env var, site or short id finds it in the
  palette (`components/secrets/PaletteSecrets.tsx`, `matchPaletteSecrets`):
  Enter opens it in the Vault, and Copy value, Copy password and Copy 2FA
  code copy without opening the page, through the same `secrets.reveal` (and
  passkey) as the panel. A tab an agent drives gets no copy rows.
- **Mobile.** Settings, then Vault: the list with open requests on top, each
  fillable in place. A vault-ready message renders as a compact system line,
  as on web.
- **Transcript cards.** `cast vault request` renders as a fillable card,
  found by the short id the command printed in any of the viewer's
  workspaces; once that row is gone (declined anywhere, or deleted) the card
  rests as a line saying so, never as another secret with the same name;
  `get`/`run`/`otp` render as a compact "used stripe-test" card that never
  shows a value.
- **CLI.** `cast vault` (list), `add`, `rotate`, `fill`, `get`, `run`, `env`,
  `otp`, `request`, `rm`, `show`, `save-signin`, `restore`, `ask-first`,
  `passkey`. JSON with `--json` on every verb. `ls` and `show` print the
  health state, `+2fa`, `ask-first`, `passkey` and how many earlier values
  are kept.
- **Browser.** `cast browser open` injects a matching saved sign-in into the
  Chrome the session drives (the human's own through the extension, or the
  agent browser) before navigating; `cast vault save-signin <site>` (and the
  web's Save sign-in) captures one.
- **Agent guidance.** The `vault` snippet (`VAULT_SNIPPET` in
  `shared/contracts/snippets.ts`), a `## Vault` section in the agent's
  instruction file: never ask for a pasted value, hand values to the command
  (`run`, `vault://` in an `--env-file`, or stdin as
  `< <(cast vault get …)`, never `$(…)` in an argument, which `ps` shows to
  every local user) rather than reading them, never write one to a tracked file, and
  end the turn dormant on a request or an Ask first decision. `cast guide
  vault` serves the flags and rare paths. The user guide is
  `packages/web/app/(marketing)/documentation/guides/content/vault.md`.

## Saved sign-ins

A `signin` secret holds, for one site, the cookies of its host keys
(`cookieHostKeys`) and the origin's localStorage, as JSON. Three ways in:

- **From my Chrome.** The web's Save sign-in asks a chosen laptop's daemon
  (a `vault_capture_signin` daemon command, like `cloud_browser_sync`) to read
  that site's cookies out of the person's own Chrome (`localCookiesForHost`),
  then store them. One click for any site the person is already signed in to.
- **From the agent browser.** `cast vault save-signin <site>` reads the managed
  browser's cookies (`Storage.getCookies`) and the origin's localStorage after
  a person signed in through the live tab.
- **Fill a request.** An agent that hits a sign-in wall runs
  `cast vault request <name> --kind signin --site <host>`; the card offers both of the above.

Out: `cast browser open <url>` matches the URL's host against `signin` secrets
the session can read, and when the browser it drives lacks that site's cookies
it injects the saved ones (`Storage.setCookies`, localStorage before first
paint) and logs a `signed-in` event. That is the human's own Chrome as often
as the agent browser: a saved sign-in loads there too, replacing their own
session for that site, and their newer cookies for it are written back. The
extension bridge answers only a few browser-wide methods, so there the jar
calls run in a background scratch tab's session (`bridgeBrowserConn` in
`secrets/signinBrowser.ts`). The desktop pane gets none. Google and YouTube stay excluded, as in
`keepsOwnLogin` (`OWN_LOGIN_HOSTS` in `shared/contracts/secrets.ts`, with
`signinSite`, the one parser of a typed site: the web's Save sign-in and the
CLI read the same list). Site policy (`policy.ts`) still applies.

Either Chrome is shared by every session on the machine, so an Ask first
sign-in one session was approved for sits in a jar the others could read. The
machine's sign-in memory (`vault-signins.json`) records, for an Ask first row,
its sites and each session whose read the backend approved (`askFirstMemory`,
capped at `SECRET_APPROVAL_TTL_MS` from first sight), and `cast browser`
refuses `cookies`, `storage` and `state save` reads, `raw` included, that
would reach such a sign-in for any other session (`vaultJarRefusal` in
`browser/siteGuard.ts`). Page script (`eval`) still reads the non-httpOnly
part. In either browser `refuseNavigation` refuses the Vault page itself
(`/vault` on codecast.sh, www.codecast.sh, local.codecast.sh and the
configured web_url), for every command that loads a URL (`urlsLoadedBy`:
`open`, `read`, `tab new`, `diff url`, `raw pushstate`), since its clicks
pass for the person's. The dev server's `/vault` (localhost:3200) stays open
so agents can check the page: in a tab the agent-tab stamp marks, `VaultSource`
(`web/components/secrets/VaultSource.tsx`) swaps the person's Vault for a
fixed sample (`sampleVault.ts`) that the Vault hooks read and write in that
tab's memory, with no query, action, store or IndexedDB write.

Staying alive: after an agent used a sign-in, the browser's newer cookies for
those host keys are written back (`refreshed`), so a session a site rotates
stays current. `refresh` takes only a ready `signin` row and only with the
`value_updated_at` the machine read (a write naming none is stale), since it
keeps no version; any other kind is refused toward `rotate`. A write-back
captures the browser's cookies for every site the row names, so the server
refuses any sign-in value (create, rotate, fill, refresh) holding a cookie or
a localStorage origin outside the row's `sites` (`signinScopeProblem`), and
only a person signed in to the app adds a site to a ready sign-in: a token
that could would turn a teammate's next write-back into a copy of another
site's cookies. The same holds where a token sets the sites or the cookies
first (create, a request, the request's fill, rotate): the row records the
token's user in `sites_by_token`, and only that user's browsers sign in with
it or write it back (`cliRead` for `signin` and `refresh` refuse everyone
else), since a planted jar for a site would otherwise collect the real session
of the next teammate who signs in there. A person setting its sites on the
Vault page clears it, and so does a Save sign-in from my Chrome the person
asked a laptop for (a pending `vault_capture_signin` command of theirs for the
site, `captureAskedFor`). The row records
when the sign-in runs out: the latest expiry of its httpOnly cookies, or of
all its cookies when it has none, leaving out the ones that never hold a
session (trackers, CSRF guards, bot and load-balancer stamps, consent) in
`signinExpiresAt`. The latest, because a short access cookie is reissued from
a long refresh cookie; leaving those out keeps a two-year analytics cookie
from hiding a dead one-day session. The page shows it,
and an expired sign-in with a matching `login` secret is re-established by the
agent with `get` and `otp`. Only when nothing works does a person get the
"Sign in again" request.

## Projects

`.codecast/workspace.toml` may map env vars to secrets:

```toml
[vault]
STRIPE_SECRET_KEY = "stripe-test"
DATABASE_URL = "staging-db"
```

`cast vault run -- <cmd>` (and `env`) with no names injects that set, and
`cast dev` starts a project's servers with it, so a repo needs no `.env` on
disk. Each reads only the mapped secrets that hold a value: a gap prints its
fix, and only a `required = true` line stops the command. Names given on the
command line replace the map's set rather than add to it.

### References

An env file may hold `vault://<name>` or `vault://<name>/<field>` as a value
(`cli/src/secrets/envFile.ts`, parsed with `parseDotenv`). Without a field a
reference is a key's value, a login's password or a file secret's 0600 temp
path; the fields are value, username, password and content. `cast vault run
--env-file <path>` (repeatable, a later line or file wins a var) checks every
reference against one `/cli/vault/list` call first, so each unresolved one
(absent, still a request, a sign-in, a field the kind lacks) stops the run
with its fix, then reads them all in the command's single `/cli/vault/read`
together with any names given (with none, the `[vault]` map's ready secrets). Literal values pass
through. A file of references holds no value, so it is safe to commit.

## Ask first

A person marks a secret Ask first (the detail panel's switch, or `cast vault
ask-first <name> on`). Turning it off removes a guard, so only a person
signed in to the app can (the web, through the consequential confirm):
`setAskFirst` refuses an off that comes with an api token, since the token is
what the gated agent holds. The same reasoning covers the value: a token
cannot rotate, restore or delete an Ask first secret, rename it or change its
env or sites (`askFirstRefusal` in `secrets.ts`), since a live key swapped for
one the agent chose sends the next run's payments or traffic to that key's
owner. A person does all of these on the Vault page. A sign-in's cookie
write-back (`refresh`) from a token lands only while one of the user's own
sessions holds an approval to read it; on a restricted sign-in, only after one
of the user's agents signed in with or read its current value. Declining an open request stays open
to anyone, since a request holds no value.

An agent's read (`secrets.cliRead`, so `get`, `run`, `env`, `otp`, `cast dev`
and the browser's sign-in alike) that includes an Ask first secret this
conversation has no approval for returns no values. It files one decision
for every such secret of the read together through `askCore` on the asking
conversation, so one Approve, and at most one passkey, opens
the whole set (a secret already waiting on an open decision stays on it)
with Approve for this session / Deny, category `access` (a keyword may pin
another category a person must answer), and returns `SecretNeedsApproval`: the
decision ids and the dormant line. The CLI prints both on stderr and exits 3
(`NEEDS_APPROVAL_EXIT`, `cli/src/secrets/approval.ts`); `run` never starts the
command. The card's words are `shared/contracts/keyAccessCard.ts`. The title
asks to allow the key and quotes the session's `--why`, or says it gave
none. The body leads with the risk, since a collapsed card shows only its first
lines, then Approve, Deny, the whole reason when the title could not hold it,
and the names and `sec-N` ids. The reason is an agent's text,
maybe steered: `plainClaim` keeps it on one line inside quotes it cannot close,
without markup, cut to a length, and `redactSecrets` runs over it first. What
the key opens is its record's note, which people without use may not see, so it
is not written on the card: `keyRecordFor` adds it to the detail of a viewer
with use (`getWithDoc`). Two keys may be asked for with one reason, so these
asks are `distinct` in `askCore`, never folded into a card with the same title.
A repeat read while the decision is open reuses it; a repeat with a new `--why`
rewrites the card in place, and the CLI asks for one when none, or fewer than
three words, was given. A read with no session, or
naming a conversation the caller does not own, is refused, so a token cannot
borrow another session's approval.

`sessionDecisions.settleResolution` calls `settleSecretApproval`
(`convex/lib/secretApprovals.ts`). The approver is the account that runs the
session or one of its owners (a session a bot account runs is answered by the
person who owns it); a teammate who only views it is refused. A signed-in
person's Approve marks every row the decision covers approved for the rest of that conversation; Deny or dismiss marks it denied
and the next read asks again. The asking session withdrawing its question
(`cast decide cancel`) drops the approval row and records `withdrawn`, since
no person denied anything. Only the web and phone answer one (the `resolve`
mutation and the dispatch rail stamp `signed_in` on the answer):
`answerRefusal` turns away `cast decide answer` in every form, `--for-human`
included, a role, a policy and a stack default, since an agent can run the
CLI from its own shell.

An approval holds while its conversation is active and for 12 hours at most
(`SECRET_APPROVAL_TTL_MS`); a read naming an ended session is refused, since
its id is visible to the user's other sessions. A new value (rotate, fill over
a value, restore) ends the approvals given for the old one. Switching Ask
first off or on ends them all and withdraws any decision still open that
covers no other pending secret, and
`remove` does the same, so the queue never keeps a decision that can do
nothing. Those withdrawals delete the approval rows first, so they record no
`withdrawn` event: the switch or the delete is the activity line. A request
and a read attach only a session the caller owns
(`isConversationOwner`): a teammate's shared session is never woken,
notified or blamed by them.

### Passkeys

Signed in is not enough for the presses that open a guarded secret, because
an agent can drive the person's own signed-in Chrome (`cast browser`) and the
server cannot tell its clicks from theirs. A passkey assertion (Touch ID, Face
ID or a security key) is what a script cannot produce, so a secret can carry
Passkey as its own switch (`touch_id`, `secrets.setTouchId`), separate from
Ask first: Ask first says who must approve an agent's read, Passkey says how
a person's press proves it is theirs. With Passkey on, revealing the value,
approving an Ask first decision that covers it and switching either guard off
each take an assertion; with it off, those are one press (an agent-driven tab
still holds them, `lib/agentTabGuard`). Removing a passkey and adding a second
one always take one (decision sd-1359). Deny and dismiss stay one press, and
switching either guard on needs nothing (the panel's switch, or `cast vault
passkey <name> on`; off is refused from a token, as for Ask first). Secrets made before the split have
Passkey off. (`cast vault touch-id` still works as a hidden alias of `passkey`, and the stored field and the `/cli/vault/touch-id` route keep their names.) The decision an Ask first read files carries `touch_id` while
one of its secrets has it on (`askFirstGate`, kept in step by `setTouchId`),
which is how every client knows whether its Approve asks
(`approveNeedsPresence` in `shared/contracts/commandRun.ts`).

- `passkeys` (`convex/passkeysSchema.ts`): one WebAuthn credential per row,
  the person's own with no workspace: public key, signature counter,
  transports, the relying party it was made for, a name, added and last
  used. The relying party is
  the web host (`rpIdFor` in `passkeys.ts`). Ceremonies run only on
  `passkeyOrigins()` (`lib/siteUrl.ts`): the web's own origin, since the
  local dev origins serve code an agent can edit and could show any words
  over a real codecast.sh prompt. A dev deployment opts them in with
  `PASSKEY_DEV_ORIGINS=1`; elsewhere a begin naming another origin is
  refused, and a passkey made for a relying party outside that set confirms
  nothing. User verification is required, attestation is none, ES256 or
  RS256 (`@simplewebauthn/server`).
- `passkey_challenges`: one single-use WebAuthn challenge per row, either an
  enrollment or a presence check for one action on one target
  (`PRESENCE_ACTIONS` in `shared/contracts/secrets.ts`: `reveal` and
  `ask_first_off` name the secret, `approve` the decision, `remove_passkey`
  the passkey, `add_passkey` the person). `presenceBegin` files it for two
  minutes (`PRESENCE_TTL_MS`) and answers its caller a grant string, the
  challenge id and a random secret whose SHA-256 the row keeps
  (`grant_hash`); `presenceFinish` verifies an assertion of one of that
  person's passkeys, refuses a signature count that did not rise (a copied
  key), and turns the row into a grant usable once
  in the next two minutes. A cron purges past rows hourly.
- A grant is spent by whoever began it. Every gated call takes the grant
  string (`grant` on `secrets.reveal`, `setAskFirst`, `sessionDecisions.resolve`,
  `passkeys.remove` and `registrationBegin`; `presence` beside the answer in
  the store's `answerDecision`, which the dispatch rail hands to the decision
  patch's gate and writes to no row). The string is in no query, no
  challenge and no `/confirm` URL, so an agent holding the person's session
  token can watch the challenge turn granted but cannot spend it.
- The gates (`lib/presence.ts`): `secrets.reveal` of a passkey secret
  (`recordReads`, before the reveal is recorded), `setAskFirst` off on a
  passkey secret and `setTouchId` off (so the web's dispatch side effects
  too), an Approve of a decision covering a passkey secret through
  `resolve` or the dispatch rail (`secretApprovalRefusal` checks, `settleSecretApproval` uses
  it up), `passkeys.remove`, and an enrollment when a passkey exists, which
  spends its add_passkey grant when it begins (`openChallenge`, recorded as
  the register row's `authorized_by`; a register row without one cannot
  store a second passkey). Each takes the grant for exactly that action and
  target with its string and refuses without one with
  `presenceRequiredMessage`, whose `presence_required` code the clients
  recognise (`isPresenceRequired`) to run the ceremony and retry.
- An approve challenge opens only for a decision with a pending Ask first
  approval, and its label is the Vault's words (`<secret> for <session short
  id>`), never the decision's question. `cast decide edit` refuses such a
  decision, so the asking agent cannot rewrite what the person confirms.
- Finishing needs no codecast session: the challenge id opens the ceremony
  and only that person's passkey verifies. That lets the desktop app
  (Electron has no platform passkeys) and the phone open the web origin's
  `/confirm?c=<id>` page in a browser and watch `passkeys.challenge` until it
  is granted, then make the gated call with the grant string they kept. The
  query carries the label and options only while pending (the label stays
  for the owner signed in), and enrollment options name the account by id,
  never its email. The web runs the ceremony inline.
- The first passkey needs no grant, since there is nothing to assert with,
  and confirms as soon as it is set up. Every add and remove is emailed
  ("A passkey was added", `emails/templates.ts passkeyAdded`) and noticed
  (`passkey_changed`, on the bell and pushed to the phone, under no mute
  switch). The web refuses to start enrollment in an agent-driven tab
  (`agentTabGuard`).
- Web (`lib/passkeyPresence.ts`): a gated press confirms first (`usePresence`,
  single flight per action and target), then calls; a `presence_required`
  refusal, returned or thrown by the dispatch, confirms once more and calls
  again (`withPresence`). Gated controls carry a fingerprint: Reveal, Copy and
  Show of an Ask first value (`useReveal(id, version, askFirst)`), the
  Approve of an Ask first decision wherever it renders (`useApproveGate`,
  inside `useDecisionAnswer` for the queue card, the dock and the hosted
  card), and Ask first off after its confirm. With no passkey a toast offers
  Add passkey, then a second press for the assertion. In the desktop app
  the same calls open `/confirm` in the system browser and wait on the
  challenge. Settings > Accounts lists passkeys (rename, Remove with a passkey,
  or one press for a grant-less one, Add, and how long a new one waits). A
  cancelled confirm answers `NOT_CONFIRMED` and sends nothing.

## Previous values

Rotate, and a fill over a stored value, moves the old ciphertext into
`secret_versions` for 7 days. `secrets.versions` lists them as metadata
(when, by whom, fingerprint, when it goes); `secrets.restore` swaps a chosen
one back, so the value it replaces becomes a version and a wrong restore is
undone the same way. Web: "Previous values" in the detail panel, shown when
`version_count > 0`, Restore through the confirm. CLI: `cast vault restore
<name>` lists them, `cast vault restore <name> <n> --yes` restores (a
positional, because the root program owns `--version`).

## Renewals

A stored value stops working for an agent (a 401, a revoked token). Asking
again under a new name (`fly-electric-token` beside `fly-token`) leaves the
dead value in place and a second name for the same thing, so the ask rides on
the secret itself: `cast vault request <name> --renew --why "<what failed>"`
sets `renewal` on the ready secret of that name in whichever workspace the
caller can read holds it (`findSecret`, so no second row appears in the write
workspace; `lib/secretFields.ts`, built by `lib/secretRenewal.ts`: the newest
why and asker, when it was first asked, and every session waiting on it). The
signal is the flag, never the why: a why is what every request carries, so a
plain request for a ready name, why or not, still answers that the name exists
and names `--renew`. A renewal needs a why. The value stays in use meanwhile.
A renewal pins to the top of the Vault page and the phone's list like a
request, marked "new value", and the transcript card asks for "A new value
for". Filling it (the card, `cast vault fill`) is a rotate (`valueTarget`
answers `renew`), so the old value is kept for restore, the renewal clears,
and every waiting session gets the vault-ready line. Declining it
(`remove` with `only: "requested"`) keeps the secret and its value and tells
them no.

## Same value

Every value write stores `value_digest` beside the ciphertext: an HMAC of the
value under the deployment key (`lib/secretDigest.ts`; a key's value, a
login's username and password, a file's content; a sign-in has none, its
cookies change with every use). `secretDigests.sameValue` answers which ready
secret in the workspace a write would land in already holds a value, without
decrypting anything, and the Add dialog and every value editor show
"Already saved as <name>" under the field once the typed value is complete
(`hooks/useSameValue.tsx`). The value goes only to that action, which stores
and records nothing, so it answers a signed-in person's page only (it takes no
api token, so no agent can probe values by guessing) and never names a secret
behind Ask first or Passkey, whose value only a gated reveal confirms; a
restored old value clears the digest. Values stored
before digests existed get one from `packages/convex/run.sh
secretDigests:run '{"dry":false,"auto":true}'` (dry by default, idempotent).

## Composer catch

On send, never per keystroke (the typing budget), `MessageInput.handleSubmit`
checks the text with `findSecrets` (`shared/contracts/secretShapes.ts`, the
one list of credential shapes: transcript redaction builds its patterns from
it, the server's `redact.ts` takes its vendor tokens from it, and the cloud
mirror and `cast ship checkout` scan files with its `VENDOR_TOKEN_RE`;
`secretPatterns.test.ts` checks all of them on one sample per shape). A match holds the
send and shows `components/secrets/ComposerCatch.tsx` above the composer: what
it found with its first and last 4 characters, a suggested name, the scope
(Only me by default, or the conversation's team), and Cancel, Send as is, Save
to Vault and send. Save goes through the Vault page's create path; the message
goes out with the value replaced by a reference to the secret's name
(`withVaultReferences`).

## Health

`secretHealth` (`shared/contracts/secrets.ts`) works the state out at render
from metadata: expired, expiring (a sign-in within 3 days), unused (no read a
day after it was added) and stale (last read over 90 days ago). The web list,
the detail header, the Needs attention filter and `cast vault ls|show` all
use it.

## Open edges

- The redaction feed answers any holder of the user's api token, and every
  agent shell holds it. The digests carry no value, but a guess can be checked
  against one offline, so a short or common password is only as safe as it is
  hard to guess; a generated key is out of reach. Until
  `VAULT_VALUES_FEED=off` is set, `/cli/vault/redaction-values` still answers
  in plaintext, Ask first values that reached the user included. Each value's
  first copy to a user, digest or not, is on its trail (`redaction_sync`).
- A login password under 6 characters is stored but never redacted (below
  the matcher's floor), and a chunked value printed from inside a chunk shows
  up to 63 characters before the next chunk starts.

- An approval is bound to a conversation the caller owns and that is still
  active, not to the process holding it: another live session of the same
  user can name an approved session's id. Closing that needs a per-session
  proof the backend can check (the daemon's launch tokens are local today).
- The composer keeps a pasted credential out of the stored draft and the
  typing preview (both carry its `[redacted:<id>]` marker), but a shared
  draft (`useSharedDraft`) syncs the box's live text to everyone in it before
  send, since that text is the shared state. The old server copy
  `conversations.draft_message`, written only by older mobile builds, is not
  scrubbed when the catch fires.
- `cast dev` resolves only the `[vault]` map. A dev server that reads `.env`
  itself sees a `vault://` reference as a literal string.
- A token-scoped sign-in (`sites_by_token`) carries no mark on the Vault page
  or in `SecretMeta`: a teammate learns it from the refusal their browser
  logs, and a person confirms by saving its sites in the panel.
- Logins saved before `has_otp` existed report it unset until their next
  rotate; there is no backfill, since it would mean decrypting every login.

- A person with no passkey yet is guarded by the agent-tab check alone: an
  agent holding their web session outside the agent tab can enroll a
  software passkey of its own and confirm as them from then on. The
  enrollment email and the passkey list are how that is noticed.
- Approving an Ask first decision from the phone or the desktop app takes the
  hand-off through `/confirm`, a browser round trip per approval.

- Access does not guard against a teammate's message: an agent reads whatever
  its person may use, whoever's words are in the session. Ask first with a
  passkey is the boundary.
- People who never had use hold no known-value redaction for a restricted
  secret: a value pasted from an old `.env` syncs with only credential-shape
  redaction. A server-side known-value pass at ingest would close it.
- Agents read with their person's access: an org role's standing session and
  the hosted agent hold their host person's. Groups are set on the web only;
  the CLI's `--only` names people.
- Clients from before access: a phone build that predates `locked` draws a
  locked row as an ordinary one whose reveal fails, and an older CLI treats it
  as ready, so a repo `[vault]` map naming a secret restricted away from the
  member fails the whole `cast vault run` with the access refusal, required or
  not. Both fail closed. A laptop daemon that predates access still lands a
  Save sign-in restricted: the server takes "Who can use it" from the pending
  capture command (`captureAccessFor` in `secrets.ts`). Saving a restricted
  sign-in again from the Vault page needs a daemon that names its command as
  the vouch; an older one is refused ("only a person replaces its value") and
  the page shows that.
- A Save sign-in the person pressed vouches for one token write of that
  sign-in while it is pending. A token that reads the command's id
  (`getMyPendingCommands`) can present it first; the captures autofill sends
  for agents' requests never vouch. Run pressed on an agent's
  `save-signin --from-chrome` card vouches the same way, once, while its run
  is going, for the sign-in its argv names (`runVouchFor`).

## Not in this build

- End-to-end encryption (decision sd-1084 asks; server-side ships first).
- Org template `secret` inputs bound to Vault secrets instead of sealed files.
- Mod secrets as references to Vault secrets.
