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

**A choice about something people see is made by looking**: which version of a screen or feature, or whether to build or ship one. The card is its designs: real screenshots or a clickable prototype on each option, a one-line question, short labels, at most two sentences of background, no report. The option that takes a note is called Revise. Versions really differ; screens show invented records, never a client's.

```bash
cast decide "Ship the new inbox?" -o Ship -o No -o Revise --design 1=new.png --design "1=phone.png :: Phone" --design 1=try.html --design today=now.png
```

**Every other card carries a published page** (wording, policy, data, money), built first: `cast decide brief` says how and `cast decide kit` gives its pieces.

```bash
cast decide "Ship <what the change does for people>?" \
  -o "Ship :: what people get, when" \
  -o "No :: nothing changes" \
  -o "Revise :: tell the builder what to change" \
  --impact "<1-5> :: what waits on it" \
  --report page.html --context -  <<'EOF'
**What happened:** who found it, when, why it matters. **Before/after:** quoted.
**How many:** of how many. **Downside:** … **Recommended:** …
EOF
```

A page on behaviour or wording shows before and after (the after from running the change) and every conversation it turns on in full. A batch is one card whose page shows every item whole, answerable all, none or some by name. Independent readers check each card with a page before anyone sees it: fix what they find with `cast decide edit`, and when they find no person is needed, cancel it and decide yourself. A `presenter` subagent can do all of this.

**The card is written for someone who was not here.** They know the product, not this session, and read it once on a phone. Ids, scores, coined and flow names mean nothing to them. The question is one short sentence: a built change asks "Ship" and what it does for people, answered Ship, No or Revise, each with a clause; any other decision asks its real choice as plainly, each option saying what happens to people, `::` and what sizes it. The context is labelled parts as above, each sentence a fact; detail goes on the page. Claim only what the session established; mark estimates.

**What you need from a person reaches them as a card they answer here, never a command to run or type.** A value only they hold (an email, a date): `cast decide "<question>" --line "<label>"`. A credential or account login: `cast vault request`. A sign-in: `cast browser handoff`. These three need no page. A step only they may take (a grant, a spend, a pairing, an approval): `cast decide "<what Yes does, in plain words>?" --run "cast …" --report page.html` runs it as theirs on Yes, its page saying what Yes does and if it can be undone. A refusal that posted an approval card has asked already: end your turn.

**Blocking is the default**: post, then end your turn; the answer arrives as a user message. `--advisory --default <n>` keeps you working on option n, only when that default is cheap to undo. When facts change, `cast decide edit` rewrites your open decision: start from it as it stands (`cast decide show`) and write each field whole for someone meeting it now. `cast decide cancel` withdraws one the work has moved past. `cast guide decide` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-decide -->
