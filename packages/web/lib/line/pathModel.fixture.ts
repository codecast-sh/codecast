// Design fixture for the Flows page redesign (ct-111979): Union's real flow
// data, read-only, in the shape of pathModel.ts. Snapshot taken Dec 15 2026,
// 12:56-13:08 PT, from cast flow ls/show/versions, cast workflow runs (the
// newest 200 per status, plus every run of the problems closed in the last
// 30 days in Agent Quality and AgentWatch), cast decide show, cast line deploy targets, cast sources ls,
// cast signal ls, cast task ls, git log of origin/main, and the Flows map
// (codecast.sh/a/gedBIrskrcTQ, Nov 14 to Dec 14). `// GUESS:` marks a value
// no source gave directly. Titles are as people wrote them.
import type { PathModel } from "./pathModel";

export const UNION_FIXTURE: PathModel = {
  team: "Union",
  asOf: 1797368911000, // 13:08 PT Dec 15 2026; run lists and cards read from 12:56 PT
  entrances: [
    {
      id: "fixes",
      title: "Union fix",
      from: "found in signals",
      flow: "onefix",
      source: {
        name: "Signals",
        today: 271,
        sources: 7,
        silent: 5,
      }, // today = findings filed since 00:00 PT by every finder (desk 119, person 65, escalation 62, …); sources = cast sources ls; silent = no event today (union 401s, union-evals, union-moments 60d, union-posthog 7d, union-sentry 6d)
      path: [
        {
          accumulator: "problems",
        },
        {
          accumulator: "onefix-queue",
        },
        {
          station: "onefix-triage",
        },
        {
          station: "onefix-queue",
        },
        {
          station: "onefix-build",
        },
        {
          station: "onefix-card",
        },
        {
          station: "land",
        },
        {
          station: "onefix-watch",
        },
      ],
    },
    {
      id: "requests",
      title: "Weekly batch",
      from: "asked by people",
      flow: "batch",
      path: [
        {
          accumulator: "batch",
        },
        {
          station: "batch-collect",
        },
        {
          station: "batch-reach",
        },
        {
          station: "batch-write",
        },
        {
          station: "land",
        },
        {
          station: "batch-settle",
        },
        {
          station: "batch-advance",
        },
        {
          station: "batch-review",
        },
      ], // today each request runs alone on onefix (cr-391 did); under the approved consolidation code-only requests go to change
    },
    {
      id: "changes",
      title: "Change",
      from: "made in sessions",
      flow: "change",
      path: [
        {
          station: "change-fix",
        },
        {
          station: "land",
        },
      ], // Fix rounds loop back from Land: findings, revise and conflicts return to the session the change came from
    },
    {
      id: "reverts",
      title: "Revert",
      from: "asked by a person",
      flow: "revert",
      path: [
        {
          station: "revert-check",
        },
        {
          station: "land",
        },
        {
          station: "revert-tell",
        },
      ],
    },
  ],
  stations: {
    "onefix-triage": {
      id: "onefix-triage",
      name: "Triage",
      stage: "asked",
      flow: "onefix",
      steps: [
        "start",
        "bind",
        "triage",
        "harm",
        "closed_at_triage",
        "stopped",
      ],
      now: 1,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: 1797364300533,
      runs: [
        {
          run: "th7egfa7xqka58g38ecynf80z18m5dm1",
          session: "jx7472x",
          item: {
            id: "ct-109661",
            kind: "request",
            title: "Change request cr-421: One sign-off per broker email: the broker writes none, dispatch appends the only one",
          },
          since: 1797353103144,
          waitingOn: {
            kind: "working",
          },
        },
      ],
    },
    "onefix-queue": {
      id: "onefix-queue",
      name: "Queue",
      stage: "asked",
      flow: "onefix",
      steps: [
        "queue",
        "recheck",
        "closed_at_recheck",
      ],
      now: 34, // the live flow's own line says "8 runs wait at Queue"; the run list holds this many, most put back at 01:40 PT by the daily sweep (876fa050c)
      onPerson: 0,
      stalled: 5, // reached this station over 24h ago
      lastRanAt: 1797367710191,
      runs: [
        {
          run: "th75jqeab74rbm2n5wgzpqjtz98kkx9j",
          session: "jx7124g",
          item: {
            id: "ct-95105",
            kind: "fix",
            title: "Disputed call grades (desk step call.grade) land in Cameron's Today; per his Nov 16 ruling they should be owned by Aivery, not him.",
          },
          since: 1796577144099,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th7bpknxw4hxee3rvg0zdg8zv98m34p1",
          session: "jx7e15g",
          item: {
            id: "ct-107132",
            kind: "fix",
            title: "Deploy d6d9f18 went red only at the step that updates the coding Mac: the Mac's endpoint didn't answer for about 90s (05:01-05:02Z). Everything else in the deploy passed. The Mac is reachable again a…",
          },
          since: 1797257787628,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th70z1rehttkchr07js6c7esps8m264s",
          session: "jx76dc8",
          item: {
            id: "ct-110895",
            kind: "fix",
            title: "The \"you hold this call, set for 4 min ago, no dial yet\" DM and the \"nobody holds this call / nobody on this hour's schedule is free\" broadcast fire for scheduled_call cards whose start is only a sug…",
          },
          since: 1797260099514,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th76cxjmd8kryhwph7x9s4757x8m3d19",
          session: "jx7ft4k",
          item: {
            id: "ct-102580",
            kind: "fix",
            title: "Every new market's deal-size assessment fails since the Sep 30 move to Sonnet 5.5: assessMarket forces tool_choice {type:'tool'}, which the model rejects with a 400, so no market created since Sep 28…",
          },
          since: 1797262878368,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th7f6e4584fkfsgprq99asz6zn8m2vcd",
          session: "jx70605",
          item: {
            id: "ct-100327",
            kind: "fix",
            title: "The 'hot need' call card for a contact who has gone quiet keeps getting cancelled by the stale-contact sweep and then created again soon after. Kimberley Schenck's card was cancelled at 07:15Z Nov 24…",
          },
          since: 1797267033284,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th7fkvtz24jdzb1fv3hzkzpkxh8m4q0f",
          session: "jx709nc",
          item: {
            id: "ct-93971",
            kind: "fix",
            title: "Broker gap, system fault: thread mailbox unavailable for sending",
          },
          since: 1797326200114,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th73ct9getr1qy70vwad33wzpd8ktfex",
          session: "jx7cnkb",
          item: {
            id: "ct-108437",
            kind: "fix",
            title: "'xrun msg email' always says \"no way to email them is open\": it reads emailModes/emailWhyNot from GET /api/desk/manual/contacts/:id, which the API stopped returning on Nov 21.",
          },
          since: 1797326704362,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
        {
          run: "th722wby9jwnxxwckbp95sfghs8kt89z",
          session: "jx741py",
          item: {
            id: "ct-108353",
            kind: "fix",
            title: "POST /api/lookup with enrichFromApollo always refuses (\"budget context missing: apollo/enrichContact\"), because routes/lookup.ts calls callApolloEnrichment without a withBudget wrap, so no one can re…",
          },
          since: 1797327002615,
          waitingOn: {
            kind: "slot",
            what: "a build place: 4 builds at once, worst harm class first",
          },
        },
      ],
    },
    "onefix-build": {
      id: "onefix-build",
      name: "Build",
      stage: "building", // Union's stage map calls a build "tested" until its first critique round finishes, "building" after
      flow: "onefix",
      steps: [
        "build",
        "unfinished",
        "critique",
        "c_correctness",
        "c_reach",
        "c_simplicity",
        "c_principles",
        "c_intent",
        "critique_done",
        "intent_seen",
        "editor",
        "editor_gate",
        "editor_ok",
        "confirm",
        "confirm_ok",
        "editor_failed",
        "intent_gate",
        "card_asked",
        "ready_to_land",
        "closed_at_build",
        "dropped",
      ],
      now: 4,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: 1797367718932,
      runs: [
        {
          run: "th7apqdakn6bqvtzt2zqj6qx198m30ea",
          session: "jx79eha",
          item: {
            id: "ct-64798",
            kind: "fix",
            title: "Unsent texts and refused emails read as sent; later runs skip or lean on them",
          },
          since: 1797346942759,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th76n8tww0ez3qbvj71q80075x8m2rbr",
          session: "jx7d1bk",
          item: {
            id: "ct-110889",
            kind: "fix",
            title: "Broker gap, system fault: Apollo weekly credits not reset",
          },
          since: 1797360687347,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7etgavxcgb3y7fqxc8ywp0h98m2gj5",
          session: "jx73x6j",
          item: {
            id: "ct-108508",
            kind: "request",
            title: "Change request cr-418: An introduction's record always holds one dated step, including a check after the booked meeting",
          },
          since: 1797365599041,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th75a1s00fmvra1y0bzvh5jrg18m4skz",
          session: "jx73ckk",
          item: {
            id: "ct-109845",
            kind: "fix",
            title: "Broker gap, broken record: our anonymity promise not recorded",
          },
          since: 1797367718932,
          waitingOn: {
            kind: "working",
          },
        },
      ],
    },
    "onefix-card": {
      id: "onefix-card",
      name: "Card",
      stage: "shipping",
      flow: "onefix",
      steps: [
        "decide",
        "shipped",
        "pre_land",
      ],
      now: 29,
      onPerson: 29,
      stalled: 25, // reached this station over 24h ago
      lastRanAt: 1797329334796,
      runs: [
        {
          run: "th7byaw0eksk280gjhaksq1pvd8jnrct",
          session: "jx7b4vw",
          item: {
            id: "ct-65555",
            kind: "fix",
            title: "One company's single request is held as several separate needs, each searched on its own, so no run sees the whole picture and search work is split.",
          },
          since: 1796144840561,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-5426",
            what: "When two colleagues at one company ask for the same thing, should Union keep one shared need they both hold?",
          },
        },
        {
          run: "th7702b0ejwaymmpwfx464hhrx8k2th6",
          session: "jx7asb9",
          item: {
            id: "ct-70865",
            kind: "fix",
            title: "A call-given email was made primary at once though the contact asked to keep the old one until she confirmed",
          },
          since: 1796374637545,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-5625",
            what: "When someone gives us a new email on a call but puts a condition on using it, should our agent see that condition in their words?",
          },
        },
        {
          run: "th7cay3ram8m9b040r1y4smgrn8jjmec",
          session: "jx7fqj5",
          item: {
            id: "ct-79482",
            kind: "fix",
            title: "The contact dealt with a long string of different persona names, so she could not tell who her person at Union was.",
          },
          since: 1796424686581,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-5675",
            what: "When Union introduces two people on one email thread, whose name should each of them hear from Union there?",
          },
        },
        {
          run: "th7dsf6crr1a3nzbh30p4wa8ns8jjfds",
          session: "jx7b49x",
          item: {
            id: "ct-74583",
            kind: "fix",
            title: "A file received on one contact's thread cannot be attached to another contact's email",
          },
          since: 1796691859877,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-5951",
            what: "When someone has written to us but their email thread can't carry attachments, should the broker send them a cleared file in a fresh email?",
          },
        },
        {
          run: "th7csvv4d42xn8qc74m0bh09e58kphr4",
          session: "jx7cnnj",
          item: {
            id: "ct-86328",
            kind: "fix",
            title: "\"Incoming call from X\" pickup cards are never closed when the inbound call ends or connects: 343 pending, 341 older than an hour, oldest Mar 2 2026. Tim Barraza's two (7c413ed0, d4ee2a23) were still …",
          },
          since: 1796786661115,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6047",
            what: "Once missed-call cards close after we talk with the person, what happens to the rings nobody has returned?",
          },
        },
        {
          run: "th7cvjv6t23y564z3jkpe6qqeh8kqjzj",
          session: "jx7dy3r",
          item: {
            id: "ct-107293",
            kind: "fix",
            title: "On a Zoom booked call, the Associate has no way to dial a contact who drops out of the meeting from the card (Anna, Pim Bilde, Dec 8). My earlier DM wrongly told her to ring him from the card.",
          },
          since: 1796803590498,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6060",
            what: "Should callers hosting a Zoom or introduction be able to ring anyone missing from the call card, with each ring counted against the person rung?",
          },
        },
        {
          run: "th7eb8mms61zht7b7xfh8wk3ks8kp1ep",
          session: "jx7bcn2",
          item: {
            id: "ct-95962",
            kind: "fix",
            title: "An expert rejected Call recap: Call recap to Scott Kinchen",
          },
          since: 1796870074096,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6140",
            what: "When a caller and a contact agree a follow-up time on the call, past the weeks callers have filled in, do we book it on that caller's list?",
          },
        },
        {
          run: "th7eq7am5g2c9sg9sgb4qbap0h8kv8rp",
          session: "jx750xm",
          item: {
            id: "ct-108064",
            kind: "fix",
            title: "#alerts: one post per uncovered call, deleted once covered, cancelled or missed",
          },
          since: 1796906601862,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6184",
            what: "Should #alerts show callers only the calls still open, one post each, with pages for an untaken call still reaching everyone?",
          },
        },
      ], // the 8 oldest of the cards; two more are onefix-now runs (ct-109385, ct-108064) at the same Decide
    },
    "onefix-watch": {
      id: "onefix-watch",
      name: "Watch",
      stage: "shipping",
      flow: "onefix",
      steps: [
        "on_main",
        "deploy",
        "watch",
        "land_findings",
        "land_revise",
        "land_dropped",
        "land_said",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: 1797367390133,
      runs: [],
    },
    "judge-fix": {
      id: "judge-fix",
      name: "Judge fix",
      stage: "building",
      flow: "judge-fixes",
      steps: [
        "cases",
        "diagnose",
        "propose",
        "rejudge",
        "prove",
        "present",
        "decide",
        "apply",
        "push",
        "merge",
        "publish",
        "deploy",
        "watch",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: null, // GUESS: the Flows map counts 325 judge-fixes runs in 30 days, but no run list this snapshot read holds one, so no last-ran time
      runs: [],
    },
    prompt: {
      id: "prompt",
      name: "Prompt panel",
      stage: "building", // it reads text before Land; the stage is mine
      flow: "prompt",
      steps: [
        "round",
        "passed",
        "asks",
        "unconverged",
        "unread",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null, // GUESS: outreach/line/prompt.cast is only on branch codecast/prompt-loop (Jason, 13:10 today), not on main or in the library; today Land's own "Prompt review" step (land__prompt_review, 96 runs in 30 days) does this job
      runs: [],
    },
    "change-fix": {
      id: "change-fix",
      name: "Fix rounds",
      stage: "building",
      flow: "change",
      steps: [
        "fix",
        "revise",
        "conflict_round",
        "fix_conflict",
      ],
      now: 11,
      onPerson: 0,
      stalled: 2, // reached this station over 24h ago
      lastRanAt: 1797368232183,
      runs: [
        {
          run: "th719twvrb4dr7zfc60wp524cn8kj95f",
          session: "jx7c88e",
          item: {
            id: "ct-102023",
            kind: "change",
            title: "Re-check held email at release: a queued broker email released 30+ min after it was written wakes its broker to send, rewrite or cancel with current context",
          },
          since: 1796523357900,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7edt907vm7e6317qvx3n1fgd8kyghj",
          session: "jx70ec7",
          item: {
            id: "ct-108860",
            kind: "change",
            title: "Sanctions check follows an apparent risk (sd-6279)",
          },
          since: 1797040886015,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7bc62kj7nthf9ny0db305jxn8m5hmf",
          session: "jx7c19g",
          item: {
            id: "ct-111493",
            kind: "change",
            title: "Market agents' asks say why a call card closed before any dial",
          },
          since: 1797298580437,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7ak43p1dzgbjx2zsdwg3nqrn8m42tp",
          session: "jx73z86",
          item: {
            id: "ct-86684",
            kind: "change",
            title: "Broker claimed a contact asked us to share his documents when he only agreed to an intro",
          },
          since: 1797299311359,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7btah967vpwbs4f96qtsnffh8m50va",
          session: "jx73egw",
          item: {
            id: "ct-109208",
            kind: "change",
            title: "Repair what the consolidation's cuts left behind: empty bullets, broken sentences, stray punctuation",
          },
          since: 1797323115015,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th78ewrk5xsdr896d5f5gdeybd8m44vw",
          session: "jx720m5",
          item: {
            id: "ct-108939",
            kind: "change",
            title: "Design and code review, then polish rounds",
          },
          since: 1797352714146,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th752wngq5vw4yz9ce9yeytxp98m5s8y",
          session: "jx79jt9",
          item: {
            id: "ct-78740",
            kind: "change",
            title: "Let the broker ask for a specific role at a specific company and buy that person",
          },
          since: 1797358801577,
          waitingOn: {
            kind: "working",
          },
        },
        {
          run: "th7bk0c67zm44nwjgnpefjh60s8m5580",
          session: "jx7d449",
          item: {
            id: "ct-112036",
            kind: "change",
            title: "Inbound classifier reads automatic notices as automatic",
          },
          since: 1797367087832,
          waitingOn: {
            kind: "working",
          },
        },
      ],
    },
    land: {
      id: "land",
      name: "Land",
      stage: "shipping",
      flow: "land",
      steps: [
        "land",
        "land__push",
        "land__checks",
        "land__ci",
        "land__review",
        "land__prompt_review",
        "land__read",
        "land__wait_main",
        "land__retest",
        "land__merge",
        "land__brief",
        "land__why_card",
        "land__card",
        "land__card__present",
        "land__card__decide",
        "land__approved",
        "land__landed",
      ],
      now: 77, // 64 of them in the merge line; the Release Captain (jx79zgv) says a lease bug dropped waiters' places until a fix went live at 13:01 PT
      onPerson: 6,
      stalled: 3, // reached this station over 24h ago
      lastRanAt: 1797368224931,
      runs: [
        {
          run: "th72j6rr4egt0ha1ytka48vbtn8kk4vm",
          session: "jx7b663",
          item: {
            id: "ct-106194",
            kind: "change",
            title: "Deploy gate job holds the eval fleet during its fingerprint render",
          },
          since: 1796524167026,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-5768",
            what: "In union-mobile: Land: deploy.yml's gate fingerprint render now holds non-gate eval work off the shared database while it renders, as the deploy's eval loop already does?",
          },
        },
        {
          run: "th740y84ftw9ym6awrjeq5df1s8kv8yp",
          session: "jx77j3b",
          item: {
            id: "ct-108326",
            kind: "change",
            title: "Run codecast/pr-eval-timeout through Change",
          },
          since: 1796909802689,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6189",
            what: "In union-mobile: Land the PR eval check's force-kill of an eval run that ignores its 45-minute timeout, reported as a timeout?",
          },
        },
        {
          run: "th75bbyvjnfqajmhjpej6ke1j58kzjc8",
          session: "jx7dak6",
          item: {
            id: "ct-109595",
            kind: "change",
            title: "Money naming: record_offer / fee-to-Union door; clean 44 misfiled union-fee rows",
          },
          since: 1797113200287,
          waitingOn: {
            kind: "person",
            who: "Samvit Ramadurgam",
            card: "sd-6493",
            what: "In union-mobile: Land the record_offer rename, the deal.record_fee_to_union desk door and the 43-row production clean, with the misfile eval filed as an ungated study whose red/green draws run on the eval host after merge?",
          },
        },
        {
          run: "th76hn38ch3qzf7mkc8v3jzyx98m4gw1",
          session: "jx76h5s",
          item: {
            id: "ct-89214",
            kind: "change",
            title: "A call can record a yes the contact never gave, opting them into a match and queuing an intro",
          },
          since: 1797357450082,
          waitingOn: {
            kind: "person",
            who: "Ashot Petrosian",
            card: "sd-6980",
            what: "In union-mobile: Land the rewritten meaning of a call \"yes to the introduction\", so a short \"sure\" to the caller's plan, a deferral, or curiosity about the counterparty no longer opts a contact into a match? Ashot chose this prompt-only fix (sd-2787) and approved sending it through the change flow (sd-6836). What differs from sd-2787's wording: the proof is 14 frozen calls plus random recent draws, not a replay of all 61 labelled opt-ins.",
          },
        },
        {
          run: "th7drgrd5ppawcmy1hha7t2pzn8m5139",
          session: "jx7ethr",
          item: {
            id: "ct-111055",
            kind: "change",
            title: "Bring the /market Playwright specs up to the persona-test page (23 tests registered red until Dec 28)",
          },
          since: 1797342964374,
          waitingOn: {
            kind: "rule",
            what: "the merge line: one landing at a time on the repository lease, about 5 an hour",
          },
        },
        {
          run: "th7c1vm53kp24aq7z3pf75n07n8m4vfj",
          session: "jx78eff",
          item: {
            id: "ct-109011",
            kind: "change",
            title: "Crawl into a queryable dataset, end to end",
          },
          since: 1797357091458,
          waitingOn: {
            kind: "rule",
            what: "the merge line: one landing at a time on the repository lease, about 5 an hour",
          },
        },
        {
          run: "th74d5jwpj927r0gahsc3xekh98m47zg",
          session: "jx78tdq",
          item: {
            id: "ct-111232",
            kind: "change",
            title: "Talk to market agents about their turns (side conversations, full screen, inbox)",
          },
          since: 1797357454193,
          waitingOn: {
            kind: "rule",
            what: "the merge line: one landing at a time on the repository lease, about 5 an hour",
          },
        },
        {
          run: "th76w69pphqagy49dvcrm405pn8m5p38",
          session: "jx76ccz",
          item: {
            id: "ct-112157",
            kind: "change",
            title: "Every eval draw belongs to an eval loop run with a kind and a budget",
          },
          since: 1797367070933,
          waitingOn: {
            kind: "working",
          },
        },
      ], // every card here, then the 3 longest in the merge line, then one at CI and reviews
    },
    "revert-check": {
      id: "revert-check",
      name: "Check revert",
      stage: "shipping",
      flow: "revert",
      steps: [
        "check",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: null,
      runs: [],
    },
    "revert-tell": {
      id: "revert-tell",
      name: "Tell engineers",
      stage: "live",
      flow: "revert",
      steps: [
        "tell",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0, // reached this station over 24h ago
      lastRanAt: null,
      runs: [],
    },
    "batch-collect": {
      id: "batch-collect",
      name: "Collect",
      stage: "asked",
      flow: "batch",
      steps: [
        "collect",
        "policy",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "batch-reach": {
      id: "batch-reach",
      name: "Where it reaches",
      stage: "asked",
      flow: "batch",
      steps: [
        "reach",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "batch-write": {
      id: "batch-write",
      name: "Write",
      stage: "building",
      flow: "batch",
      steps: [
        "write",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "batch-settle": {
      id: "batch-settle",
      name: "Settle",
      stage: "live",
      flow: "batch",
      steps: [
        "settle",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "batch-advance": {
      id: "batch-advance",
      name: "Advance record",
      stage: "live",
      flow: "batch",
      steps: [
        "advance",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "batch-review": {
      id: "batch-review",
      name: "Samvit's read", // a page after merge; nothing waits on him
      stage: "live",
      flow: "batch",
      steps: [
        "review",
      ], // GUESS: node ids invented: not built: approved Dec 15 (ct-110960), no batch.cast on main or any pushed branch yet
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: null,
      runs: [],
    },
    "release-ci": {
      id: "release-ci",
      name: "CI on main",
      stage: "shipping",
      flow: "line-deploy",
      steps: [
        "ci",
      ],
      now: 1, // GitHub CI on main's head 9b0009c5e1, in progress when read
      onPerson: 0,
      stalled: 0,
      lastRanAt: 1797323371145,
      runs: [
        {
          run: "gh-49645922518",
          item: {
            id: "ct-111281",
            kind: "change",
            title: "Kill the agent_tasks match mirror (re-key webhook containment + commitment-due partial index first)",
            by: "Samvit Ramadurgam",
          },
          since: 1797368340000,
          waitingOn: {
            kind: "working",
          },
        },
      ],
    },
    "release-gate": {
      id: "release-gate",
      name: "Eval gate",
      stage: "shipping",
      flow: "line-deploy",
      steps: [
        "gate",
      ], // GUESS: deploy.yml's eval gate job; line-deploy runs record only start, ci, send
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: 1797366798000, // GUESS: the gate runs inside deploy.yml; I took the live deploy's start
      runs: [],
    },
    "release-rollout": {
      id: "release-rollout",
      name: "Roll out",
      stage: "live",
      flow: "line-deploy",
      steps: [
        "send",
      ],
      now: 0,
      onPerson: 0,
      stalled: 0,
      lastRanAt: 1797367281094,
      runs: [],
    },
  },
  accumulators: {
    problems: {
      id: "problems",
      name: "Problems near the bar",
      holds: "signals",
      count: 3288, // GUESS: open problems in the AgentWatch project with no run and not in the live queue; their scores were not read, so not all are near the bar
      rule: "a problem starts once it scores 60+ or holds 3+ findings; 14 quiet days close it",
      lastReleasedAt: 1797364999563, // the newest onefix run started
      dormant: "Union's AgentWatch clustering has updated no cluster since Oct 21; problems are grouped by codecast's server-side grouping instead", // GUESS: as the Flows map found it Dec 14; not re-checked against the database
      items: [
        {
          item: {
            id: "ct-85980",
            kind: "fix",
            title: "A warm lead who asked for one specific meeting time was never offered it, and went months without a real follow-up.",
          },
          since: 1797315475992,
          note: "37 findings",
        },
        {
          item: {
            id: "ct-110526",
            kind: "fix",
            title: "Union's promise to come back on its fee was cancelled with nothing to replace it, leaving a paid-lane deal with no fee agreed and nothing that will raise the fee again.",
          },
          since: 1797228671770,
          note: "1 finding",
        },
        {
          item: {
            id: "ct-92306",
            kind: "fix",
            title: "When a contact states a need explicitly, older inferred needs that duplicate or contradict it stay open instead of being retired or merged.",
          },
          since: 1797228671770,
          note: "24 findings",
        },
        {
          item: {
            id: "ct-108636",
            kind: "fix",
            title: "Deal value the customer stated on a call never reached the need record.",
          },
          since: 1797228671770,
          note: "15 findings",
        },
        {
          item: {
            id: "ct-106980",
            kind: "fix",
            title: "The deal summary says there is no next step while a step is flagged as next.",
          },
          since: 1797228671770,
          note: "5 findings",
        },
        {
          item: {
            id: "ct-104065",
            kind: "fix",
            title: "The broker could not reach the potential partners it found for a hot need holder. find_people saw 138 matching people but excluded them for not engaging in 90 days; Apollo had no credits that week; and bring_in_people failed once on its inputs and once because the person belonged to the market agent",
          },
          since: 1797228671770,
          note: "63 findings",
        },
        {
          item: {
            id: "ct-61724",
            kind: "fix",
            title: "When a match is cancelled, the waiting party is often never told it is closed",
          },
          since: 1797228671770,
          note: "263 findings",
        },
        {
          item: {
            id: "ct-97724",
            kind: "fix",
            title: "Craft (fee-before-the-introduction): The broker never learned what the person's business is worth or agreed Union's fee, and moved toward an introduction anyway.",
          },
          since: 1797228671770,
          note: "160 findings",
        },
      ],
    },
    "onefix-queue": {
      id: "onefix-queue",
      name: "onefix queue",
      holds: "fixes",
      count: 16,
      capacity: 8, // no new run starts while 8 runs wait at the Queue station
      rule: "starts the worst first while fewer than 8 runs wait at Queue",
      next: "when the Queue station drops below 8 waiting",
      lastReleasedAt: 1797364999563,
      items: [
        {
          item: {
            id: "ct-68967",
            kind: "fix",
            title: "A contact's replies were rejected for months because their thread was moved to a sending domain with no inbound mail, and nothing in the system noticed that someone who had been replying went silent.",
          },
          since: 1792728153686, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 90 · 3 findings · Sending domain reputation",
        },
        {
          item: {
            id: "ct-75348",
            kind: "fix",
            title: "A reply to a cold email that carries no record of what it pitched leaves the broker answering blind from the thread",
          },
          since: 1793306578178, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 54 findings · Follow-ups ignore conversation state",
        },
        {
          item: {
            id: "ct-63335",
            kind: "fix",
            title: "Agent promised a human-delivered document by a date no one had committed to",
          },
          since: 1792544809154, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 39 findings · Promising actions the system cannot do",
        },
        {
          item: {
            id: "ct-107454",
            kind: "fix",
            title: "A dated promise to write to the member came due and no run fired for it, so the update never went out.",
          },
          since: 1796776438275, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 32 findings · Wake and trigger logic gaps",
        },
        {
          item: {
            id: "ct-73311",
            kind: "fix",
            title: "A booked, confirmed call went unattended because nobody claimed the call card and the alerts went only to channels, with no direct message to the callers on the schedule for that hour.",
          },
          since: 1793042822674, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 21 findings · Call tasks expire or go unowned",
        },
        {
          item: {
            id: "ct-106590",
            kind: "fix",
            title: "The person-task queue the broker hands sourcing work to never completes anything, so a hand-off there quietly ends the work while the broker and the member believe it is under way.",
          },
          since: 1796630523121, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 3 findings · Human escalations unowned",
        },
        {
          item: {
            id: "ct-107038",
            kind: "fix",
            title: "A promise made in one person's run, that their name would go to no one until they approved each investor by name, was broken by another person's run that named them to an investor.",
          },
          since: 1796693514993, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 88 · 3 findings · Per-side runs lack shared state",
        },
        {
          item: {
            id: "ct-63281",
            kind: "fix",
            title: "Old grades rank members' peers top; pitches and offers went to their own side",
          },
          since: 1792544387213, // the problem was opened then; when it crossed the bar is not recorded
          note: "score 86 · 91 findings · Same-side and role misclassification",
        },
      ],
    },
    batch: {
      id: "batch",
      name: "Sent since last batch",
      holds: "requests",
      count: 168, // GUESS: 154 suggested + 14 drafting change requests, Jason's drain into batch 1 (jx74fs5d measured it by SQL on Dec 14); no batch has run, so nothing is "since" one yet
      rule: "every request sent before the cutoff goes into one batch, grouped by the prompt it changes",
      next: "Mon Dec 21, 08:00 PT",
      lastReleasedAt: null,
      dormant: "Approved Dec 15 (ct-110960) and being built; no batch flow or Monday trigger exists yet, so nothing has left this pile",
      items: [
        {
          item: {
            id: "cr-409",
            kind: "request",
            title: "A person kept private is placed by country, never by region or state",
          },
          since: 1797351345658, // its line task ct-111983 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-421",
            kind: "request",
            title: "One sign-off per broker email: the broker writes none, dispatch appends the only one",
          },
          since: 1797351340779, // its line task ct-111982 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-456",
            kind: "request",
            title: "https://codecast.sh/a/GcOJeReEZ4PQ",
          },
          since: 1797206113001, // its line task ct-110225 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-422",
            kind: "request",
            title: "Broker sends approaches to named counterparties a member approved",
          },
          since: 1797177914008, // its line task ct-109997 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-420",
            kind: "request",
            title: "After two unanswered offers of meeting times, the broker asks for a call to that person instead of a third email",
          },
          since: 1797177911960, // its line task ct-109996 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-168",
            kind: "request",
            title: "Say what happened only as far as the record shows",
          },
          since: 1797044066688, // its line task ct-109242 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-91",
            kind: "request",
            title: "The broker added a line explaining why its plan was the right way to start and …",
          },
          since: 1797044057609, // its line task ct-109241 was filed then
          note: "drafting with the Change Requests lead",
        },
        {
          item: {
            id: "cr-418",
            kind: "request",
            title: "An introduction's record always holds one dated step, including a check after the booked meeting",
          },
          since: 1796968482505, // its line task ct-108835 was filed then
          note: "drafting with the Change Requests lead",
        },
      ],
    },
    main: {
      id: "main",
      name: "main",
      holds: "commits",
      count: 20,
      rule: "production sends itself once CI is green on main's head",
      next: "when CI on 9b0009c5e1 finishes green",
      lastReleasedAt: 1797367281094,
      items: [
        {
          item: {
            id: "ct-111946",
            kind: "change",
            title: "Remove the scratch script .dumpPeopleSection-jx77bac.ts from main",
            by: "Samvit Ramadurgam",
          },
          since: 1797355706570,
          note: "c37b986da · CI passed",
        },
        {
          item: {
            id: "ct-111445",
            kind: "change",
            title: "Calls placed to Union take a voicemail; no Associate is rung live",
            by: "Ashot Petrosian",
          },
          since: 1797356426316,
          note: "3a1cb03eb · CI none",
        },
        {
          item: {
            id: "ct-111725",
            kind: "change",
            title: "Broker per-need finds: weekly Apollo allowance 3,000 -> 6,000",
            by: "Ashot Petrosian",
          },
          since: 1797357284763,
          note: "487cbc504 · CI passed",
        },
        {
          item: {
            id: "ct-111494",
            kind: "change",
            title: "Run codecast/line-vault-read through Change",
            by: "Ashot Petrosian",
          },
          since: 1797358307536,
          note: "1b76d0543 · CI passed",
        },
        {
          item: {
            id: "ct-103873",
            kind: "change",
            title: "Breadth caps count people bought against 20% of list buys (ct-103873)",
            by: "Ashot Petrosian",
          },
          since: 1797358979647,
          note: "c2bc5727a · CI none",
        },
        {
          item: {
            id: "ct-42243",
            kind: "change",
            title: "To do: work done on a laptop can be recorded under the wrong version",
            by: "Ashot Petrosian",
          },
          since: 1797359612630,
          note: "a145564fb · CI passed",
        },
        {
          item: {
            id: "ct-102084",
            kind: "change",
            title: "Landing reads codecast's CI verdict",
            by: "Ashot Petrosian",
          },
          since: 1797360357167,
          note: "c2d5604c3 · CI none",
        },
        {
          item: {
            id: "ct-111859",
            kind: "change",
            title: "deploy.sh refuses to send from a stale checkout",
            by: "Ashot Petrosian",
          },
          since: 1797361100748,
          note: "1a33ec37d · CI passed",
        },
      ], // the 8 oldest of the 20 commits after the live sha
    },
  },
  join: {
    before: [
      "prompt",
    ],
    land: "land",
    main: "main",
    release: [
      "release-ci",
      "release-gate",
      "release-rollout",
    ],
  },
  targets: [
    {
      name: "production",
      state: "waiting",
      liveSha: "72e227292",
      liveAt: 1797367281094,
      note: "20 commits wait: the policy is auto, and CI on main's head (9b0009c5e1) was still running", // the Release Captain's session also says production stays paused for the GDPR case (ct-110985)
    },
    {
      name: "web",
      state: "waiting",
      liveSha: "487cbc504",
      liveAt: 1797357512658,
      note: "1 commit waits (Retire verified_pending, ct-98384): web goes out only when someone presses deploy",
    },
    {
      name: "line-flows",
      state: "failed",
      liveSha: "a21880f00",
      liveAt: 1797339043233,
      note: "1 commit waits (c2d5604c3 Landing reads codecast's CI verdict, land.cast): the 13:38 send stopped, device busy: no worktree slot on intern-box-m4pro",
    },
  ],
  library: [
    {
      slug: "onefix",
      name: "Union fix",
      kind: "flow",
      status: "live",
      runsFrom: "library",
      lastRanAt: 1797367732528,
      runs30d: 6965, // the Flows map counts this (Nov 14 to Dec 14); my run lists hold fewer (647)
      uses: [
        "land",
      ],
      usedBy: [],
      steps: 40,
    },
    {
      slug: "judge-fixes",
      name: "judge-fixes",
      kind: "flow",
      status: "used",
      runsFrom: "library",
      stale: "library v1 is from Dec 3; outreach/line/judge-fixes.cast changed Dec 13 (0a28bd30aa), and line-flows does not republish it",
      lastRanAt: null, // GUESS: no judge-fixes run in the lists read
      runs30d: 325, // the Flows map counts this (Nov 14 to Dec 14); my run lists hold fewer
      uses: [
        "land",
      ],
      usedBy: [
        "onefix",
      ],
      steps: 30,
    },
    {
      slug: "onefix-now",
      name: "onefix-now",
      kind: "flow",
      status: "used",
      runsFrom: "library",
      stale: "a hand copy of onefix (v2, Dec 12) with no file in the repo; onefix has changed since",
      lastRanAt: 1797181598972,
      runs30d: 8, // the Flows map counts this (Nov 14 to Dec 14); my run lists hold fewer (2)
      uses: [
        "land",
      ],
      usedBy: [
        "onefix",
      ],
      steps: 40, // GUESS: v1 copied onefix's stations; its graph was not read
    },
    {
      slug: "change",
      name: "Change",
      kind: "flow",
      status: "used",
      runsFrom: "checkout",
      stale: "the library's change has 464 versions that alternate between Union's graph and codecast's shipped template; v464 (21:08 UTC today) is codecast's, so the library shows a graph Union does not run",
      lastRanAt: 1797368232183,
      runs30d: 972, // runs read (newest 200 per status, plus every run of the problems closed in 30 days in Agent Quality and AgentWatch); a lower bound, the Flows map said at least 75
      uses: [
        "land",
      ],
      usedBy: [],
      steps: 5,
    },
    {
      slug: "revert",
      name: "Revert",
      kind: "flow",
      status: "used",
      runsFrom: "checkout",
      lastRanAt: null,
      runs30d: 0,
      uses: [
        "land",
      ],
      usedBy: [],
      steps: 3,
    },
    {
      slug: "batch",
      name: "Weekly batch",
      kind: "flow",
      status: "idle",
      runsFrom: "checkout",
      stale: "approved Dec 15 (ct-110960), being built; no file on main or in the library yet",
      lastRanAt: null,
      runs30d: 0,
      uses: [
        "land",
      ],
      usedBy: [],
      steps: 7, // GUESS: the stations Jason named for it; not built
    },
    {
      slug: "land",
      name: "Land",
      kind: "segment",
      status: "used",
      runsFrom: "library", // for onefix and judge-fixes; change and revert compose the checkout's land.cast
      stale: "library copy lacks c2d5604c3 (Landing reads codecast's CI verdict, 13:33 today): line-flows' send stopped on a busy device",
      lastRanAt: 1797368224931,
      runs30d: 902, // runs that reached a Land step, from the runs read; a lower bound
      uses: [
        "decide",
      ],
      usedBy: [
        "onefix",
        "change",
        "revert",
        "judge-fixes",
        "onefix-now",
        "batch",
      ],
      steps: 18,
    },
    {
      slug: "prompt",
      name: "Prompt panel",
      kind: "segment",
      status: "idle",
      runsFrom: "checkout",
      stale: "only on branch codecast/prompt-loop (13:10 today); not on main, not in the library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [
        "change",
        "onefix",
        "batch",
      ], // GUESS: its header says every flow that lands a prompt change runs it before Land; none composes it yet
      steps: 5,
    },
    {
      slug: "decide",
      name: "decide",
      kind: "segment",
      status: "used",
      runsFrom: "library",
      lastRanAt: 1797366948542,
      runs30d: 94, // runs that reached Land's approval card, from the runs read
      uses: [],
      usedBy: [
        "land",
      ],
      steps: 2,
    },
    {
      slug: "intent",
      name: "intent",
      kind: "segment",
      status: "idle",
      runsFrom: "library",
      stale: "main's land.cast no longer composes it; only library land v1 (Dec 3) does, and no run read reached it",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [
        "land",
      ],
      steps: 9,
    },
    {
      slug: "ideas",
      name: "ideas",
      kind: "flow",
      status: "used",
      runsFrom: "checkout",
      stale: "outreach/line/ideas.cast was never published to the library and cast flow ls does not list it",
      lastRanAt: 1797274943417,
      runs30d: 1,
      uses: [],
      usedBy: [],
      steps: 20,
    },
    {
      slug: "agentwatch",
      name: "agentwatch",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      stale: "file deleted from the repo Nov 23 (#4681); library only",
      lastRanAt: 1794253588887,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 61,
    },
    {
      slug: "agentwatch-system",
      name: "agentwatch-system",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      stale: "file deleted Nov 23; library v24 still declares it serves 13 sources",
      lastRanAt: 1792769206929,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 61,
    },
    {
      slug: "constitution",
      name: "constitution",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      stale: "renamed policy-propagation in the repo Nov 28 (#5374); library v9 is from Nov 23",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 11,
    },
    {
      slug: "onefix-triage",
      name: "onefix-triage",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: 1794307958727,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 5,
    },
    {
      slug: "policy-propagation",
      name: "policy-propagation",
      kind: "flow",
      status: "retiring",
      runsFrom: "checkout",
      lastRanAt: 1796241600000, // GUESS: the Flows map says its last run was 13 days before Dec 14, from a Mac worktree; trigger tr-8384 is paused
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 11,
    },
    {
      slug: "line",
      name: "line",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: 1792010481136,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 25,
    },
    {
      slug: "prototype",
      name: "prototype",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 17,
    },
    {
      slug: "climb",
      name: "climb",
      kind: "flow",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 18,
    },
    {
      slug: "check",
      name: "check",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 1,
    },
    {
      slug: "review",
      name: "review",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: 1795228594263,
      runs30d: 5, // run alone by sessions, not inside any Union flow
      uses: [],
      usedBy: [],
      steps: 1,
    },
    {
      slug: "judge",
      name: "judge",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 3,
    },
    {
      slug: "eval",
      name: "eval",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: 1796573173425,
      runs30d: 3, // run alone by sessions, not inside any Union flow
      uses: [],
      usedBy: [],
      steps: 1,
    },
    {
      slug: "ship",
      name: "ship",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: 1794697880748,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 2,
    },
    {
      slug: "deploy",
      name: "deploy",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 1,
    },
    {
      slug: "prove-implement",
      name: "prove-implement",
      kind: "segment",
      status: "retiring",
      runsFrom: "library",
      lastRanAt: null,
      runs30d: 0,
      uses: [],
      usedBy: [],
      steps: 6,
    },
  ],
  yields: [
    {
      flow: "onefix",
      started: 6965, // Flows map, Nov 14 to Dec 14
      merged: 68,
      live: 68,
      lost: [
        {
          reason: "Stopped at Queue",
          count: 2668,
        },
        {
          reason: "Closed with no fix",
          count: 2109, // GUESS: 2,177 runs ended at Exit, less the 68 merged
        },
        {
          reason: "Failed at Build",
          count: 1469,
        },
        {
          reason: "Failed at Editor",
          count: 115,
        },
        {
          reason: "Failed at Critique",
          count: 90,
        },
        {
          reason: "Other stations",
          count: 363, // GUESS: 6,965 less merged, open (83) and the ends counted above
        },
      ],
      hoursByStage: {
        asked: 229.5, // start to leaving Queue, median of 486 runs read
        tested: 2.7, // GUESS: median of 38 merged runs read: Queue to first critique
        building: 0.4, // GUESS: median of 40 merged runs read: first critique to Land
        shipping: 0.2, // GUESS: median of 41 merged runs: Land to merge
        live: 4.1, // Flows map: merge to live median
      },
      dollars: 0, // GUESS: no cost or token figure in any source read
      slots: {
        used: 4,
        cap: 4,
      }, // 4 builds at once; the 19 of 51 on the Flows page are the team's machine slots
      queueDaily: [0, 0, 0, 0, 77, 153, 185, 334, 314, 307, 299, 298, 303, 298, 299, 6, 6, 2, 7, 5, 5, 4, 6, 4, 5, 3, 19, 21, 11, 34], // GUESS: runs at the Queue station at each day's end, from the 647 onefix runs read; older days undercount
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 7, 6, 8, 1, 2, 1, 2, 1, 6, 0, 0, 0, 2, 1, 0, 1, 0, 0, 0, 0, 0, 1, 2], // GUESS: the 41 merges among the onefix runs read; the map's 68 are not dated per day
    },
    {
      flow: "change",
      started: 972, // runs read; a lower bound
      merged: 406,
      live: 389, // GUESS: merged, less the 17 whose commit is among production's 20 waiting; changes that touch no production path count as live
      lost: [
        {
          reason: "Cancelled by a person",
          count: 150,
        },
        {
          reason: "Other",
          count: 114,
        },
        {
          reason: "Land retried 10 times",
          count: 44,
        },
        {
          reason: "GitHub's CI unread",
          count: 35,
        },
        {
          reason: "Sent back 3 times",
          count: 32,
        },
        {
          reason: "Pull request not opened",
          count: 27,
        },
        {
          reason: "Could not push",
          count: 20,
        },
        {
          reason: "Not merged",
          count: 14,
        },
        {
          reason: "No reviewer verdict",
          count: 6,
        },
        {
          reason: "No machine took it",
          count: 2,
        },
      ],
      hoursByStage: {
        building: 0.2, // start to Land, median of merged runs read
        shipping: 0.3, // Land to merge, median of merged runs read
        live: 0.5, // GUESS: Flows map: since main began deploying itself (Dec 14) merge to live is about 30 minutes
      },
      dollars: 0, // GUESS: no cost or token figure in any source read
      slots: {
        used: 1,
        cap: 1,
      }, // GUESS: the merge line lands one change at a time on the repository lease
      queueDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 63], // GUESS: runs waiting in the merge line at each day's end, from the runs read; only the latest visit is recorded, so earlier days undercount
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 12, 6, 9, 62, 41, 42, 34, 11, 4, 0, 2, 3, 2, 4, 6, 4, 0, 8, 14, 2, 3, 52, 85],
    },
    {
      flow: "judge-fixes",
      started: 325, // Flows map
      merged: 0,
      live: 0,
      lost: [
        {
          reason: "Not measured",
          count: 325, // GUESS: the map gives no breakdown
        },
      ],
      hoursByStage: {},
      dollars: 0, // GUESS: not measured
      queueDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // GUESS: no judge-fixes run in the lists read
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      flow: "onefix-now",
      started: 8, // Flows map
      merged: 2,
      live: 2,
      lost: [
        {
          reason: "Waiting on a card",
          count: 2, // ct-109385, ct-108064 at Decide
        },
        {
          reason: "Not measured",
          count: 4, // GUESS: the rest of the 8
        },
      ],
      hoursByStage: {},
      dollars: 0, // GUESS: not measured
      queueDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // GUESS: the 2 merges are not dated
    },
    {
      flow: "revert",
      started: 1,
      merged: 0,
      live: 0,
      lost: [
        {
          reason: "Not the Release Captain's run",
          count: 1,
        },
      ],
      hoursByStage: {},
      dollars: 0,
      queueDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      flow: "batch",
      started: 0,
      merged: 0,
      live: 0,
      lost: [],
      hoursByStage: {},
      dollars: 0,
      queueDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // GUESS: not built; the 168 requests have no daily history
      mergedDaily: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  ],
  people: [
    {
      who: "Samvit Ramadurgam",
      cards: [
        {
          id: "sd-5426",
          title: "When two colleagues at one company ask for the same thing, should Union keep one shared need they both hold?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796144630400,
        },
        {
          id: "sd-5625",
          title: "When someone gives us a new email on a call but puts a condition on using it, should our agent see that condition in their words?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796374410324,
        },
        {
          id: "sd-5675",
          title: "When Union introduces two people on one email thread, whose name should each of them hear from Union there?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796424454754,
        },
        {
          id: "sd-5768",
          title: "In union-mobile: Land: deploy.yml's gate fingerprint render now holds non-gate eval work off the shared database while it renders, as the deploy's eval loop already does?",
          flow: "change",
          station: "land",
          since: 1796524167737,
        },
        {
          id: "sd-5951",
          title: "When someone has written to us but their email thread can't carry attachments, should the broker send them a cleared file in a fresh email?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796691750408,
        },
        {
          id: "sd-6047",
          title: "Once missed-call cards close after we talk with the person, what happens to the rings nobody has returned?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796786514754,
        },
        {
          id: "sd-6060",
          title: "Should callers hosting a Zoom or introduction be able to ring anyone missing from the call card, with each ring counted against the person rung?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796803473747,
        },
        {
          id: "sd-6140",
          title: "When a caller and a contact agree a follow-up time on the call, past the weeks callers have filled in, do we book it on that caller's list?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796869530116,
        },
        {
          id: "sd-6184",
          title: "Should #alerts show callers only the calls still open, one post each, with pages for an untaken call still reaching everyone?",
          flow: "onefix-now",
          station: "onefix-card",
          since: 1796906507156,
        },
        {
          id: "sd-6189",
          title: "In union-mobile: Land the PR eval check's force-kill of an eval run that ignores its 45-minute timeout, reported as a timeout?",
          flow: "change",
          station: "land",
          since: 1796909803263,
        },
        {
          id: "sd-6246",
          title: "When should callers start seeing who our warm emails offered: now for the few offers on record, after testing whether the broker can record them all, or not at all?",
          flow: "onefix",
          station: "onefix-card",
          since: 1796955343565,
        },
        {
          id: "sd-6358",
          title: "Should people on a call stop getting an email that repeats what the caller just told them aloud?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797037110911,
        },
        {
          id: "sd-6359",
          title: "Your Dec 11 principles change covers the match grader's principle. Should the grader also be shown which of a person's needs each grade is for, so their other needs stop pulling wrong candidates into their cold email?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797037442069,
        },
        {
          id: "sd-6363",
          title: "Someone on a deal goes quiet while the other side waits: do you rule on how Union stops chasing them before anything ships, ship Cameron's one-last-try line now, or send it back to him?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797039354067,
        },
        {
          id: "sd-6477",
          title: "In the private stock network, should a buyer's request to the holder start the holder's conversation with Union right away, landing now without a test world?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797105383751,
        },
        {
          id: "sd-6493",
          title: "In union-mobile: Land the record_offer rename, the deal.record_fee_to_union desk door and the 43-row production clean, with the misfile eval filed as an ungated study whose red/green draws run on the eval host after merge?",
          flow: "change",
          station: "land",
          since: 1797113201499,
        },
        {
          id: "sd-6524",
          title: "When should the broker start holding to a teammate's standing word about a person, like Cam's \"no more noise with Godfrey\", in every later email: after about $50 of replays proves it, or now?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797132546838,
        },
        {
          id: "sd-6574",
          title: "When a contact holds our booked call in their own Google Meet or Teams, should our notetaker ask to be let in and record it, while whether they showed up stays the caller's word?",
          flow: "onefix-now",
          station: "onefix-card",
          since: 1797180886465,
        },
        {
          id: "sd-6594",
          title: "Should live call tips keep a refusal for a real no, and call grades cite each quote at its true place on the recording, shipped now with the plain-no gap left for next?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797194071365,
        },
        {
          id: "sd-6610",
          title: "When a caller's call does what its kind's 5 asks, should the grader give it a 5 rather than top out at 4.5?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797198271803,
        },
        {
          id: "sd-6615",
          title: "When someone leaves two emails of meeting times unanswered, should they get a phone call instead of a third email now, or only after one more re-run proves it?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797199072693,
        },
        {
          id: "sd-6619",
          title: "When nobody has said a contact's gender, how far should Union go to stop its call notes guessing one?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797201023307,
        },
        {
          id: "sd-6632",
          title: "When a member asks us in writing to approach someone who hasn't been in touch with us, should that approach go out now, or only after we watch the broker do it on real conversations?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797207420984,
        },
        {
          id: "sd-6655",
          title: "When the broker copies someone on a deal email that no party there has copied or named to us, should Union refuse it, or send it and keep it on the deal?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797218115998,
        },
        {
          id: "sd-6687",
          title: "When a contact may already know the person Union offers them, should Union fund about $100 of re-runs and ship everything that passes together in about a day, or ship now which deals count as Union's and the callers' new question, putting the broker's untested new question live on 21 open deals?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797228535995,
        },
        {
          id: "sd-6688",
          title: "Add an untested rule about deal reminders to every broker review now?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797229390593,
        },
        {
          id: "sd-6710",
          title: "On the short call screen, which of Ashot's standard questions should stay on the caller's list? As built, every kind but \"who do you want to meet\" stays, folded past 4 rows. Four rest on replays: our fee, deal size, who usually says yes, and time to close (automatic tagging only); who to stay away from stays because it shares their kind, uncounted. What else, best way to reach and agree a next step stay because other parts of the screen depend on them.",
          flow: "onefix",
          station: "onefix-card",
          since: 1797244985369,
        },
        {
          id: "sd-6725",
          title: "Should the live call tracker strike an item off as refused only when the contact turned down that item's own ask, and leave items whose reason went away open rather than struck off (the second follows from the first: an item nobody refused stays open)?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797257243964,
        },
        {
          id: "sd-6813",
          title: "When the broker's own email carries a promise forward, should Union keep that promise owed until it is kept, and reopen the ones already dropped (all 42, or only the 27 still before their date)?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797283649825,
        },
        {
          id: "sd-6824",
          title: "When someone takes up a deal we pitched, should their record stop saying that deal is what they want, and when should the cleanup of about 4,600 stored needs run?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797288853663,
        },
        {
          id: "sd-6866",
          title: "When a contact is already waiting on a booked call and the only free Associate hung up a call minutes ago, should we assign the call to that Associate or ask them by Slack first?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797302857975,
        },
        {
          id: "sd-6901",
          title: "Should the match grader read a person's stated limits (where they lend, what they take) as the edge of what they take, not as things they refused?",
          flow: "onefix",
          station: "onefix-card",
          since: 1797320532130,
        },
        {
          id: "sd-6992",
          title: "In union-mobile: Land the one-sentence fix to the Introductions policy, so it says Union holds back the side whose attention is scarcer, or whose trust it has more at stake with, until the other side has said yes (the order the matching code already keeps)?",
          flow: "change",
          station: "land",
          since: 1797362634082,
        },
      ],
    },
    {
      who: "Ashot Petrosian",
      cards: [
        {
          id: "sd-6980",
          title: "In union-mobile: Land the rewritten meaning of a call \"yes to the introduction\", so a short \"sure\" to the caller's plan, a deferral, or curiosity about the counterparty no longer opts a contact into a match? Ashot chose this prompt-only fix (sd-2787) and approved sending it through the change flow (sd-6836). What differs from sd-2787's wording: the proof is 14 frozen calls plus random recent draws, not a replay of all 61 labelled opt-ins.",
          flow: "change",
          station: "land",
          since: 1797357473156,
        },
        {
          id: "sd-6982",
          title: "In union-mobile: Land two dials per call card for every call (voicemail on the second), then the missed-call email to the contact and no new card until they come back in touch?",
          flow: "change",
          station: "land",
          since: 1797357623414,
        },
      ],
    },
  ],
  traces: [
    {
      item: {
        id: "cr-391",
        kind: "request",
        title: "Fewer confirmation and reminder emails before a booked call",
        by: "Cam",
      },
      entrance: "requests",
      events: [
        {
          at: 1796228820000,
          stage: "asked",
          station: "admin chat",
          note: "Cam asks: \"the broker is sending too many confirmation emails\"",
        },
        {
          at: 1796343300000,
          stage: "asked",
          station: "onefix-triage",
          note: "Filed on the line as ct-105455 after 32h drafting with the Change Requests lead (data on 905 calls); run 1 starts on onefix",
          session: "jx77r2c",
        },
        {
          at: 1796343480000,
          stage: "asked",
          station: "onefix-queue",
          note: "Waits 14h for a build place",
        },
        {
          at: 1796394960000,
          stage: "tested",
          station: "onefix-build",
          note: "Build and five critics",
          session: "jx7bwbf",
        },
        {
          at: 1796396940000,
          stage: "building",
          station: "onefix-build",
          note: "Fails at Intent read: started on the old fix flow",
        },
        {
          at: 1796407320000,
          stage: "asked",
          station: "onefix-triage",
          note: "Run 2 starts",
          session: "jx7b0ke",
        },
        {
          at: 1796489100000,
          stage: "building",
          station: "onefix-build",
          note: "Fails at Intent read again: \"restart it\". Nobody restarts it for 5 days",
        },
        {
          at: 1796919960000,
          stage: "asked",
          station: "onefix-triage",
          note: "Ashot's Change Requests upkeep pass picks it up",
        },
        {
          at: 1796920500000,
          stage: "asked",
          station: "card",
          note: "Card sd-6201 to Cam: the new schedule changes what contacts receive; answered in 4 minutes",
        },
        {
          at: 1796920920000,
          stage: "asked",
          station: "onefix-queue",
          note: "Run 3 triaged; waits 13.5h in the Queue",
          session: "jx73pg5",
        },
        {
          at: 1796969220000,
          stage: "building",
          station: "onefix-build",
          note: "Build, two critique rounds; no card for Samvit (no prompt touched)",
        },
        {
          at: 1796977920000,
          stage: "shipping",
          station: "land",
          note: "Review asks for changes, then approves; CI green",
          session: "jx70dn7",
        },
        {
          at: 1796978580000,
          stage: "shipping",
          station: "main",
          note: "Merged as 19a8c580a5",
        },
        {
          at: 1796999880000,
          stage: "shipping",
          station: "release-rollout",
          note: "Deploy pressed by hand (Samvit); its eval gate recorded an error, yet the deploy succeeded",
        },
        {
          at: 1797002400000,
          stage: "live",
          station: "production",
          note: "Live, 8.5 days after Cam asked",
        },
      ],
      now: {
        station: null,
        stage: "live",
        waitingOn: null,
        why: "Live since Dec 11; the second half (replies that restate the call's time and link, ct-108872) is still open",
      },
    },
    {
      item: {
        id: "ct-110556",
        kind: "fix",
        title: "Broker gap, system fault: signed partner agreement PDF corrupt",
        by: "Aivery",
      },
      entrance: "fixes",
      events: [
        {
          at: 1797231000000,
          stage: "asked",
          station: "problems",
          note: "Broker gap report becomes a problem (signal sg-103989)",
        },
        {
          at: 1797231960000,
          stage: "asked",
          station: "onefix-triage",
          note: "A second signal (sg-103999) joins; the run starts; triage raises it to high",
          session: "jx770rn",
        },
        {
          at: 1797232320000,
          stage: "asked",
          station: "onefix-queue",
          note: "Waits 4h for a build place behind runs queued since Dec 12",
        },
        {
          at: 1797246960000,
          stage: "tested",
          station: "onefix-build",
          note: "Build reproduces the corrupt PDF",
          session: "jx78jr5",
        },
        {
          at: 1797249360000,
          stage: "building",
          station: "onefix-build",
          note: "Two critique rounds, no findings left",
        },
        {
          at: 1797253680000,
          stage: "shipping",
          station: "land",
          note: "Push, review and CI; no card (no prompt surface)",
          session: "jx74x6n",
        },
        {
          at: 1797254520000,
          stage: "shipping",
          station: "main",
          note: "Merged as f0566fa876",
        },
        {
          at: 1797255720000,
          stage: "shipping",
          station: "release-rollout",
          note: "Main deploys itself; the eval gate passes",
        },
        {
          at: 1797256260000,
          stage: "live",
          station: "production",
          note: "Live, 7h after the report; tr-20458 checks recurrence in 7 days",
        },
      ],
      now: {
        station: null,
        stage: "live",
        waitingOn: null,
        why: "Live since Dec 14; the 7-day recurrence check (tr-20458) is armed",
      },
    },
    {
      item: {
        id: "ct-102081",
        kind: "change",
        title: "Land without pull requests",
        by: "Ashot Petrosian",
      },
      entrance: "changes",
      events: [
        {
          at: 1795720980000,
          stage: "asked",
          station: "task",
          note: "Task created, branch handed off; blocked on ct-102082",
        },
        {
          at: 1796526600000,
          stage: "asked",
          station: "card",
          note: "Ashot decides to land on GitHub CI (sd-5756), 9 days later",
        },
        {
          at: 1796531340000,
          stage: "shipping",
          station: "land",
          note: "Run 1: card sd-5781",
          session: "jx7eqa3",
        },
        {
          at: 1796638860000,
          stage: "shipping",
          station: "land",
          note: "Run 1 fails at Decide: card withdrawn, \"the flow had no next step\"",
        },
        {
          at: 1796643360000,
          stage: "shipping",
          station: "land",
          note: "Run 2: card sd-5894 waits 7h; a GitHub Actions outage means CI never starts",
          session: "jx78y86",
        },
        {
          at: 1796674380000,
          stage: "shipping",
          station: "land",
          note: "Run 3: card sd-6127 waits 49h, approved by Jason",
          session: "jx74cbc",
        },
        {
          at: 1796861220000,
          stage: "shipping",
          station: "land",
          note: "GitHub's required-checks rule refuses the push",
        },
        {
          at: 1797024480000,
          stage: "shipping",
          station: "task",
          note: "The Union Line app may bypass the rule (sd-6133); blocker ct-102082 done; CLI 1.1.416",
        },
        {
          at: 1797198120000,
          stage: "building",
          station: "change-fix",
          note: "Ashot reruns it 2 days later: a conflict round, review asks for changes, fix",
          session: "jx71xcs",
        },
        {
          at: 1797204060000,
          stage: "shipping",
          station: "land",
          note: "Card sd-6623 \"Approve merge\" (touches a prompt-guard file), answered by Jason in 2 minutes",
        },
        {
          at: 1797204960000,
          stage: "shipping",
          station: "main",
          note: "Merged as 0a28bd30aa",
        },
        {
          at: 1797215040000,
          stage: "live",
          station: "production",
          note: "Live, 17 days after the task; that day 3 deploys failed and 2 shipped with the gate skipped",
        },
      ],
      now: {
        station: null,
        stage: "live",
        waitingOn: null,
        why: "Live since Dec 13",
      },
    },
  ],
};
