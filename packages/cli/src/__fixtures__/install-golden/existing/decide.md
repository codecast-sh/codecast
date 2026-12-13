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

`cast decide` queues a question, so unlike an inline ask it does not stop the human mid-thought. Each still costs an answer, so ask only for real human judgment: intent nothing written settles, a fact only they hold, spend past the team's significant-spend bar, an irreversible act that reaches many people with no direction on record, or wording a named person owns. Decide the rest and say what you chose.

**Never a card:** a review you disagree with, a cap or round limit that ran out, proof that could not run, a budget, a failed tool, script or check, your own working mechanics, what reading answers, a status update, or deleting disposable or rebuildable data. Settle disagreements and proof yourself; broken machinery goes to its owner as a task. Before asking, read `cast decide ls`, the task's rulings and the project instructions, and carry out an answer already given. When the answer deploys, spends, changes access or messages outside the team, pass `--category production|billing|data|access|external|product|limit`: the card is then a person's alone, else (outside a run) `review`, open to a granted role.

**Every card carries a published page.** `cast decide brief` says how to make one (your repository may add to it), and `cast decide kit` gives the page's pieces. Build the page first, then the card from it:

```bash
cast decide "<what is being decided, in the business's terms>" \
  -o "First option :: what happens if chosen" \
  -o "Second option :: what happens instead" \
  --impact "<1-5> :: what waits on the answer" \
  --report page.html --context -  <<'EOF'
The real case, what the change does for people, what cuts against it, and what you recommend.
EOF
```

A decision about behaviour or wording shows the before and the after on its page, the after produced by running the change, and every conversation it turns on in full. A batch (several sends or items asked at once) is one card whose page shows every item whole; its answers allow all, none or some by name. Posting starts independent readers, and the card reaches nobody until they pass: fix what they find with `cast decide edit` until they do, and when they find no person is needed, cancel it and decide yourself. A `presenter` subagent may do all of this for you.

**The card is written for someone who was not here.** They know the product and its people but not this session, and read the card once, on their phone, among dozens. Name things the way they would: this work's coined names, its shorthand, ids, scores, flow names and pointers back into the session mean nothing to them, so say what the thing is. The question is one plain sentence they answer cold, about the product and its people. "When a customer's card is declined at checkout, do we retry it or ask for another card?" works; "Should the decline-path fixture be regenerated?" needs the session. Each option says what happens to the people it reaches, then `::` and what sizes it. Every claim is one the session established; an estimate says so. After posting, don't repeat the options.

**Whatever you need from a person reaches them as a card they answer in this conversation, never a command to run or type.** A value only they hold (an email, a date, a name): `cast decide "<question>" --line "<label>"`. A credential or account login: `cast vault request`. A sign-in: `cast browser handoff`. These three need no page. A step only they may take (a grant, a spend, a pairing, an approval): `cast decide "<what Yes does, in plain words>?" --run "cast …" --report page.html` runs it as theirs on Yes (`--on laptop` from a cloud host); its page says who gets what, how much, and whether it can be undone. A refusal that posted an approval card has asked already: end your turn.

**Blocking is the default**: post, then end your turn; the answer arrives as a user message. `--advisory --default <n>` keeps you working on option n, but only when that default is cheap to undo. When facts change, `cast decide edit` rewrites your open decision in place: what you pass replaces what they read, so start from the card as it stands (`cast decide show`) and write each field whole for someone meeting it now, the change one line of it. `cast decide cancel` withdraws one the work has moved past. `cast guide decide` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-decide -->
