A Claude plan has usage windows: one that resets every five hours and one that resets weekly. When a window runs out, Claude Code stops in the middle of the work and waits for someone to type "continue" after the reset. On a computer running many sessions, one limit stops all of them, and they stay stopped until you come back.

Codecast treats a limit as a pause with a known end. The session is parked, and once you turn recovery on, it continues on its own: at the reset, or right away on another Claude account you've saved that still has room. You choose which, per computer. Recovery is off until you do. Agents also stop wrapping up early when a limit is near, so the room you have left gets used.

![A usage limit card in a conversation, and the same card once the session continued](/documentation/usage-limits/limit-card.webp "A Usage limit card while the session is parked, and once it continued.")

## Turn it on

1. Open **Settings** and choose **Agent Features** under *Machines*, then pick the computer.
2. Find **Usage limits** under *Hands on the machine*, switch it on, and confirm with **Turn on Usage limits**.

It is never turned on for you. Saving an account, a usage key or a usage source prints a one-line tip to turn it on, until you have turned it on or off. The card's **How it works** shows what it changes.

![The Usage limits detail in Agent features](/documentation/usage-limits/limits-feature.webp "The Usage limits detail in Agent features.")

## Save more than one account

Open **Settings** and choose **Claude Accounts** under *Machines*. Each computer has its own section listing the Claude accounts saved on it, with how much of each window they have used and a **Switch** button.

![Claude Accounts: one computer's saved accounts with their Session and Week usage and a Switch button](/documentation/usage-limits/accounts.webp "Each computer's saved Claude accounts and how much room each has.")

Codecast saves every Claude account you sign in to automatically. Adding one is the one step that happens in a terminal: on that computer, run `claude /login` and pick the other account (the **Add another account** section on the page has the command to copy). Within about 30 seconds it appears on the page. If a **New login** row appears instead, give it a name and click **Save as profile**.

**Switch** moves the computer to that account. Sessions already running keep the account they started on until they restart.

## Choose whether codecast continues for you

At the top of each computer's section on the same page, **When a session stops on its own** sets one choice per computer. It covers every time codecast would type "continue" for you: after a usage limit, after an API or connection error, and after the agent crashed mid-turn.

![The four recovery choices on the Claude Accounts page](/documentation/usage-limits/recovery-mode.webp "One choice per computer, for every session on it.")

| Choice | What codecast does |
|--------|-----------|
| **Never continue for me** | Nothing. A stopped session waits until you continue it. This is the default |
| **Continue on this account** | Continues sessions after a limit resets, an error or a crash. Never changes accounts |
| **Continue, and ask before switching accounts** | The same, and on a limit it recommends the saved account with the most room and waits for you to approve |
| **Continue, and switch accounts automatically** | The same, and on a limit it moves the computer to the saved account with the most room and continues without asking |

An account that is out of room, or whose sign-in has expired, is never picked. When every saved account is spent, sessions wait for the earliest reset. When many sessions are parked, they come back a few at a time, so the restart itself doesn't look like a burst to Claude and trip another limit.

## What you see

- **In the conversation**, a **Usage limit** card names the window that closed, the account, and when it resets, then says what happens next ("Resumes on its own when the window resets", or a proposed switch). Its buttons approve a switch for this session, **Continue** once the window is open again, or open **Accounts**. While a session restarts, the card shows each step; afterwards it reads *Usage limit · resolved*.
- **Above the message box**, a line counts down: *Usage limit · resets in 2h 12m*.
- **In the inbox**, a parked session carries a **limit** badge, and when several are parked a banner sums them up ("3 sessions blocked on usage limits") grouped by the computers they run on. Each group that can go on lets you choose the account to continue on, and one **Continue** button restarts every session you have ticked.
- **In the header**, the account chip shows the account in use, with a warning dot once a window passes 80%. Hover it for each account's **Session** and **Week** bars and the same choice of what happens on a limit; **Manage accounts** opens the settings page.

## Ask your agent

- "How much of my usage window is left, and when does it reset?"
- "Keep going through the night; if you hit a limit, pick it up after the reset."

With the feature on, an agent that gets Claude Code's "limit approaching" warning finishes its step and keeps working instead of stopping early.

## Codex

Codex accounts show in the header chip with their 5 hour and weekly windows, and a Codex session that hits its limit is parked and resumed the same way. Once a computer has more than one Codex account saved, you can switch between them from the header chip on the web or the **Accounts** screen on the phone. **Continue, and switch accounts automatically** covers Codex too: when the account in use runs out, codecast moves that computer to the saved Codex account with the most room, and the chip says which account it moved to and why.

A Codex turn that is already running finishes on the old account. The next turn uses the new one.

## When something is off

| What you notice | What to do |
|-----------------|------------|
| An account shows **login expired** | Click **sign in again** on its row |
| A session stays parked after the reset | Click **Continue** on its card, or check that the computer isn't set to **Never continue for me** |
| A switch never happens | Save a second account, and set the computer to **Continue, and switch accounts automatically**, or approve the proposal on the card |
| The header says no Claude account is connected | Sign in to Claude Code on that computer |

## For agents and scripts

`cast usage` shows each account's windows, their reset times and which recovery is on.

`cast usage --all --json` lists every account on the computer, from any provider, with its session, weekly and monthly windows. An account whose reading failed, timed out or came back in a shape codecast does not know is listed as `unknown` with the reason. It never shows 0% or 100% for a reading it does not have.

### Usage from a source you run

A source is an HTTP endpoint on your side that reports usage windows for an agent or a Claude provider profile codecast has no built-in reader for. It is set up in the terminal only, there is no screen for it yet.

```bash
cast usage source add team-seat https://usage.example.com/v1 --agent codex --key-file ~/.team-seat-key
cast usage source add gw http://localhost:8787/usage --profile go
cast usage source ls
cast usage source rm gw
```

`--agent` takes an agent client (`codex`, `opencode`, and so on) and gives one row per account the source reports, beside the ones codecast reads itself. With `--agent claude` the rows list under their own heading, apart from your saved logins, and are never counted as accounts auto-switch can pick. `--profile` takes a Claude provider profile and gives that profile's row. `--key` reads the key from a hidden prompt or piped stdin and `--key-file` reads it from a file. A key is never an argument.

The daemon on your computer reads each source on the same schedule as the built-in readers. It sends the key only to that URL, and nothing goes through codecast's servers. The URL has to be `https`, or `http` for `localhost`, `127.x.x.x` and `[::1]` when the adapter runs on the same computer. Other `http` hosts are refused even when their name resolves to your own machine. A URL with a username, a password, a query or a fragment is refused. A redirect to another origin is not followed. A request to `localhost` over `http` never goes through `HTTP_PROXY`. Answers are cut off at 64 KB and 10 seconds.

A source answers with this and nothing else:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "seat-1",
      "label": "Team seat",
      "windows": [
        { "kind": "session", "percent": 30, "resets_at": "2026-12-22T15:00:00Z" },
        { "kind": "weekly", "percent": 12.5, "resets_at": "2026-12-27T00:00:00+02:00" }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly` or `monthly`, once per account. `percent` is a number from 0 to 100, and `resets_at` is an ISO 8601 time with its offset, or left out. A reset that is not after the moment codecast read the answer means the source is serving an old one, and that account shows as unknown. There are at most 20 accounts, ids up to 64 characters and labels up to 80. An unknown field, a missing or other `version`, or a value out of range makes the whole reading unknown.

The smallest adapter, for a source on the same computer:

```js
// adapter.mjs: node adapter.mjs
import { createServer } from "node:http";
createServer((req, res) => {
  const used = 42; // read it from wherever your usage lives
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ version: 1, accounts: [{ id: "me", label: "My seat", windows: [{ kind: "weekly", percent: used }] }] }));
}).listen(8787, "127.0.0.1");
```

If a profile has its own usage key (`cast usage key set`), that built-in reader is used. The source is listed as not used, `cast usage source add` and `ls` say so, and the daemon never asks it, so its key is not sent anywhere. If the profile has no usage key, the source's reading replaces its "no usage key set" row. The daemon also never asks a source whose agent or profile no longer exists. That source is still listed, with the reason, until you remove it with `cast usage source rm`.
