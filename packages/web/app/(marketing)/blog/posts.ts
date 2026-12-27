import { PREVIEW_UNPUBLISHED, formatContentDate, isLive, type Publishing } from "../content/meta";

/**
 * Blog post registry: the one list the blog index, the post pages, the
 * sitemap, RSS and social cards all read. A post is an entry here plus its
 * body in content/<slug>.md, rendered by PostPage at /blog/<slug>; figures
 * the body places live in figures/<slug>.tsx.
 */

export type BlogPost = {
  slug: string;
  title: string;
  /** One-line standfirst shown on the index card and under the post title. */
  dek: string;
  author: string;
  /** YYYY-MM-DD; a future date holds the post back until then (content/meta.ts). */
  date: string;
  readingMinutes: number;
  /** The image the index shows for the post, under public/blog/<slug>/. */
  cover: { src: string; alt: string };
  /** The footer's second button, beside Start free; the GitHub org when unset. */
  next?: { href: string; label: string };
} & Publishing;

export const ALL_POSTS: BlogPost[] = [
  {
    slug: "hear-a-reply",
    title: "Have an agent's reply read aloud",
    dek: "Press the speaker on a reply and Codecast reads it to you, on the web, in the desktop app and on the iPhone. It skips code, hashes and keys, stops when you dictate or join a huddle, and is off until you turn it on.",
    author: "the codecast team",
    date: "2026-12-27",
    readingMinutes: 3,
    cover: { src: "/blog/hear-a-reply/reading.webp", alt: "A Codecast session with an agent's reply being read aloud and a stop button above the message box" },
  },
  {
    slug: "record-every-huddle",
    title: "Record every huddle without anyone pressing Record",
    dek: "A team admin can now have every new huddle record its video and audio from the start. Everyone in the call sees that it is recording and anyone can stop it, and if live transcription never starts, the transcript is read from the video.",
    author: "the codecast team",
    date: "2026-12-23",
    readingMinutes: 4,
    cover: { src: "/blog/record-every-huddle/in-call.webp", alt: "A Codecast huddle with three people, a red REC mark in the header and a thread line saying the team records every huddle" },
    next: { href: "/documentation/calls", label: "Read the calls guide" },
  },
  {
    slug: "start-an-agent-on-a-task",
    title: "Start an agent on a task in one click",
    dek: "Agents file follow-up tasks at the end of a session, and each one now has a Start button on its page and on its hover card. One press starts a session on the task with your usual agent, or resumes the session that already worked it, and the page stays where it is.",
    author: "the codecast team",
    date: "2026-12-14",
    readingMinutes: 4,
    cover: { src: "/blog/start-an-agent-on-a-task/hover-card.png", alt: "The hover card of a Codecast task, Find which of 6 commits broke main, with a Start button beside Open task" },
  },
  {
    slug: "start-a-session-from-your-screen",
    title: "Start a session from a screenshot or a screen recording",
    dek: "On the Mac desktop app, one shortcut frames part of your screen and opens a new session with the picture attached. And a screen recording can now go into a new session's composer before the session exists, so the agent gets your words with a frame of your screen at each line.",
    author: "the codecast team",
    date: "2026-12-08",
    readingMinutes: 5,
    cover: { src: "/blog/start-a-session-from-your-screen/shortcut-setting.png", alt: "Codecast desktop Settings, Keyboard shortcuts, with the New Session from Screenshot row not yet set" },
  },
  {
    slug: "what-each-person-is-driving-at",
    title: "Priorities: what each person is driving at, read from their own sessions",
    dek: "Once a day Codecast reads what you worked on and keeps a ranked list of the outcomes you are driving at, each with the milestones left and the live state of every session on them. You rank it, correct it and work from it on web and phone. It is still in development and on for our own team; here is what it shows us.",
    author: "the codecast team",
    date: "2026-12-01",
    readingMinutes: 6,
    draft: true,
    cover: { src: "/blog/what-each-person-is-driving-at/list.png", alt: "The Codecast Priorities page: a ranked list of priorities, each with its milestones and the state of the sessions on them" },
  },
  {
    slug: "a-board-on-every-call",
    title: "A board on every call, kept by the agent in the room",
    dek: "When an agent joins a Codecast huddle, the call gets a board, pinned on everyone's stage beside the faces. As people talk, the agent puts the conversation on it: the topics, the numbers it checked in the code, the options, what was decided and who owns what. Everyone edits the same board at once, and it stays with the call when the call ends.",
    author: "the codecast team",
    date: "2026-11-25",
    readingMinutes: 9,
    cover: { src: "/blog/a-board-on-every-call/cover.jpg", alt: "A Codecast board from a planning call: frames for the launch, why search is slow, options, what was decided, who does what and what is still open, with a published chart of search latency placed beside the notes" },
  },
  {
    slug: "the-software-factory",
    next: { href: "/documentation/workflows", label: "Read the workflows guide" },
    title: "The software factory",
    dek: "Codecast turns what your product reports, from errors and analytics to failing checks and evals, into a small set of problems, has a flow your team owns prove and fix each one, and brings you one card per change. Shipped fixes are watched, and anything that comes back reopens. Here is the whole loop on our own product, with one change from error to card.",
    author: "the codecast team",
    date: "2026-11-15",
    readingMinutes: 11,
    cover: { src: "/blog/the-software-factory/factory-loop.png", alt: "The Loop view of Codecast's Flows page: sources feeding signals, triage, build, the same checks for every change, and ship and watch, with the way back to signals underneath" },
  },

  {
    slug: "agents-in-your-own-chrome",
    next: { href: "/documentation/browser", label: "Read the browser guide" },
    title: "Your coding agent can check the page in your own Chrome",
    dek: "Codecast lets a coding agent open pages in the Chrome you already use, with your logins, in a background tab of its own. Its screenshots and the errors the page logged come back into the conversation, so you see what it saw without switching windows.",
    author: "the codecast team",
    date: "2026-11-11",
    readingMinutes: 5,
    cover: { src: "/blog/agents-in-your-own-chrome/pricing-reply.png", alt: "A Codecast conversation where Claude reports on the codecast.sh pricing page, with its screenshot of the page inline and the console error from the first load" },
  },
  {
    slug: "claude-code-history-on-day-one",
    next: { href: "/blog/claude-code-sessions", label: "Finding your Claude Code sessions" },
    title: "Your old Claude Code sessions, on the day you install Codecast",
    dek: "By the time most people try Codecast, they have months of Claude Code sessions sitting in files on their laptop. When you sign in on a machine, Codecast now uploads all of them in the background. The ones from the past week go in your inbox. The rest are in search and open in full, from the first day.",
    author: "the codecast team",
    date: "2026-11-08",
    readingMinutes: 4,
    cover: { src: "/blog/claude-code-history-on-day-one/search-older.png", alt: "Codecast search results from September, all in the codecast project, one matched by its title Hibernated badge placement and one by its summary" },
  },
  {
    slug: "claude-code-from-your-phone",
    next: { href: "/blog/claude-code-sessions", label: "Finding your Claude Code sessions" },
    title: "Answering Claude Code from your phone",
    dek: "You start Claude Code in a terminal on your laptop, give it a job, and walk away. Codecast's iPhone app shows you that session, lets you answer its questions and approve its edits, and sends your next message to the same terminal, as if you had typed it there.",
    author: "the codecast team",
    date: "2026-11-02",
    readingMinutes: 5,
    cover: { src: "/blog/claude-code-from-your-phone/permission.png", alt: "A Permission Required card in the Codecast iPhone app: Claude Code asks to run a Bash command, with Approve and Deny buttons" },
  },
  {
    slug: "claude-code-cursor-codex",
    next: { href: "/blog/claude-code-sessions", label: "Finding your Claude Code sessions" },
    title: "Claude Code, Cursor and Codex on the same project",
    dek: "Plenty of people run more than one coding agent on a project: Cursor for one piece, Claude Code for another, Codex for a second look. Codecast puts the sessions from each in one list, shows what each one said and did, and can move a conversation from Claude Code to Codex so the second agent picks up with the whole history.",
    author: "the codecast team",
    date: "2026-10-30",
    readingMinutes: 5,
    cover: { src: "/blog/claude-code-cursor-codex/switch-agent.png", alt: "The Switch agent list in codecast: Claude marked current, Codex, OpenCode, pi and Grok available, Cursor and Muse Spark marked can't rebuild history" },
  },
  {
    slug: "claude-code-sessions",
    next: { href: "/blog/undo-with-a-history", label: "Undo, with a history you can see" },
    title: "Finding, naming and reopening your Claude Code sessions",
    dek: "Claude Code keeps every session as a file on the machine that ran it, named by a random id. Codecast collects those sessions, and the ones from Codex, Cursor and Gemini, from every computer you use into one list. You can search what was said in them, give them names, read the whole transcript with the code it changed, and send the next message to any of them.",
    author: "the codecast team",
    date: "2026-10-27",
    readingMinutes: 6,
    cover: { src: "/blog/claude-code-sessions/search.png", alt: "Codecast search for standard input, filtered to my prompts in the past week, finding the session Word count: --top N flag" },
  },
  {
    slug: "undo-with-a-history",
    next: { href: "/blog/the-chart-in-the-reply", label: "The chart in the reply" },
    title: "Undo, with a history you can see",
    dek: "Running several agents means a lot of small moves: pin this one, file that one as done, rename a third, stash a fourth. In Codecast every one of them can be taken back with ⌘Z, and ⌘⌥Z opens the list of what you did in this window, with a button to go back to any point in it.",
    author: "the codecast team",
    date: "2026-10-21",
    readingMinutes: 5,
    cover: { src: "/blog/undo-with-a-history/timeline-three.png", alt: "The Undo history card in codecast: three changes to a session, newest first, under a line marked NOW" },
  },
  {
    slug: "the-chart-in-the-reply",
    next: { href: "/blog/the-questions-your-agents-save-for-you", label: "The questions your agents save for you" },
    title: "The chart in the reply",
    dek: "Some findings are a shape: sixteen numbers where four stand out, five versions of one line of UI. In Codecast an agent can put that shape in its reply as a chart, a table or a mockup, drawn right in the conversation, so you see it before you read the paragraph explaining it.",
    author: "the codecast team",
    date: "2026-10-18",
    readingMinutes: 5,
    cover: { src: "/blog/the-chart-in-the-reply/per-core-canvas.png", alt: "An agent's reply in codecast with a bar chart of per-core load: four efficiency cores at 100 percent, twelve performance cores under half" },
  },
  {
    slug: "the-questions-your-agents-save-for-you",
    next: { href: "/blog/the-task-your-agent-reports-to", label: "The task your agent reports to" },
    title: "The questions your agents save for you",
    dek: "Run several agents and each one will, sooner or later, need you to choose. Codecast lets an agent write that choice up as a card, put it in one queue with every other agent's, and wait. You answer the lot in one sitting, and each agent picks up from your answer.",
    author: "the codecast team",
    date: "2026-10-15",
    readingMinutes: 6,
    cover: { src: "/blog/the-questions-your-agents-save-for-you/card-in-thread.png", alt: "An answered decision card inside the agent's conversation in codecast, with its question and both options" },
  },
  {
    slug: "the-task-your-agent-reports-to",
    next: { href: "/blog/this-post-wrote-itself", label: "The trigger that writes this blog" },
    title: "The task your agent reports to",
    dek: "A chat thread is a bad place to keep track of work. Codecast gives every piece of work a page of its own, where the agents working on it leave their notes, their evidence and their status, and where a plan gathers the tasks that belong together.",
    author: "the codecast team",
    date: "2026-10-10",
    readingMinutes: 6,
    cover: { src: "/blog/the-task-your-agent-reports-to/task-page.png", alt: "A task page in codecast, created by an agent, with its status track" },
  },
  {
    slug: "codecast-in-the-cloud",
    next: { href: "/features/cloud", label: "The cloud machines page" },
    title: "Codecast in the cloud",
    dek: "Every cloud feature, end to end: a host in your own AWS account that starts from your uncommitted work, carries your agent config and logins, mirrors its edits back to your laptop, takes whole batches of running sessions mid-flight, and sleeps when nothing is happening.",
    author: "the codecast team",
    date: "2026-10-07",
    readingMinutes: 14,
    cover: { src: "/blog/codecast-in-the-cloud/cover.png", alt: "What moves between your laptop and a cloud machine: new sessions, your agent setup, sign-ins, live edits, running sessions, the browser and screen" },
  },
  {
    slug: "the-tree-at-the-end-of-every-turn",
    next: { href: "/blog/one-repository-twenty-checkouts", label: "Workspaces, the previous post" },
    title: "The tree at the end of every turn",
    dek: "A transcript shows the edits an agent made with its editing tools. It never sees what a shell command, a formatter or a person changed. With Rewind turned on, codecast records the whole working tree at the end of every turn, as git commits you can diff and rewind to.",
    author: "the codecast team",
    date: "2026-10-07",
    readingMinutes: 6,
    cover: { src: "/blog/the-tree-at-the-end-of-every-turn/cover.png", alt: "cast diff --turns listing a session's 64 turn snapshots" },
  },
  {
    slug: "field-manual",
    cover: { src: "/blog/field-manual/inbox-hero.webp", alt: "The codecast inbox beside an open conversation" },
    title: "The codecast field manual: running a company of agents",
    dek: "The org your agents report into, the inbox that sorts them by who acts next, moving a live conversation from Claude to Codex without losing a word, and ten things only codecast does. Thirteen chapters, with the real product on every page.",
    author: "the codecast team",
    date: "2026-10-06",
    readingMinutes: 4,
  },
  {
    slug: "fewer-bigger-jumps",
    next: { href: "/blog/an-inbox-for-your-agents", label: "An inbox for your agents" },
    cover: { src: "/blog/fewer-bigger-jumps/cover.png", alt: "Sixteen small hops against one coiled leap and three shrinking corrections" },
    title: "Fewer, bigger jumps",
    dek: "When you work with coding agents, tokens are cheap and your attention is not. Ask for a leap that lands near the goal, close the gap in shrinking corrections, and spend the time it buys on the next leap.",
    author: "the codecast team",
    date: "2026-10-04",
    readingMinutes: 7,
  },
  {
    slug: "one-repository-twenty-checkouts",
    next: { href: "/blog/agents-that-talk-to-each-other", label: "When agents share a checkout" },
    cover: { src: "/blog/one-repository-twenty-checkouts/worktrees-tab.png", alt: "The repository's Worktrees tab: each checkout with its branch, port and sessions" },
    title: "One repository, twenty checkouts",
    dek: "Running several agents at once is easy until two of them edit the same file. Codecast gives each one its own worktree, with the env files, dependencies and a port of its own, from one switch when you start the session.",
    author: "the codecast team",
    date: "2026-10-04",
    readingMinutes: 5,
  },
  {
    slug: "what-your-team-sees",
    next: { href: "/documentation/team-sessions", label: "Team sessions guide" },
    cover: { src: "/blog/what-your-team-sees/page-top.png", alt: "The sharing page: what a team can see of your sessions" },
    title: "What your team sees",
    dek: "Sharing your Claude Code sessions with a team is a great idea right up to the session where you pasted a customer's data. Codecast answers with two dials, a preview before every share, and one settings page that shows the whole picture.",
    author: "the codecast team",
    date: "2026-09-24",
    readingMinutes: 6,
  },
  {
    slug: "the-pull-request-that-knows-its-sessions",
    next: { href: "https://github.com/codecast-sh/codecast", label: "View on GitHub" },
    cover: { src: "/blog/the-pull-request-that-knows-its-sessions/pr-checks.png", alt: "A pull request in codecast with its checks and sessions" },
    title: "The pull request that knows its sessions",
    dek: "When agents write most of the code, a pull request is the end of a conversation you were not in. Codecast keeps the two attached: every PR carries its checks, its reviews, and the sessions that made it, and a review can wake the agent that owns it.",
    author: "the codecast team",
    date: "2026-09-17",
    readingMinutes: 6,
  },
  {
    slug: "agents-that-talk-to-each-other",
    cover: { src: "/blog/agents-that-talk-to-each-other/message-card.png", alt: "A message card one agent sent another" },
    title: "Agents that talk to each other",
    dek: "A Claude Code agent shipped a change that silently stalled 27 transcripts. A Codex agent in the same checkout found it, fixed it, and told the first one. No human relayed a word.",
    author: "the codecast team",
    date: "2026-09-10",
    readingMinutes: 6,
  },
  {
    slug: "a-url-for-everything-your-agent-makes",
    cover: { src: "/blog/a-url-for-everything-your-agent-makes/published-page.png", alt: "A page an agent published from a codecast session, version menu open" },
    title: "A URL for everything your agent makes",
    dek: "Reports, dashboards, design proposals — agents produce them daily, and chat transcripts bury them. Codecast turns a file into a live page with versions, comments, and a link you can actually send.",
    author: "the codecast team",
    date: "2026-08-30",
    readingMinutes: 5,
  },
  {
    slug: "this-post-wrote-itself",
    cover: { src: "/blog/this-post-wrote-itself/trigger-card.png", alt: "The weekly trigger that wrote this blog" },
    title: "This post wrote itself (on a schedule)",
    dek: "Codecast triggers run full agent sessions on a timer. The proof is this blog: last week's post and this one were both written, unattended, by runs of the same weekly trigger.",
    author: "the codecast team",
    date: "2026-08-22",
    readingMinutes: 5,
  },
  {
    slug: "your-agents-forget-your-team-does-not",
    cover: { src: "/blog/your-agents-forget-your-team-does-not/search.png", alt: "Search across the team's agent sessions" },
    title: "Your agents forget. Your team doesn't have to.",
    dek: "Every agent session is a problem being solved out loud, and then the terminal closes. Codecast keeps the record searchable — so the next agent, or the next person, starts from the answer.",
    author: "the codecast team",
    date: "2026-08-15",
    readingMinutes: 5,
  },
  {
    slug: "an-inbox-for-your-agents",
    cover: { src: "/blog/an-inbox-for-your-agents/workspace-feed.png", alt: "The inbox of agent sessions, sorted by who needs you" },
    title: "An inbox for your agents",
    dek: "Agents don't fail loudly. They finish, or stall, and wait for you to notice. The inbox makes the waiting visible — every session, every machine, sorted by who needs you.",
    author: "the codecast team",
    date: "2026-08-08",
    readingMinutes: 5,
  },
  {
    slug: "git-blame-for-ai-agents",
    cover: { src: "/blog/git-blame-for-ai-agents/blame-sessions.png", alt: "A file in codecast with Blame set to Sessions, naming the conversation behind each line" },
    title: "git blame for AI agents",
    dek: "When an agent writes the line, the author column goes blank. Codecast's blame fills it back in, with the conversation that wrote it.",
    author: "the codecast team",
    date: "2026-07-20",
    readingMinutes: 6,
  },
];

/** The posts readers see, newest first. */
export const POSTS: BlogPost[] = ALL_POSTS.filter((p) => isLive(p, p.date));

/** A post by slug: live posts, or any post on a dev server. */
export function getPost(slug: string): BlogPost | undefined {
  return (PREVIEW_UNPUBLISHED ? ALL_POSTS : POSTS).find((p) => p.slug === slug);
}

export function postDateLabel(post: BlogPost): string {
  return formatContentDate(post.date);
}
