#!/usr/bin/env python3
"""The weekly reads that sit beside monitor.py's table (the trigger's step 3b).

    python3 packages/evals/org-comms/weekly_checks.py [--days 7] [--skip-export]

Run it after monitor.py, which leaves its exports in
$CODECAST_EVALS_HOME/org-comms/export. It prints five counts and writes them
to runs/<today>/checks.json; it never prints message text from a DM.

- DM cap (chat.ts enforceAgentPostQuota, lib/chatQuota.ts): every
  chat_agent_quota row in a DM bucket ("since:<ts of the newest person line>")
  that reached 30 lines or 5 roots inside the window, and for each, hours from
  the person's last line to the row's last count. Counts only.
- Saw-guidance split: noise and idle labels from monitor.py's labels.json, by
  whether the sender's injection record carries `org: true`.
- Cut starts: Claude Code session starts whose block was too long to be shown whole.
- Exact repeats: the same <session-message> text into the same session more
  than once in the window, by sender kind, with the top three texts' openings.
- Outside messages to workers: messages into a session's worker from outside
  its tree, with replies counted apart, and up to 20 cases to read.
"""
import argparse, collections, datetime, hashlib, json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import monitor  # noqa: E402

POSTS, ROOTS = 30, 5
# Workflows a person runs on their own change; the rest are Line work.
FLOW_KINDS = {"change", "quick-change", "check", "review", "ship_now", "land_model", "build", "personal", "workflow", "deploy", "ship", "judge", "intent", "eval"}


def dm_cap(exp, since_ms):
    chans = {r["_id"]: r.get("kind") for r in monitor.load_jsonl(os.path.join(exp, "chat_channels.jsonl"))}
    hits = []
    for r in monitor.load_jsonl(os.path.join(exp, "chat_agent_quota.jsonl")):
        m = re.match(r"(post|root):([^:]+):(.+)$", r["key"])
        if not m or r["updated_at"] < since_ms or chans.get(m.group(2)) != "dm": continue
        kind, chan, poster = m.groups()
        limit = POSTS if kind == "post" else ROOTS
        if r["count"] < limit: continue
        b = r["bucket"]
        person = int(b[6:]) if b.startswith("since:") else None
        hits.append({"kind": kind, "channel": chan, "poster": poster, "bucket": "since" if person is not None else "day",
                     "person_ever": bool(person), "hours_since_person": round((r["updated_at"] - person) / 3.6e6, 1) if person else None})
    return {
        "posts_at_cap": sum(h["kind"] == "post" for h in hits),
        "roots_at_cap": sum(h["kind"] == "root" for h in hits),
        "channels": len({h["channel"] for h in hits}),
        "posters": len({h["poster"] for h in hits}),
        "no_person_ever": sum(not h["person_ever"] and h["bucket"] == "since" for h in hits),
        "day_fallback": sum(h["bucket"] == "day" for h in hits),
        "person_within_hour": sum(h["hours_since_person"] is not None and h["hours_since_person"] <= 1 for h in hits),
        "hours_since_person": sorted(h["hours_since_person"] for h in hits if h["hours_since_person"] is not None),
    }


def sender_kind(conv, runs, primaries):
    if not conv: return "other"
    run = runs.get(conv.get("workflow_run_id") or "") or primaries.get(conv["_id"])
    if run: return "flow station" if run.get("workflow_name") in FLOW_KINDS else "Line"
    if conv.get("standing_role_id") or conv.get("org_role_id"): return "role routine"
    return "other"


def repeats(exp, since_ms, user):
    convs = {r["_id"]: r for r in monitor.load_jsonl(os.path.join(monitor.HOME, "lineage.jsonl"))}
    runs, primaries = {}, {}
    for r in monitor.load_jsonl(os.path.join(exp, "workflow_runs.jsonl")):
        runs[r["_id"]] = r
        if r.get("primary_conversation_id"): primaries[r["primary_conversation_id"]] = r
    groups = collections.defaultdict(list)
    for r in monitor.load_jsonl(os.path.join(exp, "pending.jsonl")):
        if r["_creationTime"] < since_ms or r.get("from_user_id") != user: continue
        c = r.get("content") or ""
        if not c.startswith("<session-message"): continue
        body = re.sub(r"^<session-message[^>]*>\s*", "", c)
        groups[(r["conversation_id"], body)].append(r)
    by_kind, texts = collections.Counter(), collections.Counter()
    total = 0
    for (_, body), rows in groups.items():
        if len(rows) < 2: continue
        extra = len(rows) - 1
        total += extra
        by_kind[sender_kind(convs.get(rows[0].get("from_conversation_id") or ""), runs, primaries)] += extra
        texts[body.strip().splitlines()[0][:90] if body.strip() else ""] += extra
    return {"total": total, "by_kind": dict(by_kind), "top": texts.most_common(3)}


def guidance_split(run_dir, exp):
    """noise and idle (asked-for results left out, as in monitor.py's table)
    by whether the sender's injection record carries `org: true`, which CLIs
    that write it set; labels.json is monitor.py's, one row per pending id."""
    inj = monitor.load_injections(os.path.join(exp, "injections.jsonl"))
    with_org = sum(1 for v in inj.values() if v.get("org") is not None)
    path = os.path.join(run_dir, "labels.json")
    if not os.path.exists(path): return {"records_with_org": with_org, "split": None}
    sender = {r["_id"]: r.get("from_conversation_id") for r in monitor.load_jsonl(os.path.join(exp, "pending.jsonl"))}
    idle = lambda x: x.get("readable") and not x.get("urgent") and x.get("effect") != "changed" and not (x.get("kind") == "result" and x.get("solicited"))
    split = collections.defaultdict(collections.Counter)
    for l in json.load(open(path)):
        if l.get("rel") in ("huddle-feed", "system"): continue
        rec = inj.get(sender.get(l["id"]) or "")
        g = "no record" if not rec else "org" if rec.get("org") else "no org" if rec.get("org") is not None else "record without org"
        split[g]["n"] += 1
        split[g]["noise"] += bool(l.get("noise"))
        split[g]["idle"] += bool(idle(l))
    return {"records_with_org": with_org, "split": {k: dict(v) for k, v in split.items()}}


def cut_starts(exp, since_ms):
    """Claude Code session starts in the window whose recorded block was past
    what it shows whole: the agent got a 2KB preview, which ends in the roles
    list before any of the guidance. The client comes from the lineage cache,
    which holds sessions older than the window too (a resume rewrites an old
    session's record). Other clients are counted apart, and so are sessions
    older than the cache, as `unknown`."""
    client = {r["_id"]: r.get("agent_type") for r in monitor.load_jsonl(os.path.join(monitor.HOME, "lineage.jsonl"))}
    starts, cut = collections.Counter(), 0
    for c, v in monitor.load_injections(os.path.join(exp, "injections.jsonl")).items():
        # A record with `parts` says `org: false` for a cut block as well as an
        # absent one; the part that carries the block being `over` tells them apart.
        org_cut = any(p.get("over") and p.get("name") != "rest" for p in v.get("parts") or [])
        if not (v.get("org") or org_cut) or (v.get("injected_at") or 0) < since_ms: continue
        starts[client.get(c) or "unknown"] += 1
        cut += client.get(c) == "claude_code" and not monitor.shown_whole(v, "claude_code")
    return {"starts": starts.pop("claude_code", 0), "cut": cut, "other_clients": dict(starts)}


def outside_workers(exp, since_ms, user):
    """Messages from `user`'s sessions into a worker from outside its tree (the
    tree is everything under one top session). A role's session and a workflow
    station have a lead too, but are not counted as workers.

    The export holds only what `user`'s sessions sent, so who wrote first is
    known only for `user`'s own workers: `replies` went to a worker that had
    written to the sender in the window, `unopened` to one that had not. A
    message to a teammate's worker is `teammate_workers` and says nothing about
    that. `own_workers` is the messages into `user`'s workers; `own_unplaced` of
    them have a sender or a line that runs off the lineage cache, so they could
    be inside or outside. `unknown_recipient` is not known to be to a worker.
    `unopened_cases` is up to 20 to read, one per pair and only delivered ones:
    `cast read <read>` opens the worker at that message. A worker that wrote to
    the sender only before the window is in there too."""
    convs = {r["_id"]: r for r in monitor.load_jsonl(os.path.join(monitor.HOME, "lineage.jsonl"))}
    runs = {r["_id"]: r for r in monitor.load_jsonl(os.path.join(exp, "workflow_runs.jsonl"))}
    for c in convs.values(): c["workflow_spawner"] = runs.get(c.get("workflow_run_id") or "", {}).get("spawner_conversation_id")

    def top(c):
        seen = set()
        while c and monitor.lead(c) and c["_id"] not in seen:
            seen.add(c["_id"])
            c = convs.get(monitor.lead(c))
        return c["_id"] if c and c["_id"] not in seen else None

    rows = [r for r in monitor.load_jsonl(os.path.join(exp, "pending.jsonl"))
            if r["_creationTime"] >= since_ms and r.get("from_user_id") == user and re.match(r'<session-message from="(?!unknown"|codecast")', r.get("content") or "")]
    n = dict.fromkeys(["messages", "unknown_recipient", "teammate_workers", "own_workers", "own_unplaced", "outside", "replies", "unopened"], 0)
    n["messages"] = len(rows)
    wrote, cases = set(), {}
    for r in sorted(rows, key=lambda r: r["_creationTime"]):
        a, b = r.get("from_conversation_id"), r["conversation_id"]
        s, w = convs.get(a), convs.get(b)
        opened = (b, a) in wrote
        wrote.add((a, b))
        if not w: n["unknown_recipient"] += 1; continue
        if not monitor.lead(w) or w.get("standing_role_id") or w.get("workflow_run_id"): continue
        if w.get("user_id") != user: n["teammate_workers"] += 1; continue
        n["own_workers"] += 1
        ts, tw = top(s), top(w)
        if not ts or not tw: n["own_unplaced"] += 1; continue
        if ts == tw: continue
        n["outside"] += 1
        n["replies" if opened else "unopened"] += 1
        if not opened and r.get("echo_message_id") and r.get("status") == "delivered":
            cases.setdefault((a, b), {"read": f"{b}#msg-{r['echo_message_id']}", "from": a, "to": b, "worker_top": tw})
    picked = sorted(cases.values(), key=lambda c: hashlib.sha256(c["read"].encode()).hexdigest())[:20]
    return {**n, "unopened_cases": picked}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--user", default=os.environ.get(monitor.USER_ENV))
    ap.add_argument("--skip-export", action="store_true")
    a = ap.parse_args()
    if not a.user: a.user = json.load(open(monitor.BASELINE)).get("user")
    exp = os.path.join(monitor.HOME, "export")
    if not a.skip_export:
        monitor.convex_data("chat_agent_quota", 0, os.path.join(exp, "chat_agent_quota.jsonl"))
        monitor.convex_data("chat_channels", 0, os.path.join(exp, "chat_channels.jsonl"))
    # The message and session exports are monitor.py's, so the window is theirs.
    since = monitor.export_since(exp, a.days)
    run_dir = os.path.join(monitor.HOME, "runs", datetime.date.today().isoformat())
    os.makedirs(run_dir, exist_ok=True)
    out = {"dm_cap": dm_cap(exp, since), "repeats": repeats(exp, since, a.user), "guidance": guidance_split(run_dir, exp), "cut_starts": cut_starts(exp, since), "outside_workers": outside_workers(exp, since, a.user)}
    json.dump(out, open(os.path.join(run_dir, "checks.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
