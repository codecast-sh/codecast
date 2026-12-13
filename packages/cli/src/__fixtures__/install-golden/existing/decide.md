# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Asking for a decision

`cast decide` queues a question without stopping the human mid-thought. Each costs an answer, so ask only for real human judgment: intent nothing written settles, a fact only they hold, spend past the team's significant-spend bar, an irreversible act that reaches many people with no direction on record, or wording a named person owns. Decide the rest and say what you chose.

**Never a card:** a review you disagree with, a spent cap, round limit or budget, proof that could not run, a failed tool or check, your own mechanics, what reading answers, a status update, or deleting rebuildable data. Settle disagreements and proof yourself; broken machinery goes to its owner as a task. Never re-ask what `cast decide ls`, a ruling or the project instructions answered; act on it. When the answer deploys, spends, changes access or messages outside the team, pass `--category production|billing|data|access|external|product|limit`, making the card a person's alone; any other is `review` outside a run, open to a granted role.

**Every card carries a published page**, built first: `cast decide brief` says how (your repository may add to it) and `cast decide kit` gives its pieces.

```bash
cast decide "<what is being decided, in the business's terms>" \
  -o "First option :: what happens if chosen" \
  -o "Second option :: what happens instead" \
  --impact "<1-5> :: what waits on the answer" \
  --report page.html --context -  <<'EOF'
The real case, what it does for people, what cuts against it, what you recommend.
EOF
```

A page on behaviour or wording shows before and after, the after from running the change, and every conversation it turns on in full. A batch is one card whose page shows every item whole, answerable all, none or some by name. Independent readers check each card before anyone sees it: fix what they find with `cast decide edit`, and when they find no person is needed, cancel it and decide yourself. A `presenter` subagent can do all of this.

**The card is written for someone who was not here.** They know the product and its people, not this session, and read it once on their phone among dozens. Say what each thing is: coined names, shorthand, ids, scores, flow names and session pointers mean nothing to them. The question is one plain sentence they answer cold, about the product and its people. "When a card is declined at checkout, do we retry it or ask for another?" works. Each option says what happens to the people it reaches, then `::` and what sizes it. Claim only what the session established, and mark estimates. After posting, don't repeat the options.

**What you need from a person reaches them as a card they answer here, never a command to run or type.** A value only they hold (an email, a date): `cast decide "<question>" --line "<label>"`. A credential or account login: `cast vault request`. A sign-in: `cast browser handoff`. These three need no page. A step only they may take (a grant, a spend, a pairing, an approval): `cast decide "<what Yes does, in plain words>?" --run "cast …" --report page.html` runs it as theirs on Yes, its page saying what Yes does and if it can be undone. A refusal that posted an approval card has asked already: end your turn.

**Blocking is the default**: post, then end your turn; the answer arrives as a user message. `--advisory --default <n>` keeps you working on option n, only when that default is cheap to undo. When facts change, `cast decide edit` rewrites your open decision: start from it as it stands (`cast decide show`) and write each field whole for someone meeting it now. `cast decide cancel` withdraws one the work has moved past. `cast guide decide` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-decide -->
