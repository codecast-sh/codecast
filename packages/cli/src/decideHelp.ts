/** What `cast decide --help` says. Kept apart from commandGroups.ts for its length; like that file, it imports nothing. */
export const DECIDE_DESCRIPTION = `Hand your human one decision: question, options, and the context to choose

The decision appears in their queue and renders as a card in the conversation;
the answer arrives back in this session as a message. Default is blocking:
post it, then end your turn.

Subcommands:
  cast decide ls [--mine]             This session's decisions, with ids and answers; --mine: every pending decision you hold
  cast decide ls --answered-since <t> Cards answered on a team's tasks since t, oldest first, with a cursor (--team, -n; no session)
  cast decide ls --answered-since <t> --calibration   Those cards grouped by their confidence, each band with how often people answered as recommended
  cast decide edit [id] [flags]       Change the open decision in place; every ask flag applies (question, -o, --context, --report, --doc, --kind, --task, --station, --stack, --category, --option-page, --design, --advisory/--blocking)
  cast decide cancel [id]             Withdraw the open decision
  cast decide show <sd>               One decision with its document, ladder and holder
  cast decide recommend <sd> <n>      A role on the ladder recommends option n and hands the card to its people (--note -)
  cast decide pass <sd>               A role on the ladder hands the card to its people with no recommendation (--note -)
  cast decide answer <sd> <n>         Answer: n | "1,3" (multi) | "2>1>3" (rank) | --form k=v (form)
                                      --for-human: from a session, as your human, only at their explicit word
  cast decide brief                   How a decision is put to a person: the brief every line's decision follows
  cast decide kit [page.html]         The decision page kit for a --report page: its guide, or that page written as it will be served
  cast decide kit page.html --serve   That page served over local http for the cast browser, rebuilt on each load

Ask flags: --task ct-N (default: the bound task) --station s --stack ds-N --category c
  --proposal xp-N   the expectations proposal it settles (an answer opening Apply lands it, Keep closes it)
  --kind single|multi|rank|form --doc file.md|- --spec spec.json --option-body n=file.md
  --option-page n=file.html|slug|url   a page per option (a file publishes like --report); spec: "page" per option
  --design n=shot.png|prototype.html [:: label]   show option n as a design: pictures, and the prototype to try; today=now.png is the
                   screen as it is today. The card is its designs and needs no --report; spec: "shots" per option, "today_shots".
                   Call the option that takes a note Revise; what they type goes with whichever option they press
  --public         open the card's pages to anyone with the link; without it a new page opens only for
                   its owner, the card's team and anyone it asks, signed in

Examples:
  cast decide "Which schema wins?" -o "Frontmatter wins" -o "Path wins" --context -  <<'EOF'
  The daemon writes note ids from the file path; the web index derives
  them from frontmatter. Renames keep one id and change the other, so
  the same note indexes twice. Either side can be authoritative.
  EOF
  cast decide "Approve dropping agent_runs_v1?" -o "Approve :: frees the last migration" -o "Hold" \\
    --context "Nothing wrote to it in 40 days. Not recoverable without a backup restore." \\
    --report drop-analysis.html
  cast decide "Which page should people see before the call?" -o "Big photo" -o "Name card" \\
    --design 1=photo.png --design 1=photo.html --design 2=card.png --design 2=card.html   # versions: a picture and its prototype each
  cast decide "Ship the market map?" -o "Ship" -o "No" -o "Revise" --design 1=wide.png --design "1=phone.png :: Phone" --design today=now.png
  cast decide "Back off or switch keys?" -o "Back off" -o "Switch keys" --advisory --default 1 \\
    --context "429s for 4m. Backing off costs ~20m of throughput."
  cast decide "Let this cloud host use your Chrome?" \\
    --run "cast browser extension link --host i-0b91" --on laptop   # a step only they may take: Yes runs it on their laptop
  cast decide edit --context - <<'EOF'          # new facts: rewrite the open decision's context
  …
  EOF
  cast decide cancel                           # the question no longer applies`;
