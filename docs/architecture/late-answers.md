# Late answers to plans and questions

A card's answer is keys to press (or words to type) for whatever is open when it lands. Sent from a phone that was offline, or retried until it was delivered, it lands late. A plan's "Start" then pressed `1` on a permission for `rm -rf dist`, which is Yes, and "Request changes" typed its notes into another menu.

## What an answer says

The `__cc_poll` payload carries `tool_use_id`, the call of the agent's that the card answers. Every builder sends it where it knows the call: the web's plan and question cards, the decision queue, the phone's question card (`web/lib/pollPayload.ts` is the one place the field is written, `convex/teamSuggestions.canonicalAnswer` rebuilds a teammate's proposal with it, `cli/typedPollAnswer.ts` stamps an answer typed at a menu the transcript named). A scraped terminal dialog (`interactive-prompt-...`) is no call of the agent's and names none.

## What the daemon does

`lateAnswer.ts` judges the answer before the first key.

- **SDK:** the call must be a question or a plan among the host's pending requests, and the answer goes to that one. With another request pending or none, it is refused.
- **tmux, Claude panes:** the transcript's tail must show the call with no result yet, and it must be the call the terminal asks about: the first call without a result among the calls of the newest assistant message, or the first open question there when the screen shows the question menu (a question can run beside a subagent). A call the transcript has not written yet is looked for again for two seconds, because the transcript trails the screen. If the pane names no session or its file cannot be read, there is nothing to compare with and the answer goes as it did before (the log says so), so one unreadable transcript never makes every card of a session unanswerable.
- **No id** (an open tab, a phone or a CLI that has not updated): refused when the answer was sent before the waiting call opened, pressed as before otherwise. The send time is the pending row's `created_at` (the server's clock) and the opening time is the call's line in the transcript or the host's `createdAt` (this machine's clock). Within `ANSWER_CLOCK_SKEW_MS` (30 seconds) the two cannot be told apart and the answer is pressed. A late answer from a phone that lost its connection is minutes behind, so that window costs a missed refusal only for an answer sent in the half minute before the new call.

Words (a typed answer, the notes of "Request changes") press nothing when no menu is open and nothing is pending, so they still go in as the person's message, as before.

A refused answer presses nothing, its pending row is cancelled (never retried: a retry only gets later) and the session gets a system row, subtype `answer_too_late`, saying so and quoting the person's own words, so the notes of "Request changes" are kept. Its format is `packages/shared/contracts/lateAnswer.ts`; web and phone draw it with the kept words whole and a Send again, which sends them as an ordinary message. Not covered: Codex, OpenCode and Grok panes in tmux, whose transcripts have other shapes, so their answers press as before. A Grok host on the SDK path is judged by time only, because it numbers its calls itself. Codex's app server presses no keys: it receives the answer's JSON as an ordinary turn, which is a separate problem.
