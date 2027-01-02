#!/usr/bin/env python3
"""How agent sessions talk to each other, measured from prod.

One run reads the queued messages between one person's sessions over a window,
places each sender against its recipient (parent, worker, sibling, unrelated
peer, huddle feed), reads a random sample inside the recipient's transcript and
has a model label what each message did, then writes one report beside the
earlier ones so a change shows as a moved number.

Everything real (exports, transcripts read, labels, reports, the baseline)
lives in $CODECAST_EVALS_HOME/org-comms (default ~/.local/share/codecast/evals),
never in git: this repo is public. The study this continues:
docs/architecture/agent-comms.md.

    python3 packages/evals/org-comms/monitor.py [--days 7] [--sample 120]
        [--user <users id>] [--account <profile>] [--model <id>] [--skip-export]

Whose sessions to read is a Convex users id, given as --user or in
$CODECAST_ORG_COMMS_USER, else the baseline's own user; it is never written in this file. The first column
of every report is $CODECAST_EVALS_HOME/org-comms/baseline.json (the
2026-10-06 measurement); the run stops before it exports anything when that
file is absent.
"""
import argparse, collections, datetime, glob, json, os, random, re, statistics, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
HERE = os.path.dirname(os.path.abspath(__file__))
# AC3's gap as delivery enforces it today (3 minutes until Oct 22, 1 since).
CONTEXT_GAP_MS = int(re.search(r"CONTEXT_MIN_GAP_MS = ([\d_]+)", open(os.path.join(REPO, "packages/convex/convex/lib/sessionDelivery.ts")).read()).group(1).replace("_", ""))
HOME = os.path.join(os.environ.get("CODECAST_EVALS_HOME") or os.path.expanduser("~/.local/share/codecast/evals"), "org-comms")
HARNESS = os.path.join(REPO, "packages/cli/scripts/prompt-dry-run.ts")
BASELINE = os.path.join(HOME, "baseline.json")
USER_ENV = "CODECAST_ORG_COMMS_USER"


def convex_data(table, since_ms, out, fields=None, where=None):
    """Every row of a prod table created since `since_ms`, paged by export.ts
    (`convex data` returns the newest N rows, which on a busy week is less than
    the window asked for). It fails rather than leave a short file. It goes as
    the named run scripts/convex-prod-key-rule.sh lists for the weekly check, so
    a table asked for here or in weekly_checks.py has to be listed there, with
    its filter and its fields."""
    # bun would load a .env.local from the folder this starts in, and an old key
    # in one would pass for the shell's own.
    args = ["bun", "--env-file=/dev/null", os.path.join(HERE, "export.ts"), table, "--since", str(int(since_ms)), "--out", out]
    if fields: args += ["--fields", ",".join(fields)]
    if where: args += ["--where", where]
    subprocess.run(args, check=True, env={**os.environ, "CODECAST_PROD_RUN": "org-comms-weekly"})


def export_since(exp, days):
    """The start, in ms, of the window the exports on disk were made for. They
    are read only as that window: asked for any other number of days it stops,
    since they end when they were made and may not reach back far enough."""
    p = os.path.join(exp, "window.json")
    if not os.path.exists(p): sys.exit(f"{p} is missing: no export has finished since the last one started. Run monitor.py without --skip-export.")
    window = json.load(open(p))
    if window["days"] != days: sys.exit(f"The exports hold {window['days']} days and {days} were asked for. Pass --days {window['days']}, or run monitor.py --days {days} without --skip-export.")
    return window["since"]


def load_jsonl(p):
    out = []
    for line in open(p):
        try: out.append(json.loads(line))
        except Exception: pass
    return out


def relation(msg, convs, short):
    sender = msg["sender"]
    # Codecast's own notices (a reporting line moved, a send still queued) carry
    # no agent sender either: they are neither huddle talk nor agent traffic.
    if sender == "codecast": return "system"
    if sender == "unknown":
        head = re.sub(r"^<session-message[^>]*>\s*", "", msg["content"])[:120]
        return "huddle-feed" if re.search(r"huddle|talking in this session|voice in the call", head, re.I) else "system"
    rc = convs.get(msg["conversation_id"])
    # A short id is a 7 character prefix and thousands collide across users, so
    # one sender id can name several sessions: take the reading closest to the
    # recipient's line, since a stranger sharing a parent's prefix is not the sender.
    # The recipient's own row names its driver in full, so it settles the
    # sender even when the driver is outside the export (a Line run's own
    # session above all) and a stranger with the same prefix is inside it.
    if rc and (lead(rc) or "").startswith(sender): return "parent->worker"
    # A delivered row names its sender in full (`from_conversation_id`): when
    # that session is in hand, it is the sender, and no prefix guess is needed.
    exact = convs.get(msg.get("from_conversation_id") or "")
    if rc and exact: return place(rc, exact, convs)
    found = [place(rc, sc, convs) for sc in short.get(sender, [])] if rc else []
    return min(found, key=LINE_ORDER.index) if found else "unresolved"


LINE_ORDER = ["parent->worker", "worker->parent", "sibling", "ancestor", "descendant", "role", "peer", "unresolved"]


def lead(c):
    """The session that drives this one: a subagent's parent, else whoever
    spawned it (a plain `cast spawn`, or a Line run handing a station its brief),
    else, for a workflow node's session, the session that ran the workflow."""
    return c.get("parent_conversation_id") or c.get("spawned_by_conversation_id") or c.get("workflow_spawner")


def place(rc, sc, convs):
    if lead(rc) == sc["_id"]: return "parent->worker"
    if lead(sc) == rc["_id"]: return "worker->parent"
    if lead(sc) and lead(sc) == lead(rc): return "sibling"
    blind = False
    for a, b in ((rc, sc["_id"]), (sc, rc["_id"])):
        p, d, at = lead(a), 0, a
        while p and d < 6:
            if p == b: return "ancestor" if a is rc else "descendant"
            at = convs.get(p, {"lineage_unknown": True})
            p, d = lead(at), d + 1
        blind |= bool(at.get("lineage_unknown"))
    if rc.get("standing_role_id") or sc.get("standing_role_id"): return "role"
    # A line that ends at a session whose own lead is not on file (looked up by
    # id, outside the export and the lineage cache) may still run into the
    # other side: that pair is unplaced, never a peer.
    return "unresolved" if blind else "peer"


def fill_long_lived(convs, short, msgs, user):
    """The export holds the newest sessions, so a long-lived one (a role's
    standing session above all) falls out of it while still sending every
    day. Look those up by id; such a session runs at the top of its line, so
    only its role is needed to place it. A role's anchor session belongs to
    the role's bot user, so the person's own session list never returns it:
    the org listing of each of their teams names those."""
    def add(row):
        convs.setdefault(row["_id"], row)
        if convs[row["_id"]] not in short[row["short_id"]]: short[row["short_id"]].append(convs[row["_id"]])
    try: teams = [t["id"] for t in json.loads(subprocess.run(["cast", "teams", "--json"], capture_output=True, text=True).stdout)]
    except Exception: sys.exit("monitor.py: `cast teams --json` gave no team list, so role anchors cannot be placed.")
    for team in teams:
        out = subprocess.run(["cast", "org", "ls", "--team", team, "--json"], capture_output=True, text=True, timeout=300).stdout
        try: anchors = json.loads(out).get("anchors", [])
        except Exception: continue
        for x in anchors:
            add({"_id": x["conversation_id"], "short_id": x["short_id"], "title": x.get("name"), "parent_conversation_id": None,
                 "standing_role_id": x.get("org_role_id"), "session_id": None, "user_id": x.get("bot_user_id")})
    want = {m["conversation_id"] for m in msgs if m["conversation_id"] not in convs}
    want |= {m["sender"] for m in msgs if m["sender"] not in ("unknown", "codecast") and not short.get(m["sender"])}
    want = sorted(want)
    def look_up(ids):
        try: return json.loads(subprocess.run(["cast", "sessions", *ids, "--json"], capture_output=True, text=True, timeout=300).stdout).get("sessions", [])
        except Exception: return []
    with ThreadPoolExecutor(4) as ex: found = list(ex.map(look_up, [want[i:i + 25] for i in range(0, len(want), 25)]))
    for rows in found:
        for r in rows:
            add({"_id": r["id"], "short_id": r["id"][:7], "title": r.get("title"), "parent_conversation_id": None,
                 "standing_role_id": (r.get("role") or {}).get("handle"), "session_id": r.get("session_id"), "agent_type": r.get("agent_type"),
                 "user_id": user if r.get("owned_by_me") else None,
                 # `cast sessions` names no lead, so this row cannot say where it sits.
                 "lineage_unknown": not (r.get("role") or {}).get("handle")})
    return len(want)


# The stable-context budget that keeps the org block out of Claude Code's cut
# shipped in CLI v1.1.179 (2026-10-15 23:27 UTC); before it, 702 of 748 starts
# were cut to a preview that ended before the org block.
GUIDANCE_FIX_MS = int(datetime.datetime(2026, 10, 15, 23, 27, tzinfo=datetime.timezone.utc).timestamp() * 1000)
# Claude Code shows start-hook output whole up to about 9.8KB, a preview past it.
HOOK_CUT_BYTES = 9_800


def load_injections(path):
    """conversation_id -> what the stable-context hook recorded injecting at
    the session's start (conversation_context.stable_context), feed cards left out."""
    out = {}
    for r in load_jsonl(path):
        try: d = json.loads(r.get("stable_context") or "{}")
        except Exception: continue
        out[r["conversation_id"]] = {k: d.get(k) for k in ("injected_at", "org", "bytes", "parts")}
    return out


def shown_whole(rec, client):
    """Whether a recorded start block reached the agent uncut, or None when the
    session's client is unknown or one whose limit nobody has measured. A
    record with `parts` says it in `org`: its `bytes` add up several hook
    outputs, so they can pass the limit with nothing cut. On older records
    the size tells, and Codex takes the block as developer instructions,
    which nothing cuts."""
    if rec.get("parts"): return bool(rec.get("org"))
    if (rec.get("bytes") or 0) <= HOOK_CUT_BYTES or client == "codex": return True
    return False if client == "claude_code" else None


def saw_guidance(conv, transcripts, injections):
    """Whether a session's start actually showed it the org guidance: the
    SessionStart hook output that carries it held the whole <org-context> block and Claude
    Code did not cut it to a preview ("Output too large").

    Read from, in order:
    1. the transcript, when it is on this machine: the SessionStart hook's
       own output, as Claude Code recorded it;
    2. the injection record the hook writes for every session it runs in
       (conversation_context): exact when it carries `org`/`bytes` (CLIs after
       2026-11-13; with `parts`, `org` already says the block was shown
       whole); on older records, a record injected after the budget fix
       counts as saw and one before it as did not see. Checked against 4,919
       sessions whose transcripts gave the real answer (2026-11-13): the
       record agreed on every session that had one (4,631 of 4,631);
    3. no record: unknown. In the same check 287 of 288 sessions without a
       record had seen it (their record writes were lost on 2026-11-10), so a
       missing record says nothing either way."""
    f = transcripts.get(conv.get("session_id") or "")
    if f:
        shown = False
        with open(f, errors="ignore") as fh:
            for i, line in enumerate(fh):
                if i > 60: break
                if '"SessionStart"' not in line: continue
                try: a = json.loads(line).get("attachment") or {}
                except Exception: continue
                if a.get("hookEvent") == "SessionStart":
                    out = str(a.get("content") or a.get("stdout") or "")
                    shown = shown or ("</org-context>" in out and "Output too large" not in out)
        return "saw" if shown else "did not see"
    rec = injections.get(conv.get("_id"))
    if not rec: return "unknown"
    if rec.get("parts"): return "saw" if rec.get("org") else "did not see"
    if rec.get("org") is not None:
        if not rec["org"]: return "did not see"
        return {True: "saw", False: "did not see", None: "unknown"}[shown_whole(rec, conv.get("agent_type"))]
    return "saw" if (rec.get("injected_at") or 0) >= GUIDANCE_FIX_MS else "did not see"


def call_model(run_dir, prompt, system, model, account):
    os.makedirs(run_dir, exist_ok=True)
    reply_path = os.path.join(run_dir, "h", "reply.txt")
    prompt_path = os.path.join(run_dir, "prompt.md")
    same = os.path.exists(prompt_path) and open(prompt_path).read() == prompt
    if not (same and os.path.exists(reply_path) and "Failed to authenticate" not in open(reply_path).read() and "limit" not in open(reply_path).read()[:200]):
        subprocess.run(["rm", "-rf", os.path.join(run_dir, "h")])
        open(prompt_path, "w").write(prompt)
        args = ["bun", HARNESS, "--run", os.path.join(run_dir, "h"), "--prompt", prompt_path,
                "--system", system, "--model", model, "--call", "--max-output-tokens", "16000"]
        if account: args += ["--account", account]
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1800)
    reply = open(reply_path).read() if os.path.exists(reply_path) else ""
    try: return json.JSONDecoder().raw_decode(reply[reply.index("["):])[0]
    except Exception: return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--sample", type=int, default=120)
    ap.add_argument("--user", default=os.environ.get(USER_ENV), help=f"users id whose sessions to read (only their own content is opened); default ${USER_ENV}")
    ap.add_argument("--account", default=os.environ.get("CODECAST_EVALS_ACCOUNT"))
    ap.add_argument("--model", default="claude-opus-5-5")
    ap.add_argument("--skip-export", action="store_true")
    a = ap.parse_args()
    if not a.user and os.path.exists(BASELINE): a.user = json.load(open(BASELINE)).get("user")
    if not a.user: sys.exit(f"monitor.py: no user. Pass --user <users id> or set {USER_ENV} to the Convex users id whose sessions to read.")
    if not os.path.exists(BASELINE): sys.exit(f"monitor.py: {BASELINE} is missing. The baseline report is private and lives in EVALS_HOME, not in git; copy it there before running.")

    today = datetime.date.today().isoformat()
    run = os.path.join(HOME, "runs", today)
    os.makedirs(run, exist_ok=True)
    exp = os.path.join(HOME, "export")
    os.makedirs(exp, exist_ok=True)
    since = (datetime.datetime.now() - datetime.timedelta(days=a.days)).timestamp() * 1000
    keep = ["_id", "_creationTime", "short_id", "title", "user_id", "parent_conversation_id", "spawned_by_conversation_id", "standing_role_id", "org_role_id", "session_id", "workflow_run_id", "agent_type"]
    cache_path = os.path.join(HOME, "lineage.jsonl")
    cached = {r["_id"]: r for r in load_jsonl(cache_path)} if os.path.exists(cache_path) else {}
    # A rerun on the same export keeps that export's window, so it draws the
    # same sample and reuses the transcripts and labels already on disk.
    if a.skip_export: since = export_since(exp, a.days)
    if not a.skip_export:
        print("exporting from prod…", flush=True)
        # Each table replaces its file as it finishes, so until all have, the
        # files on disk belong to no one window.
        window_path = os.path.join(exp, "window.json")
        if os.path.exists(window_path): os.remove(window_path)
        # Sessions reach back to the newest one the lineage cache holds, so a
        # skipped week leaves no hole in it.
        convs_since = min([since] + ([max(r.get("_creationTime") or 0 for r in cached.values())] if cached else []))
        jobs = [("pending_messages", since, "pending.jsonl", None, f"from_user_id={a.user}"),
                ("conversations", convs_since, "convs.jsonl", keep, None),
                # Every session's injection record: the guidance split's source for
                # senders whose transcript is not on this machine (saw_guidance).
                # From the start, since a resume rewrites the record in place.
                ("conversation_context", 0, "injections.jsonl", ["conversation_id", "stable_context"], None),
                # A workflow node's session records no parent and no short id; its
                # run names the session that started it (spawner_conversation_id).
                ("workflow_runs", 0, "workflow_runs.jsonl", ["_id", "_creationTime", "workflow_name", "spawner_conversation_id", "primary_conversation_id"], None)]
        with ThreadPoolExecutor(len(jobs)) as ex:
            list(ex.map(lambda j: convex_data(j[0], j[1], os.path.join(exp, j[2]), j[3], j[4]), jobs))
        json.dump({"since": since, "days": a.days}, open(window_path, "w"))

    convs = {r["_id"]: {k: r.get(k) for k in keep} for r in load_jsonl(os.path.join(exp, "convs.jsonl"))}
    # An export holds the window's sessions, and a long-lived session's lead is
    # older than that while it still sends. Every export is merged into a
    # lineage cache that keeps each session's row once seen, and a session
    # missing from this export is read from there.
    cached.update(convs)
    if not a.skip_export or not os.path.exists(cache_path):
        with open(cache_path + ".tmp", "w") as f:
            for r in cached.values(): f.write(json.dumps(r) + "\n")
        os.replace(cache_path + ".tmp", cache_path)
    convs = cached
    runs_path = os.path.join(exp, "workflow_runs.jsonl")
    spawner = {r["_id"]: r.get("spawner_conversation_id") for r in load_jsonl(runs_path)} if os.path.exists(runs_path) else {}
    short = collections.defaultdict(list)
    for c in convs.values():
        c["workflow_spawner"] = spawner.get(c.get("workflow_run_id") or "")
        # The short id is the id's own first 7 characters; workflow node
        # sessions (about one in nine rows) store none.
        c["short_id"] = c.get("short_id") or c["_id"][:7]
        short[c["short_id"]].append(c)
    msgs = []
    for r in load_jsonl(os.path.join(exp, "pending.jsonl")):
        if r["_creationTime"] < since or r.get("from_user_id") != a.user or not r["content"].startswith("<session-message"): continue
        m = re.match(r'<session-message from="([^"]+)"', r["content"])
        r["sender"] = m.group(1) if m else "unknown"
        msgs.append(r)
    looked_up = fill_long_lived(convs, short, msgs, a.user)
    for r in msgs: r["rel"] = relation(r, convs, short)
    notices = sum(1 for m in msgs if m["rel"] == "system")
    msgs = [m for m in msgs if m["rel"] != "system"]
    print(f"{len(msgs)} messages in the last {a.days} days ({notices} system notices left out, {looked_up} sessions outside the export looked up)", flush=True)

    # Shape: counts that need no model.
    rel = collections.Counter(m["rel"] for m in msgs)
    huddle = [m for m in msgs if m["rel"] == "huddle-feed"]
    # Only the context lane is unnamed talk, and its header always says so. The
    # rest (a named line, a voice handoff, a chat line, the attach briefing) is
    # asked-for or one-off, and never gapped.
    unnamed_of = lambda m: "Nobody named you" in m["content"][:1500]
    named = sum(1 for m in huddle if not unnamed_of(m))
    # AC3's direct check: how often an unnamed chunk reached a session less than
    # the context gap after the one before it, inside one call (pairs under an hour).
    arrivals = collections.defaultdict(list)
    for m in huddle:
        if unnamed_of(m): arrivals[m["conversation_id"]].append(m["_creationTime"])
    gaps = [b - t for v in arrivals.values() for t, b in zip(sorted(v), sorted(v)[1:]) if b - t < 3600_000]
    inside_gap = round(100 * sum(1 for g in gaps if g < CONTEXT_GAP_MS * 0.95) / len(gaps), 1) if gaps else None
    per_recipient = collections.Counter(m["conversation_id"] for m in msgs if m["rel"] != "huddle-feed")
    senders_of = collections.defaultdict(set)
    for m in msgs:
        if m["rel"] != "huddle-feed": senders_of[m["conversation_id"]].add(m["sender"])
    agent_total = sum(per_recipient.values()) or 1
    hubs = [k for k, s in senders_of.items() if len(s) >= 5]
    # A parent hearing from many of its own workers is the line working, not an
    # informal hub: the same reading with reports from a recipient's descendants left out.
    own = ("worker->parent", "descendant")
    per_outside, senders_outside = collections.Counter(), collections.defaultdict(set)
    for m in msgs:
        if m["rel"] not in own and m["rel"] != "huddle-feed":
            per_outside[m["conversation_id"]] += 1
            senders_outside[m["conversation_id"]].add(m["sender"])
    hubs_outside = [k for k, s in senders_outside.items() if len(s) >= 5]
    created = sum(1 for c in convs.values() if c.get("user_id") == a.user and c.get("_creationTime", 0) >= since)
    dup = collections.Counter((m["conversation_id"], m["content"]) for m in msgs)

    # Sample and read.
    # Only the person's own sessions are opened: a message they sent into a
    # teammate's session is counted above and never read.
    pool = [m for m in msgs if m.get("echo_message_id") and m["status"] == "delivered"
            and (convs.get(m["conversation_id"]) or {}).get("user_id") == a.user]
    sample = random.Random(today).sample(pool, min(a.sample, len(pool)))
    ctx_dir = os.path.join(run, "ctx")
    os.makedirs(ctx_dir, exist_ok=True)

    def fetch(m):
        p = os.path.join(ctx_dir, m["_id"] + ".txt")
        if not os.path.exists(p) or os.path.getsize(p) < 50:
            url = f"https://codecast.sh/conversation/{m['conversation_id']}#msg-{m['echo_message_id']}"
            # One transcript that cannot be read costs its case, never the run
            # (a read timed out at a load of 900 and ended it, 2026-12-22).
            try:
                with open(p, "w") as f: subprocess.run(["cast", "read", url, "-c", "4"], stdout=f, stderr=subprocess.STDOUT, timeout=300)
            except subprocess.TimeoutExpired:
                open(p, "w").close()
                print(f"no transcript for {m['_id']}: cast read timed out", flush=True)
        return p
    print(f"reading {len(sample)} messages in their recipients' transcripts…", flush=True)
    with ThreadPoolExecutor(6) as ex: list(ex.map(fetch, sample))

    def clip(t, n=6000):
        t = re.sub(r"\n{3,}", "\n\n", t)
        return t if len(t) <= n else t[: n // 2] + "\n[...]\n" + t[-n // 2:]
    cases = [(m["_id"], f"## Case {m['_id']}\nRelationship of sender to recipient: {m['rel']}\n\n{clip(open(os.path.join(ctx_dir, m['_id'] + '.txt')).read())}")
             for m in sample if "linked" in open(os.path.join(ctx_dir, m["_id"] + ".txt")).read()]
    batches = [cases[i:i + 10] for i in range(0, len(cases), 10)]
    system = os.path.join(HERE, "classify-system.md")
    print(f"labelling {len(cases)} cases in {len(batches)} calls…", flush=True)
    with ThreadPoolExecutor(4) as ex:
        outs = list(ex.map(lambda i: call_model(os.path.join(run, "label", f"b{i:02d}"), "\n\n".join(c for _, c in batches[i]), system, a.model, a.account), range(len(batches))))
    rel_of = {m["_id"]: m["rel"] for m in sample}
    transcripts = {os.path.basename(f)[:-6]: f for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl"))}
    injections = load_injections(os.path.join(exp, "injections.jsonl")) if os.path.exists(os.path.join(exp, "injections.jsonl")) else {}
    def sender_saw(m):
        # The row names the sending conversation in full; older rows only by
        # short id, which can name several sessions (the person's own first).
        fid = m.get("from_conversation_id")
        cands = [convs.get(fid) or {"_id": fid}] if fid else sorted(short.get(m["sender"], []), key=lambda c: c.get("user_id") != a.user)
        return saw_guidance(cands[0], transcripts, injections) if cands else "unknown"
    seen_of = {m["_id"]: sender_saw(m) for m in sample}
    labels = [dict(x, rel=rel_of.get(x.get("id")), guidance=seen_of.get(x.get("id"))) for o in outs if o for x in o]
    json.dump(labels, open(os.path.join(run, "labels.json"), "w"), indent=1)

    ag = [x for x in labels if x["rel"] != "huddle-feed"]
    hd = [x for x in labels if x["rel"] == "huddle-feed"]
    pct = lambda xs, f: round(100 * sum(1 for x in xs if f(x)) / len(xs), 1) if xs else None
    directing = [x for x in ag if x.get("directs")]
    outside = [x for x in directing if x["rel"] not in ("parent->worker", "ancestor")]
    report = {
        "date": today, "days": a.days, "user": a.user,
        "messages": len(msgs), "system_notices": notices, "sessions_created": created,
        "messages_per_new_session": round(len(msgs) / created, 3) if created else None,
        "by_relation": dict(rel.most_common()),
        "huddle": {"chunks": len(huddle), "named": named, "unnamed": len(huddle) - named, "inside_gap_pct": inside_gap, "noise_pct": pct(hd, lambda x: x.get("noise"))},
        "hubs": {"recipients_with_5plus_senders": len(hubs), "their_share_pct": round(100 * sum(per_recipient[k] for k in hubs) / agent_total, 1),
                 "top": [{"title": (convs.get(k) or {}).get("title"), "messages": per_recipient[k], "senders": len(senders_of[k])} for k, _ in per_recipient.most_common(5)],
                 "outside_own_workers": {"recipients_with_5plus_senders": len(hubs_outside), "their_share_pct": round(100 * sum(per_outside[k] for k in hubs_outside) / agent_total, 1),
                                         "top": [{"id": k, "title": (convs.get(k) or {}).get("title"), "role": (convs.get(k) or {}).get("standing_role_id"), "messages": per_outside[k], "senders": len(senders_outside[k])}
                                                 for k, _ in per_outside.most_common(5)]}},
        "exact_duplicates": sum(v - 1 for v in dup.values() if v > 1),
        "labelled": {"agent_to_agent": len(ag), "huddle": len(hd)},
        "agent_to_agent": {
            "noise_pct": pct(ag, lambda x: x.get("noise")),
            "changed_pct": pct(ag, lambda x: x.get("effect") == "changed"),
            "readable_pct": pct(ag, lambda x: x.get("readable")),
            "readable_idle_pct": pct(ag, lambda x: x.get("readable") and not x.get("urgent") and x.get("effect") != "changed"),
            # The same, leaving out a result the recipient asked for: a worker's
            # one finished report is the handoff the messaging guidance asks for.
            "readable_idle_unasked_pct": pct(ag, lambda x: x.get("readable") and not x.get("urgent") and x.get("effect") != "changed" and not (x.get("kind") == "result" and x.get("solicited"))),
            "urgent_pct": pct(ag, lambda x: x.get("urgent")),
            "kinds": dict(collections.Counter(x.get("kind") for x in ag).most_common()),
            "directing": len(directing), "directing_from_outside_line": len(outside),
            "outside_line_kinds": dict(collections.Counter(x.get("kind") for x in outside).most_common()),
            "outside_line_followed_pct": pct(outside, lambda x: x.get("effect") == "changed"),
            # The wording's own effect: the same reading for senders whose start
            # showed them the org guidance and for those it did not.
            "by_guidance": {g: {"n": len(xs), "changed_pct": pct(xs, lambda x: x.get("effect") == "changed"), "noise_pct": pct(xs, lambda x: x.get("noise")),
                                "readable_idle_unasked_pct": pct(xs, lambda x: x.get("readable") and not x.get("urgent") and x.get("effect") != "changed" and not (x.get("kind") == "result" and x.get("solicited"))),
                                "peer_pct": pct(xs, lambda x: x["rel"] == "peer"), "directs_outside_line_pct": pct(xs, lambda x: x.get("directs") and x["rel"] not in ("parent->worker", "ancestor"))}
                            for g, xs in ((g, [x for x in ag if x.get("guidance") == g]) for g in ("saw", "did not see", "unknown"))},
            "worker_to_parent_readable_pct": pct([x for x in ag if x["rel"] == "worker->parent"], lambda x: x.get("readable")),
        },
    }
    json.dump(report, open(os.path.join(run, "report.json"), "w"), indent=1)

    # One line per metric against every earlier report, oldest first.
    reports = []
    for d in sorted(os.listdir(os.path.join(HOME, "runs"))):
        p = os.path.join(HOME, "runs", d, "report.json")
        if os.path.exists(p): reports.append(json.load(open(p)))
    reports.insert(0, json.load(open(BASELINE)))
    rows = [("messages/new session", lambda r: r.get("messages_per_new_session")),
            ("huddle chunks unnamed", lambda r: r["huddle"]["unnamed"] if r.get("days") == 7 else round(r["huddle"]["unnamed"] * 7 / r["days"])),
            ("unnamed chunks inside the delivery gap %", lambda r: r["huddle"]["inside_gap_pct"]),
            ("huddle noise %", lambda r: r["huddle"]["noise_pct"]),
            ("agent noise %", lambda r: r["agent_to_agent"]["noise_pct"]),
            ("changed recipient %", lambda r: r["agent_to_agent"]["changed_pct"]),
            ("could have been read %", lambda r: r["agent_to_agent"]["readable_pct"]),
            ("read, idle, unchanged %", lambda r: r["agent_to_agent"]["readable_idle_pct"]),
            ("same, asked-for results left out %", lambda r: r["agent_to_agent"]["readable_idle_unasked_pct"]),
            ("peer share %", lambda r: round(100 * r["by_relation"].get("peer", 0) / max(1, r["messages"] - r["huddle"]["chunks"]), 1)),
            ("outside-line direction followed %", lambda r: r["agent_to_agent"]["outside_line_followed_pct"]),
            ("hub share %", lambda r: r["hubs"]["their_share_pct"]),
            ("same, own workers' reports left out %", lambda r: r["hubs"]["outside_own_workers"]["their_share_pct"])]
    lines = [f"# Agent communication, {today} (last {a.days} days)", "", "| metric | " + " | ".join(r["date"] for r in reports) + " |", "|---" * (len(reports) + 1) + "|"]
    for name, f in rows:
        vals = []
        for r in reports:
            try: vals.append(str(f(r)))
            except Exception: vals.append("")
        lines.append(f"| {name} | " + " | ".join(vals) + " |")
    lines += ["", f"Messages {len(msgs)}, by relation: {dict(rel.most_common())}", f"Labelled: {len(ag)} agent-to-agent, {len(hd)} huddle."]
    open(os.path.join(run, "report.md"), "w").write("\n".join(lines) + "\n")
    print("\n".join(lines))
    print(f"\nreport: {os.path.join(run, 'report.md')}")


if __name__ == "__main__":
    sys.exit(main())
