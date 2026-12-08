## Where this came from

Each of us drives several things at once, each lasting somewhere between a day and a month: cutting deploy time, a release that has to land, a bug class that keeps coming back. Codecast already tracked the pieces. A session knows what it is doing, a task knows whether it is done, a pull request knows whether it merged. Nothing held the level above them, the outcome all those pieces are for.

So people rebuilt that picture by hand. One of us started a session three or four times a week that amounted to "here were my goals, how close are we?", and each one read the transcripts again from scratch. One of those audits, on November 24, took six agents. Priorities is the version of that session Codecast keeps for you.

Priorities is still in development. It is a workspace feature that is off by default, and for now only Codecast staff can switch it on for a team. It runs on our own team every day, and everything below is what it shows us. If you want it on yours, [ask us](/support).

## A list Codecast writes from your own sessions

Once a day Codecast reads what you did since the last time: the messages you typed, the state your sessions pinned, action items from calls you joined, and the tasks and pull requests those sessions touched. From that it keeps a short ranked list of what you are driving at. Each priority gets a title, a one-line summary and a critical path of three to six milestones, the 80/20 that makes it done. Smaller follow-ups go under it as polish.

It describes, it does not assign. Nothing on the list is work Codecast invented, and the rules it works by are specific about what does not count. A recurring duty, like a daily digest or a triage seat, is never a priority. A bounded fix with a known answer is a task, however many sessions its workflow fanned out. A new version or the next design round of the same work stays in the same priority instead of starting a new one. Sessions a workflow starts for its own steps (review, proof, fix) are kept off the list entirely.

![The Priorities page in Codecast with the Codecast workspace shown and two others hidden: a filter line reading 43 of 130, a Helping on row, a row of counts for You (25 needing you, 2 working, 8 sleeping), then priorities 1 to 3 (Sharded engine release, Cut deploy time dramatically, No stray session folders) each with its milestones listed underneath and a strip of daily activity on the right](/blog/what-each-person-is-driving-at/list.png#wide "Our own list on codecast.sh, with the Codecast workspace shown and the other two hidden. Each milestone carries the mark of the sessions working on it. We painted out the name of one hidden workspace, which belongs to another company.")

The page is at **Priorities** in the web app, and teams that have the feature open their inbox on a Priorities view by default. Each row is a priority in rank order with ten days of activity on the right. Under it, every milestone carries the same mark its sessions carry in the inbox: a ringed dot when a session on it needs you, a green dot while one is working, a moon when it is sleeping on something, a check when it is finished. A pencil means nobody is on it yet, and pressing it opens the composer for a new session already linked to that milestone. Send stays yours.

The counts on each person's heading (25 milestones need you, 2 working, 8 sleeping, in the shot above) are filters: click one and the list narrows to those milestones.

## One priority, everything under it

Clicking a priority opens its own page. A bar per day shows how much you worked on it. Each milestone opens to the sessions on it, each with its live state, then its tasks, its pull requests and the branches its sessions left.

![The page for the priority Cut deploy time dramatically: a bar chart of activity from Nov 22 to today, a linked plan at 1 of 7, then the milestone Codecast runs its own CI and releases expanded to show six sessions (one needing you, three working, two sleeping), seven tasks, one open pull request and five branches](/blog/what-each-person-is-driving-at/priority-page.png#wide "One of our priorities. The first milestone has six sessions on it: one needs a person, three are working and two are sleeping.")

A milestone with tasks is done when its tasks are. A milestone without tasks is judged from its sessions and pull requests, and a closed session whose commit is on main reads as shipped. When the last critical milestone is done, the priority is done, and it moves out of the ranked list into a Completed timeline at the bottom of the page, newest first, with this week's and this month's counts. A completed priority stays fully usable from there: uncheck a milestone and it goes back into the ranked list.

## Your call wins

The daily pass proposes. What you set stays set. Drag a priority to a new rank (or focus its rank and use the arrow keys) and later passes keep your order. Hovering a rank says who placed it: "ranked by AI" until you move it, "you placed it" after. The same holds for a milestone you renamed, marked done, moved between critical path and polish, or dropped, and for a session you moved to another priority.

When the pass gets something wrong in a way a drag cannot fix, **Correct…** on a priority's page asks "What did it get wrong?" You write it in your own words, and every later pass reads it. The corrections are listed on the priority's page.

## Finding your way around a long list

The list one of us sees holds 130 priorities across three workspaces, teammates' included, so most of the last week's work went into getting around a list that long.

```cards 300
![The Filter menu on the Priorities page, showing counts per option: Status (Active 43, Completed 27, Set aside 0, Quiet 9), Milestones (Needs you 8, Error 0, Working 1, Shipping 0, Finished 7, Sleeping 5, Idle 3, Nobody on it 27) and More (Open critical milestones 32, Has a plan 8)](/blog/what-each-person-is-driving-at/filters.png)
Part of the Filter menu. Every option shows how many priorities it would leave.
```

- **Filters** by person, workspace, status, milestone state, open critical milestones and whether there is a plan, plus a search over priority and milestone titles. Each option shows its count. When anything narrows the list, a line at the top says "43 of 130" and what is hiding the rest, with a Clear. Your filters and sort are remembered.
- **Sorts**: rank (the default), recent activity, needs you first, most open critical milestones, newest. Dragging to re-rank works under rank.
- **Folds**: each workspace and person folds to its heading and count, and Collapse all folds everything.
- **The keyboard**: kbd:j and kbd:k (or the arrows) move between priorities and milestones, kbd:Enter opens what is focused, kbd:o resumes a milestone's live session, kbd:s starts a session on it, kbd:/ searches, kbd:Esc clears the focus.
- **Teammates**: in a team workspace you see your teammates' priorities too, under their names, wherever you could already see their sessions. A **Helping on** row at the top lists your own sessions that sit on someone else's priority.

It also got faster. On the busy test account we measure it against, a clock tick used to re-render all 112 rows and renaming one priority cost 224 row renders. Now a tick re-renders no rows and a rename re-renders one.

## In the inbox and on the phone

A session that belongs to a priority shows it on its inbox card as a chip with the rank and title, such as "#2 Cut deploy time dramatically". Hovering the chip shows the priority, and clicking it opens the priority's page. The inbox can also be filtered to the sessions on your top 3, 5 or 10 priorities.

The iPhone app has the same list and the same priority page as native screens, with the search, filter sheet, sort, folds and Completed timeline the web has.

## What it is not

Priorities is per person, one level deep, and inside one workspace. It does not nudge you, and it does not tell anyone what to work on next. A priority can name the company goal it serves, but the goals page is unchanged. It is a view over work that already exists, so turning it off leaves your sessions, tasks and pull requests exactly as they were.
