// How long the installed guidance may be, and why each raise was worth it. Kept
// out of snippets.ts, which every `cast` command loads at startup: only the
// budget test and ./evals climb read these.

/**
 * The installed file's budget: every session on the machine reads every byte.
 * Raise it only with a held-out eval showing the words pay. 37k: the decision
 * card guidance, which took cards a cold reader could follow from 1 of 30 to
 * 20 of 30 (./evals check decide). 37.1k: the line telling agents to record
 * each decision with the files it governs, which the review step's
 * \`cast decisions --touching\` check reads (sd-3566, raised without an eval).
 * 37.8k: where a session's files go, the worktree sentence in Typechecking and
 * the scratch-file rule in Forks & Sessions. On Opus 5.5, asked to park a
 * patch or back up a repo before a risky rebase, 16 of 16 replies without the
 * rule made a new folder in ~/src or $HOME, and 0 of 16 with it.
 * 38.2k: three lines in Asking for a decision (say which product, show what is
 * approved, an edit starts from the card as it stands). On the edit that left a
 * launch-posts approval saying only that the date moved (decide 8f00d9f4), 0 of
 * 8 cards without them kept the posts reachable and 8 of 8 with them did; the
 * other 20 decide freezes went from mean 0.59 to 0.64 at 2 reps each.
 * 38.6k: whatever an agent needs from a person comes as a card in the
 * conversation, never a command to run (Asking for a decision, Vault). On the
 * moment a Pinterest setup run needed a new account's email and password, 0 of
 * 10 Opus 5.5 replies without it asked through a card and 7 of 10 with it did;
 * replies offering to generate the password themselves went from 3 to 10.
 * 39k: the inline Vault card guidance raised correct replies to a reader
 * asking for a saved login from 0 of 8 to 7 of 8 in the guidance replay.
 * Both versions passed 8 of 8 when the agent needed the login itself and
 * 8 of 8 when the key was missing (overall p = 0.0113).
 * 39.3k: `[pass]` as the whole reply to a wake that gives the person nothing
 * new (Messaging). Opus 5.5 over thirteen guidance freezes, six of them real
 * wakes, at least 8 reps a side. On seven quiet wakes a clean pass went from 0
 * of 57 to 55 of 57, no case under 7 of 8: message, trigger, worker report, a
 * release already told, a place in the queue, and two results a lead had
 * already taken. On six wakes that carry news both versions told it every time
 * (53 of 53, 50 of 50). One quiet case has its status update answered as the
 * real command does; where the dry run refused it, the agent reported the
 * refusal and passed 2 of 8. All reps are graded under the final labels. A
 * shorter sentence passed 1 of 4 on the trigger, so "a check that found all
 * well" and "no words around it" earn their place.
 * 39.5k: `[internal]…[/internal]` around what an agent says before the outcome
 * on a wake (Messaging). Opus 5.6 over eighteen guidance freezes, 8 reps a
 * side. On four wakes where the agent works before it reports, runs with no
 * working note in plain sight went from 7 of 29 to 31 of 32. On the fourteen
 * others, results, questions, warnings and answers to a person stayed in the
 * open every time in both versions (112 of 112, 111 of 111).
 * 40.2k: a choice about something people see is a card of its designs (Asking
 * for a decision). Opus 5.5 over seven invented decide freezes, 8 reps a side:
 * on two versions of a page, a built screen to ship and a mock to build or
 * not, cards that were their designs went from 0 of 24 to 24 of 24; on a
 * refund policy, a deletion, a message's wording and a price, none was in
 * either version (32 of 32, 32 of 32). Opus 5.6 took the same forms, 21 of 21.
 * 40.7k: the Texting section. Opus 5.5 over five guidance freezes, 8 reps a side,
 * went from 32 to 37 of 40 (separated: better, p = 0.0243). Told of urgent news
 * for a person out with only their phone, 0 of 8 texted it without the section
 * and 8 of 8 did with it. On an urgent choice every rep still posts the decision
 * card, and 3 of 8 text the question as well. An earlier wording that did not
 * send questions to the card lost it in 7 of 8.
 */
export const GUIDANCE_MAX_CHARS = 40_700;
/** Each section body's budget, so detail stays in the reference `cast guide` serves. 4.4k: the designs paragraph of
 *  Asking for a decision, whose eval is the 40.2k entry above. */
export const GUIDANCE_SECTION_MAX_CHARS = 4_400;
