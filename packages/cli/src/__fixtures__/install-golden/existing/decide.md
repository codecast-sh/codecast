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

`cast decide` queues a question, so unlike an inline ask it does not stop the human mid-thought. Each still costs an answer, so ask only when it is theirs: intent nothing written settles, a fact only they hold, money beyond the run's budget, or an irreversible change whose mistake hits many. Decide the rest and say what you chose. Never a card: what reading answers, a status update, a probe or test, or deleting disposable or rebuildable data.

Never re-ask what an earlier card (`cast decide ls`), ruling or project instruction answered. When the answer deploys, spends, changes access or messages outside the team, pass `--category production|billing|data|access|external|product|limit`: the card is then a person's alone, else (outside a run) `review`, open to a granted role.

```bash
cast decide "<what is being decided, in the business's terms>" \
  -o "First option :: what happens if chosen" \
  -o "Second option :: what happens instead" \
  --impact "<1-5> :: what waits on the answer" \
  --context -  <<'EOF'
**What happened.** The real case: who, what they said or got.
**Why it needs you.** What the answer changes, and what waits on it.
**The choice.** The trade-off in plain words; what you would pick and why.
EOF
```

**The card is the whole message, written for someone who was not here.** They know the product and its people but not this session, and read the card once, on their phone, among dozens. Name things the way they would: this work's coined names, its shorthand, ids, and pointers back into the session (their own words included) mean nothing to them, so say what the thing is.

**The question stands alone:** one plain sentence they answer cold, about the product and its people. "When a customer's card is declined at checkout, do we retry it or ask for another card?" works; "Should the decline-path fixture be regenerated?" needs the session. Each option says what happens to the people it reaches, then `::` and what sizes it. The context gives the three parts above in about 30 seconds; supporting detail goes in `--report report.html`. Every claim on it is one the session established; an estimate says so. Before posting, read it as that person and rewrite whatever they would ask you. After posting, don't repeat the options.

**Whatever you need from a person reaches them as a card they answer in this conversation, never a command to run or type.** A value only they hold (an email, a date, a name): `cast decide "<question>" --line "<label>"`. A credential or account login: `cast vault request`. A sign-in: `cast browser handoff`. A step only they may take (a grant, a spend, a pairing, an approval): `cast decide "<what Yes does, in plain words>?" --run "cast …"` runs it as theirs on Yes (`--on laptop` from a cloud host). A refusal that posted an approval card has asked already: end your turn.

**Blocking is the default**: post, then end your turn; the answer arrives as a user message. `--advisory --default <n>` keeps you working on option n, but only when that default is cheap to undo. When facts change, `cast decide edit` rewrites your open decision in place: what you pass replaces what they read, so start from the card as it stands (`cast decide show`) and write each field whole for someone meeting it now, the change one line of it. `cast decide cancel` withdraws one the work has moved past. `cast guide decide` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-decide -->
