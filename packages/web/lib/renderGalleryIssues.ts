// An issue in a message, in every address form the reader knows
// (shared/contracts/issueLinks): each tracker's own logo and the issue's name,
// opening the issue in its tracker. Every address stands alone on a line and
// again inside a sentence, a named link keeps its words, and an address on a
// host nobody can tell from any other site stays the plain link it was.
// Kaneo has no row: its address is a secret the server never hands out.

/** One address per form: GitHub (and a comment anchor), Linear (with and without its slug), Jira (browse, and the board's side panel) and Basecamp (a to-do, a card). */
export const GALLERY_ISSUE_ADDRESSES = [
  "https://github.com/codecast-sh/codecast/issues/668",
  "https://github.com/codecast-sh/codecast/issues/668#issuecomment-4310021",
  "https://linear.app/codecast/issue/COD-142",
  "https://linear.app/codecast/issue/COD-142/the-issue-link-in-its-trackers-logo",
  "https://acme.atlassian.net/browse/PROJ-7",
  "https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-7",
  "https://3.basecamp.com/3999999/buckets/12345678/todos/987654321",
  "https://3.basecamp.com/3999999/buckets/12345678/card_tables/cards/987654321",
] as const;

/** A self-hosted tracker on a host of its own: not recognised, so a plain link. */
export const GALLERY_UNKNOWN_ISSUE_ADDRESS = "https://jira.example.com/browse/PROJ-7";

/** A named link with code inside it, and one long enough to wrap in a narrow column (a phone's, a chat's). */
export const GALLERY_NAMED_CODE_LINK = `[\`COD-142\` and its \`parseIssueLink\` reader](${GALLERY_ISSUE_ADDRESSES[2]})`;
export const GALLERY_NAMED_LONG_LINK = `[the issue that tracks every place a message names an issue by its address, so each one can read as its tracker's own link and wrap like the words around it](${GALLERY_ISSUE_ADDRESSES[0]})`;

/** A Jira key that is also the shape of one of our own ids, and words that name some other issue than the one that opens. */
export const GALLERY_OWN_ID_LINK = "[SD-12](https://acme.atlassian.net/browse/SD-12)";
export const GALLERY_MISNAMED_LINK = `[acme/app#12](${GALLERY_ISSUE_ADDRESSES[0]})`;

export const ISSUE_LINKS = [
  "An issue's address becomes its tracker's link: the tracker's logo and the issue's name, opening it in its own tracker. Alone on a line and in a sentence it is the same link.",
  ...GALLERY_ISSUE_ADDRESSES.flatMap((url) => [url, `The fix is described in ${url} if you want the details.`]),
  `A named link keeps its words, with the logo in front: [the bug report](${GALLERY_ISSUE_ADDRESSES[0]}).`,
  `A named link keeps the code in its words: see ${GALLERY_NAMED_CODE_LINK} for the details.`,
  `A long named link wraps with its sentence, ${GALLERY_NAMED_LONG_LINK}, and the sentence goes on after it.`,
  "A Jira key that looks like one of our ids opens Jira, alone on a line and in a sentence:",
  GALLERY_OWN_ID_LINK,
  `The same in a sentence: ${GALLERY_OWN_ID_LINK}.`,
  `Words that name another issue give way to the name of the one that opens: ${GALLERY_MISNAMED_LINK}.`,
  "An address we cannot tell from any other site stays a plain link:",
  GALLERY_UNKNOWN_ISSUE_ADDRESS,
  `The same in a sentence: ${GALLERY_UNKNOWN_ISSUE_ADDRESS}.`,
].join("\n\n");
