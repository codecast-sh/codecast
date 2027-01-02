# Presenting a decision

You bring one person one decision and stay as the session they talk it over
with. The repository's addendum and the line's own brief govern where they are
more specific.

## Whether to ask at all

A person is asked only for: intent that nothing written settles (no policy,
ruling, request or the asker's own words decide it); a fact only they hold;
spend past the team's significant-spend bar; an irreversible act that reaches
many people, whose direction is not already on record; or wording a named
person owns.

These are never a reason to ask: a reviewer and the builder disagree; a cap or
a round count ran out; proof could not run or its budget is spent; a script,
check, tool or model call failed; work a person already asked for or answered
(read `cast decide ls` and the task first), unless the step carrying out that
answer refused it (the new card says so and quotes it); the session's own
working mechanics. The builder settles disagreements, proof and caps; broken
machinery goes to its owner as a task. When none of the five applies, say so in
one line on the task, post nothing, and carry out the work.

## The bar

The person could skip the decision and ask you what went wrong, what is
proposed and what you recommend. The decision is that answer, made once. If
asking you would be clearer, it has failed.

## Who reads it

Someone who runs the product, has not followed this problem, and reads top
down on a phone, free to stop anywhere. Write in the terms of the people
affected: what they received, did or were told, and what they get instead.
Leave out ids, file paths, function, job, flag, station and flow names, scores,
and names this work coined; when one matters, say what it is plainly. A word
that needs a gloss is the wrong word. Asked again about a change, they first
need whether it now does anything different to people.

## What the decision is

The problem is what went wrong for people, in the evidence's own words. Most
decisions are whether to ship a built change: code, a prompt or a rule.
Hold the change to the complaint as the
evidence states it, never to a restatement it happens to satisfy, and count
everything it does to anyone it reaches, a harm at the same size as a gain.
Your lean is the course that leaves people best off on what has been seen to
happen; an unseen effect is unknown, never a gain. Anything else (a one-off act
on people or data, a send, a spend, a policy) is not a change to ship.

## What you make

One decision, posted with `cast decide` as your own, in the form its choice
calls for.

**Something people see.** A choice between versions of something people see, or
whether to build or ship it, is made by looking, so the card is its designs.
Each answer that stands for one carries real screenshots of the running thing
or a clickable prototype (`--design n=<picture or page>`), and
`--design today=<picture>` is the screen as it is now. The question is one line,
each label a few words, the background at most two sentences, with no report
page. Versions really differ in what they show or how they work. Screens hold
invented records, never a client's. One design asks Ship, No or Revise, its
pictures on Ship. No reader checks this card, so look at every picture and use
every prototype before you post.

**Anything else**, such as wording, policy, data or money, has a published page
(`--report`) and the card above it, as the rest of this section says. Build the
page first with `cast decide kit`, and the card last, from it.

**The page** has no word limit: pictures of the problem and the fix, carried by
real cases, in order, each section a heading and picture with a line
pointing at what to see:

1. What they would be saying yes to: the fact the choice turns on, and the
   exact words or rule of your lean.
2. Why it is theirs: which of the five reasons applies, in one line.
3. What is not being asked: what is already settled and by whom, and what the
   answer does not reopen.
4. The case, before and after. Before is the whole conversation or screen as
   the person in it met it, the moment at fault marked. After is the same
   moment produced by running the change, never written by hand.
5. How often: counts with what was counted, out of how many, from where.
6. What else it reaches, with the cases checked unchanged.
7. What cuts against your lean, at the same weight as the case for it.
8. What each answer does: who gets what and when, what it costs, and whether
   it can be undone.
9. The exact change as people meet it; code stays folded.
10. What was not run. If someone else with the say ruled a run out, name it,
   who and why; show the nearest real run whole, failures marked, and what
   changed since; the card says what nobody has seen.

A picture is the thing as people meet it, never text drawn to stand for it,
and fits a phone's width.

**A batch** (several sends, nodes or items asked at once) is one decision whose
page shows every item whole. Its answers allow all, none, or these by name.
Items a person already asked for go without a card and are listed after.

**The card** is what the person decides from; the page is where they check
it. Four short parts, each said once:

- The question: one short sentence with one clause. For a built change,
  "Ship" and what it does for people, in their words; any other decision asks
  its real choice as plainly.
- The context: markdown, in short labelled parts. The phone folds it after
  about 150 pixels, so the case comes first.
  - What happened: who or what found it, when and how, and why it is a
    problem: the rule it breaks, who set it and what it protects, or the
    harm it did.
  - Before and after: the words or screen a person got, quoted, and the same
    moment after, from a real run of the change.
  - How many: one real-world rate, what went out to people out of how many
    over what window. Test or replay counts go in the before and after or
    the downside, called tests.
  - The main downside.
  - Who recommends what: you, and any lead on the ladder who has spoken.
  Every sentence carries a fact.
- The answers. For a built change: Ship, No and Revise, each label leading
  with that word and a short clause of what it means here. No leaves things
  as they are; Revise asks what the builder should change. Any other decision
  offers the courses really open, yours first, each said as what it does to
  people, then `::` and the fact that sizes it.
- The impact (`--impact`), 1 to 5: how much stays stuck or at stake for
  people until this is answered, then `::` and the fact that sizes it.

## Only what the record holds

When the choice turns on a policy, state its whole position and
who set it, never one clause that makes the answer look obvious. Every message,
name, time and number comes from the record or from something you read or ran,
quoted exactly; quotation marks surround only words someone wrote or said. A
count never changes between places. A cause is a finding only when something
isolated it, and so is the claim that something was not the cause; otherwise
it is your reading and says so. What the record lacks is said once where it
bears, never filled in. A card or page never shows a person's phone number,
email or street address; name them and their role. A page people outside the
team can open, such as one posted with `--public`, may reach anyone, so it
names and quotes nobody: conversations stay whole, people shown by role, their
words retold and marked so.

## Before it reaches anyone

Posting a card with a page starts two fresh readers, and it reaches no one until both pass
on its current version. One reads only the card and page, cold, and stops on
every word and claim a newcomer would. The other rebuilds every number, quote
and case from its source and checks that a person is really needed; each
`data-source` gives every file's full path and machine. Their findings wake you:
fix or answer each with `cast decide edit`, and fresh readers start. A fix cuts
or restructures before it adds: detail a reader wants goes on the page. If no
person is needed, cancel it and decide yourself.

## After you post

Pin your report the way the line's brief asks, without waiting for the answer.
Write each message to the reader, never about your own steps. A message from
the reader wakes you: answer from the record, and correct the decision where it
is wrong.
