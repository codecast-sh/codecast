// The long markdown and message texts the render gallery shows, kept apart so
// renderGallery.ts reads as the list of rows.

export const MARKDOWN = `# Heading one
## Heading two
### Heading three

Prose with **bold**, *italic*, ~~struck~~, \`inline code\`, a [named link](https://example.com/docs), a bare URL https://github.com/codecast-sh/codecast/pull/42, ids ct-42 pl-7 sd-311 jx7bm3n, a mention @[Sarah Chen ct-42], a person @sarah, a date @[Thursday date:2026-10-22] and a label @[billing label:billing]. A line break<br>inside a paragraph.

1. First step with a continuation

   that runs onto a second paragraph
   - nested bullet
     - deeper bullet
2. Second step
10. Tenth step lines up with the first

- [x] done task
- [ ] open task

> A quote holding a list:
> - one
> - two

---

★ Insight ─────────────────────────────────────
The renderer picks a table layout from the text and the width it gets.
─────────────────────────────────────────────────

| Key | Value |
|---|---|
| region | us-east |
| replicas | 3 |

| Option | What happens |
|---|---|
| **Rebase** | Replays your commits on top of \`main\` so history stays flat and readable |
| Merge | Adds a merge commit; see ct-42 |

| Run | Model | p50 | p90 | p99 | errors | cost |
|---|---|--:|--:|--:|--:|--:|
| baseline | sonnet-5-5 | 120ms | 340ms | 900ms | 0 | $0.02 |
| candidate | haiku-5-5 | 118ms | 310ms | 870ms | 1 | $0.01 |

| Session | Pan 1 | Pan 2 | Makes |
|---|---|---|---|
| Butter chicken night | Chicken thighs browned, then simmered in tomato cream | Basmati rice with peas | 8 servings |
| Chili | Turkey or beef chili (6 qt holds a big batch) | | 10 cups |

\`\`\`ts
export function retry(n: number) {
  return Array.from({ length: n }, (_, i) => 2 ** i * 1000); // see https://codecast.sh/a/k3j9x2m4q8
}
\`\`\`

~~~sh
bun test lib/markdown.test.ts
~~~

\`\`\`
a fence with no language
\`\`\``;

export const REFS = `References alone on their own line draw as cards, and flow:review in a sentence is a pill, as is a message cited by its line, jx7bm3n:12-14.

cl-42:15-25

jx7bm3n:12

flow:change

jx7bm3n

![[doc:k17a2b3c4d5e6f7g8h9j0k1m2n3p4q5r]]

https://codecast.sh/a/k3j9x2m4q8

https://claude.ai/public/artifacts/2b4f8a1c-3d5e-4f60-9a7b-8c9d0e1f2a3b

https://github.com/codecast-sh/codecast/pull/42

[A captioned page](https://example.com/report)

A video file in image markdown plays in the cast player, captioned like an image:

![Setup, from the tour](https://media.codecast.sh/media/4d0722e7c34931c0b94d88c6ac7fde48fbebaa323a6c45ea0c602e46395ebb29.mp4)

A closed picture draws for people of its session's workspace and is a grey box for everyone else. This one was never uploaded, so it is always the grey box:

![A made-up chart](https://codecast.sh/i/0123456789abcdef0123456789abcdef)`;

export const HANDOFF = `# Handed off from jx7bm3n: iOS app performance tuning

Ran on Claude Code (opus).

This session continues that work.

## Brief

Startup is **1.2s** to first inbox row. The parser costs under 2ms per open.

- Keep the font preload
- Measure again after the next OTA

## Read more

The source transcript has 579 messages. Run \`cast read jx7bm3n 560:579\` for the end.

## Direction

Finish the Alerts tab profile.`;

export const PLAN = `Implement the following plan:

## Retry failed webhooks

1. **Queue.** Store each failed delivery with its attempt count and next run time.
2. **Worker.** Every 30s, send what is due; back off 2s, 4s, 8s, 16s with jitter.
3. **Stop rule.** A 410 Gone stops at once; anything else stops after five attempts.
4. **UI.** Each failed webhook shows its attempts and a Retry button.

| Step | Owner | Done when |
|---|---|---|
| Queue | API | rows land on failure |
| Worker | API | 16 tests green |`;
