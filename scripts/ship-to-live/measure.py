#!/usr/bin/env python3
"""Ship click -> Live (ct-113735 baseline, ct-113738 live page). Reads the rows fetch.sh pulled and writes out.json.

Usage: python3 measure.py [--data DIR] [--out FILE] [--days 7] [--trend-days 14]
  --days: the rolling window the headline, stages and outcomes cover (runs started in it).
  --trend-days: the daily trend, by the day a run reached Live (complete for every finished day).

One run = one change-flow run (workflow_name == "change"). Repo comes from the run's project_path.
Start = run created_at (the Ship press). Live:
  codecast repo: the Deploy segment's Live station completed (every target the change touched is live).
  union repo: Land's or Drive's Merged station completed (landed on main); landing → deployed reported beside it (codecast's deploys rows)
    for the landings whose commit the run recorded. A Drive run records none, so those are counted apart (no_commit).

node_statuses keep only each station's LAST visit (started_at/completed_at) plus a visit count, so:
  - time inside a station's last visit is attributed to that station;
  - time covered by no last visit is a gap, labelled by the station that came next. In a run where some
    station was visited more than once, a gap may hold earlier visits as well as waiting; such runs are
    flagged `multi` and their gaps are reported apart from single-pass runs' gaps.
  - a Drive run does its fix rounds, retests and CI inside one station visited once, so its rounds are unknown:
    `multi` and `retests` are None, and it counts neither as single-pass nor as multi-pass.
"""
import json, sys, time, re, collections, os

import argparse
ap = argparse.ArgumentParser()
ap.add_argument("--data", default=os.path.expanduser("~/.local/state/ship-to-live/data"))
ap.add_argument("--out", default=os.path.expanduser("~/.local/state/ship-to-live/out.json"))
ap.add_argument("--days", type=int, default=7)
ap.add_argument("--trend-days", type=int, default=14)
A = ap.parse_args()
DATA, DAYS, TREND_DAYS = A.data, A.days, A.trend_days
NOW = int(time.time() * 1000)
CUT = NOW - DAYS * 86400_000
# Runs are read back past the trend's first day, so a slow run that reached Live on it is counted.
READ_CUT = NOW - (max(DAYS, TREND_DAYS) + 3) * 86400_000

def jl(name):
    with open(os.path.join(DATA, name)) as f:
        return [json.loads(l) for l in f if l.strip()]

runs = jl("workflow_runs.jsonl")
grants = jl("repo_lease_grants.jsonl")
ci_leases = jl("ci_leases.jsonl")
dps = {d["short_id"]: d for d in jl("deploys.jsonl")}

def repo_of(r):
    p = r.get("project_path") or ""
    if "union-mobile" in p: return "union"
    if "/codecast" in p and "union" not in p: return "codecast"
    return None

# ── station -> stage ─────────────────────────────────────────────────────────
# kind: work (a machine or reviewer doing the step), fix (the change's own session fixing findings),
# mixed (one station holding work, fixes and waiting the record cannot split), person (waiting on a human card), wait (a station whose job is waiting), book (bookkeeping, seconds)
def stage(node):
    n = node
    if n in ("start", "exit", "stopped"): return ("(bookkeeping)", "book")
    if n in ("direct_checks", "direct_joined"): return ("Check, Local CI and review", "work")
    if n.startswith("direct_check") or n == "direct_typecheck": return ("Check", "work")
    if n == "local_ci": return ("Local CI", "work")
    if n == "direct_ci": return ("CI", "work")
    if n == "local_ci_fix": return ("Fix Local CI", "fix")
    if n == "checks_fix": return ("Fix findings", "fix")
    if n in ("direct_review", "review", "land__review"): return ("Review", "work")
    if n in ("direct_revise", "direct_fix", "brief", "fix", "revise"): return ("Fix findings", "fix")
    if n in ("direct_conflict", "ci_conflict", "fix_conflict", "conflict_round"): return ("Resolve conflict", "fix")
    if n == "direct_ci_red": return ("Fix CI", "fix")
    if n == "land__rebase": return ("Land: rebase", "work")
    if n == "land__ship": return ("Land: lease + land", "work")
    if n in ("direct_deploy__wait", "deploy__wait"): return ("Deploy: until live", "wait")
    if n == "drive__drive": return ("Drive to main (review, CI, fixes, land)", "mixed")
    if n in ("pr", "land__push", "land__pr"): return ("Push / PR", "work")
    if n in ("ci", "land__ci", "land__ci_alone"): return ("CI", "work")
    if n in ("land__prompt_panel", "land__prompt_review"): return ("Prompt panel", "work")
    if n in ("merge", "land__merge"): return ("Merge: lease + land", "work")
    if n == "land__retest": return ("CI again (main moved)", "work")
    if n in ("land__wait_main", "wait_main"): return ("Wait for green main", "wait")
    if n.startswith("land__intent"): return ("Intent check", "work")
    if n in ("land__why_card", "land__approved", "land__prior", "ci_card", "edits_ci") or n.startswith("land__card") or n.startswith("decide") or n.startswith("ci_decide"):
        return ("Person approval", "person")
    return ("(bookkeeping)", "book")

STAGE_KIND = {}

def pct(xs, p):
    xs = sorted(x for x in xs if x is not None)
    if not xs: return None
    k = max(0, min(len(xs) - 1, int(round(p / 100 * len(xs) + 0.5)) - 1))
    return xs[k]

# ── ends ─────────────────────────────────────────────────────────────────────
END_RULES = [
    (r"Cancelled by user", "Cancelled by a person"),
    (r"No runner started it", "No runner picked it up"),
    (r"could not run the project's check|No machine could run the project's check", "Check could not run (machine)"),
    (r"sent the change back \d+ times", "Fix-round cap hit"),
    (r"max_visits=\d+ exceeded on land__retest", "Retest cap hit (main kept moving)"),
    (r"max_visits=\d+ exceeded on land__rebase", "Rebase cap hit (main kept moving)"),
    (r"origin/main moved after CI tested", "Main kept moving"),
    (r"CI could not be read|CI runner gave no verdict|CI unread", "CI unreadable"),
    (r"could not be pushed|could not be opened", "Push / PR failed"),
    # A no-session stop quotes Land's words, which can include a lease wait: it is the no-session end.
    (r"came from no session", "No session to fix"),
    (r"waiting for the lease", "Not merged: lease line"),
    (r"no outgoing edge from land__unshipped", "Not merged (flow had no route)"),
    (r"killed after \d+m", "Hand killed (no progress)"),
    (r"reset or rebased the run's worktree", "Worktree moved under the run"),
    (r"cannot resume on this machine|has commits origin does not|Could not make the worktree", "Could not start / resume"),
]
NODE_ENDS = {
    "direct_rejected": "Rejected", "rejected": "Rejected", "land__rejected": "Rejected",
    "direct_unreviewed": "No verdict", "direct_changes": "Found work (no session)",
    "direct_deploy__failed": "Deploy failed", "deploy__failed": "Deploy failed",
    "direct_deploy__stuck": "Deploy stuck", "deploy__stuck": "Deploy stuck",
    "direct_deploy__unmerged": "Not merged", "land__unshipped": "Not merged", "land__unmerged": "Not merged",
    "land__in_line": "Not merged: lease line", "land__conflict": "Conflict", "land__card__decide": "Waiting on a person's card",
}

def end_of(r):
    st, node, fr = r["status"], r.get("current_node_id"), r.get("fail_reason") or ""
    if st in ("running", "pending"): return "In flight"
    if st == "paused": return "Paused: " + (NODE_ENDS.get(node) or node or "?")
    for rx, label in END_RULES:
        if re.search(rx, fr): return label
    if node in NODE_ENDS: return NODE_ENDS[node]
    if fr.startswith("Stopped"): return "Stopped (other)"
    return f"{st} at {node}"

# ── per run ──────────────────────────────────────────────────────────────────
def node_map(r): return {n["node_id"]: n for n in r["node_statuses"]}

def live_at(r, repo):
    ns = node_map(r)
    if repo == "codecast":
        for k in ("direct_deploy__live", "deploy__live"):
            n = ns.get(k)
            if n and n.get("status") == "completed" and n.get("completed_at"): return n["completed_at"]
        return None
    for k in ("land__landed", "drive__merged"):
        n = ns.get(k)
        if n and n.get("status") == "completed" and n.get("completed_at"): return n["completed_at"]
    if r.get("merge", {}).get("at") and not r.get("merge", {}).get("outside"): return r["merge"]["at"]
    return None

PARALLEL = {"land__ci": "land__checks", "land__review": "land__checks", "land__prompt_panel": "land__checks",
            "ci": "checks", "review": "checks",
            "direct_typecheck": "direct_checks", "local_ci": "direct_checks", "direct_ci": "direct_checks", "direct_review": "direct_checks"}

def node_intervals(r):
    """Last-visit intervals. A station inside a parallel block keeps its FIRST visit's start (seen in the data), so it is
    clamped to the start of its block's last visit, or it would swallow the fix round that came between."""
    ns = node_map(r)
    out = []
    for n in r["node_statuses"]:
        s, e = n.get("started_at"), n.get("completed_at")
        if s is None or e is None: continue
        par = ns.get(PARALLEL.get(n["node_id"], ""))
        if par and par.get("started_at") and s < par["started_at"] < e: s = par["started_at"]
        out.append((s, e, n["node_id"]))
    return out

def timeline(r, t0, t1, pseudo=()):
    """Attribute [t0, t1] to stages from last-visit intervals plus measured sub-intervals (lease waits, CI queue/run),
    which take precedence over the station they sit in. Overlaps between stations go to the one that ends latest
    (the one the run was waiting on); uncovered time is a gap named by the next interval's stage."""
    ivs = []
    for s, e, node in node_intervals(r):
        s, e = max(s, t0), min(e, t1)
        if e <= s: continue
        name, kind = stage(node)
        STAGE_KIND[name] = kind
        ivs.append((s, e, name, 0 if kind == "book" else 1))
    for s, e, name, kind in pseudo:
        s, e = max(s, t0), min(e, t1)
        if e <= s: continue
        STAGE_KIND[name] = kind
        ivs.append((s, e, name, 2))
    pts = sorted({t0, t1, *[x for iv in ivs for x in iv[:2]]})
    out = collections.Counter()
    for a, b in zip(pts, pts[1:]):
        cov = [iv for iv in ivs if iv[0] <= a and iv[1] >= b]
        if cov:
            top = max(iv[3] for iv in cov)
            out[max((iv for iv in cov if iv[3] == top), key=lambda iv: iv[1])[2]] += b - a
        else:
            nxt = [iv for iv in ivs if iv[0] >= b and iv[3]]
            nxt_name = min(nxt, key=lambda iv: iv[0])[2] if nxt else "end"
            out["gap → " + nxt_name] += b - a
    return out

def lease_for(run_id):
    gs = [g for g in grants if g.get("run_id") == run_id]
    if not gs: return None
    wait = sum(g["granted_at"] - g["asked_at"] for g in gs)
    hold = sum((g.get("ended_at") or g["granted_at"]) - g["granted_at"] for g in gs)
    return {"grants": len(gs), "wait_ms": wait, "hold_ms": hold, "lapsed": sum(1 for g in gs if g.get("end") == "lapsed")}

LEASE_DATA_FROM = min((g["granted_at"] for g in grants), default=None)
CI_DATA_FROM = min((c["queued_at"] for c in ci_leases), default=None)
ci_by_sha = collections.defaultdict(list)
for c in ci_leases: ci_by_sha[c["sha"]].append(c)

def ci_split(leases):
    q = sum((c.get("claimed_at") or c["updated_at"]) - c["queued_at"] for c in leases)
    run = sum(c["updated_at"] - c["claimed_at"] for c in leases if c.get("claimed_at") and c["status"] == "done")
    return {"leases": len(leases), "queue_ms": q, "run_ms": run, "attempts": sum(c.get("attempts", 1) for c in leases)}

def union_shas(r):
    shas = set()
    for k in ("landing",):
        if r.get(k): shas |= {r[k].get("sha"), r[k].get("first_sha")}
    for sr in r.get("station_rebases") or []: shas |= {sr.get("from"), sr.get("to")}
    if r.get("pr"): shas |= {r["pr"].get("first_head_sha"), r["pr"].get("head_sha")}
    shas.add(merged_sha(r))
    return shas - {None}

def merged_sha(r):
    """The sha Merge put on main: the JSON in land__merge's output ('Landed on main as ...'), else the merge record."""
    pv = node_map(r).get("land__merge", {}).get("result_preview") or ""
    m = re.search(r'"sha":"([0-9a-f]{40})"', pv)
    return m.group(1) if m else (r.get("merge") or {}).get("sha")

def union_ci_leases(r, t0, t1):
    shas = union_shas(r)
    return [c for s in shas for c in ci_by_sha.get(s, []) if c["repository"] == "union-ai/union-mobile" and c["event"] == "pull_request" and t0 - 60_000 <= c["queued_at"] <= t1]

def union_ci(r, t0, t1):
    ls = union_ci_leases(r, t0, t1)
    return ci_split(ls) if ls else None

def codecast_main_ci(r):
    sha = (r.get("merge") or {}).get("sha")
    if not sha: return None
    ls = [c for c in ci_by_sha.get(sha, []) if c["repository"] == "codecast-sh/codecast" and c["event"] == "push"]
    return ci_split(ls) if ls else None

def codecast_targets(r):
    """The deploys the Deploy segment waited on ('Live: <sha> on cli dp-N, web dp-M'), timed from the merge:
    requested (codecast asked for the deploy: after main CI is green, on the target's schedule) and live."""
    ns = node_map(r)
    pv = ns.get("direct_deploy__wait", {}).get("result_preview") or ns.get("deploy__wait", {}).get("result_preview") or ""
    merged = (r.get("merge") or {}).get("at") or ns.get("direct_deploy__wait", {}).get("started_at")
    out = []
    for tgt, dp in re.findall(r"(\w+) (dp-\d+)", pv):
        d = dps.get(dp)
        if not d or not merged: continue
        out.append({"target": tgt, "dp": dp, "requested_ms": d["created_at"] - merged, "live_ms": d["updated_at"] - merged,
                    "deploying_ms": d["updated_at"] - d["created_at"]})
    if out: max(out, key=lambda t: t["live_ms"])["critical"] = True
    return out or None

# Union deploy lag, read from codecast's deploys rows (deploy.yml dispatches and the deploys codecast sent), never from
# GitHub: gh and git keep their token in the login keychain, which cron cannot read. A deploy of sha S carries the landed
# commit X when its commits list names X, or when X landed no later than S did. Union's main only fast-forwards, one
# landing at a time under the repo lease, so landing order is ancestry. A row's commits list can miss commits of its
# range, so the list alone undercounts. S's landing time is the run that landed it, else the latest landing its list
# names. The deploy must go live after the landing. "Sent" is when the deploy was sent (sent_at, else created_at): a
# row codecast queued before the landing is sent after it.
union_live_deploys = sorted([d for d in dps.values() if (d.get("repository") or "").lower() == "union-ai/union-mobile"
                             and d["target"] == "production" and d["status"] == "live"], key=lambda d: d.get("live_at") or d["updated_at"])
landed_at = {}
for r in runs:
    if repo_of(r) != "union": continue
    t = live_at(r, "union")
    sha = t and merged_sha(r)
    if sha: landed_at[sha] = min(t, landed_at.get(sha, t))
def tip_landed(d):
    if d.get("sha") in landed_at: return landed_at[d["sha"]]
    known = [landed_at[c["sha"]] for c in d.get("commits") or [] if c.get("sha") in landed_at]
    return max(known) if known else None
def deploy_lag(sha, landed):
    if not sha: return None
    for d in union_live_deploys:
        done = d.get("live_at") or d["updated_at"]
        if done < landed: continue
        tip = tip_landed(d)
        if any(c.get("sha") == sha for c in d.get("commits") or []) or (tip is not None and landed <= tip):
            sent = d.get("sent_at") or d["created_at"]
            return {"deploy_run": d["short_id"], "dispatched_ms": max(0, sent - landed), "deployed_ms": done - landed}
    return {"deploy_run": None}

rows = []
for r in runs:
    if r.get("workflow_name") != "change" or r["created_at"] < READ_CUT: continue
    repo = repo_of(r)
    if not repo: continue
    ns = node_map(r)
    t0 = r["created_at"]
    t1 = live_at(r, repo)
    visits = {k: (v.get("visits") or 1) for k, v in ns.items()}
    drive = "drive__drive" in ns
    multi = None if drive else any(v > 1 for k, v in visits.items() if stage(k)[1] != "book")
    row = {
        "id": r["_id"], "task": r.get("task_id"), "repo": repo, "team": r.get("team_id"), "created_at": t0,
        "status": r["status"], "node": r.get("current_node_id"), "fail_reason": (r.get("fail_reason") or "")[:300],
        "end": "Live" if t1 else end_of(r), "live_at": t1, "total_ms": (t1 - t0) if t1 else None,
        "visits": visits, "multi": multi, "visits_reset": bool(r.get("visits_reset_at")),
        "runner": r.get("runner_device"),
    }
    if repo == "codecast":
        rounds = next((k for k in ("direct_checks", "direct_check") if k in ns), "direct_review")
        row["check_trips"] = max(0, visits.get(rounds, 1) - 1) if rounds in ns else None
        row["trip_causes"] = {k: visits.get(k, 0) for k in ("direct_fix", "direct_revise", "checks_fix", "direct_conflict", "direct_ci_red") if k in ns}
        row["local_ci_rounds"] = visits.get("local_ci", 0)
        row["rebases"] = visits.get("land__rebase", 0)
        row["ship_tries"] = visits.get("land__ship", 0)
        row["lease"] = lease_for(r["_id"])
        row["main_ci"] = codecast_main_ci(r) if t1 else None
        row["targets"] = codecast_targets(r) if t1 else None
    else:
        row["land_rounds"] = visits.get("land__push", visits.get("pr", 0))
        row["check_trips"] = max(0, row["land_rounds"] - 1) if row["land_rounds"] and not drive else None
        row["trip_causes"] = {k: visits.get(k, 0) for k in ("fix", "fix_conflict", "revise", "direct_revise", "direct_conflict") if k in ns}
        row["retests"] = None if drive else visits.get("land__retest", 0)
        row["merge_tries"] = visits.get("land__merge", 0)
        row["station_rebases"] = len(r.get("station_rebases") or [])
        row["lease"] = lease_for(r["_id"])
        row["ci"] = union_ci(r, t0, t1 or NOW)
        sha = merged_sha(r)
        row["landed_sha"] = sha
        row["deploy"] = deploy_lag(sha, t1) if t1 else None
    if t1:
        pseudo = []
        for g in grants:
            if g.get("run_id") == r["_id"]: pseudo.append((g["asked_at"], g["granted_at"], "Lease wait (repo line)", "wait"))
        if repo == "union":
            for c in union_ci_leases(r, t0, t1):
                if c.get("claimed_at"):
                    pseudo.append((c["queued_at"], c["claimed_at"], "CI: queued for a host", "wait"))
                    if c["status"] == "done" and c.get("conclusion") not in ("refused",) and not str(c.get("conclusion", "")).startswith("superseded"):
                        pseudo.append((c["claimed_at"], c["updated_at"], "CI: running", "work"))
        else:
            sha = (r.get("merge") or {}).get("sha")
            for c in ci_by_sha.get(sha, []) if sha else []:
                if c["repository"] == "codecast-sh/codecast" and c["event"] == "push" and c.get("claimed_at"):
                    pseudo.append((c["queued_at"], c["claimed_at"], "Deploy: main CI queued", "wait"))
                    pseudo.append((c["claimed_at"], c["updated_at"], "Deploy: main CI running", "work"))
        row["stages"] = dict(timeline(r, t0, t1, pseudo))
    rows.append(row)

# ── aggregate ────────────────────────────────────────────────────────────────
def agg(repo):
    rs = [x for x in rows if x["repo"] == repo and x["created_at"] >= CUT]
    live = [x for x in rs if x["end"] == "Live"]
    tot = [x["total_ms"] for x in live]
    ends = collections.Counter(x["end"] for x in rs)
    # per stage: p50/p90 over live runs (0 when a run never visited it), share of total time, and how many runs touched it
    names = sorted({k for x in live for k in x["stages"]})
    stages = []
    for nm in names:
        vals = [x["stages"].get(nm, 0) for x in live]
        hit = [v for v in vals if v > 30_000]
        kind = "gap" if nm.startswith("gap") else STAGE_KIND.get(nm, "book")
        stages.append({"stage": nm, "kind": kind, "runs": len(hit), "p50_all": pct(vals, 50), "p90_all": pct(vals, 90),
                       "p50_hit": pct(hit, 50), "p90_hit": pct(hit, 90), "sum_ms": sum(vals),
                       "sum_single_ms": sum(x["stages"].get(nm, 0) for x in live if x["multi"] is False),
                       "sum_multi_ms": sum(x["stages"].get(nm, 0) for x in live if x["multi"]),
                       "top_runs": [x["id"] for x in sorted(live, key=lambda x: -x["stages"].get(nm, 0))[:5]]})
    stages.sort(key=lambda s: -s["sum_ms"])
    trips = collections.Counter(x["check_trips"] for x in live if x["check_trips"] is not None)
    trips_all = collections.Counter(x["check_trips"] for x in rs if x["check_trips"] is not None)
    # per change: tasks whose first run in the window; first press -> first Live
    by_task = collections.defaultdict(list)
    for x in rs:
        if x["task"]: by_task[x["task"]].append(x)
    per_task = []
    for t, xs in by_task.items():
        xs.sort(key=lambda x: x["created_at"])
        lv = [x for x in xs if x["live_at"]]
        if lv: per_task.append({"task": t, "runs": len(xs), "ms": min(x["live_at"] for x in lv) - xs[0]["created_at"]})
    out = {
        "runs": len(rs), "live": len(live), "ends": ends.most_common(),
        "p50_ms": pct(tot, 50), "p90_ms": pct(tot, 90), "p75_ms": pct(tot, 75),
        "single_pass": {"n": sum(1 for x in live if x["multi"] is False), "p50_ms": pct([x["total_ms"] for x in live if x["multi"] is False], 50), "p90_ms": pct([x["total_ms"] for x in live if x["multi"] is False], 90)},
        "multi_pass": {"n": sum(1 for x in live if x["multi"]), "p50_ms": pct([x["total_ms"] for x in live if x["multi"]], 50), "p90_ms": pct([x["total_ms"] for x in live if x["multi"]], 90)},
        "unknown_rounds": sum(1 for x in live if x["multi"] is None),
        "per_change": {"n": len(per_task), "p50_ms": pct([p["ms"] for p in per_task], 50), "p90_ms": pct([p["ms"] for p in per_task], 90),
                       "multi_run": sum(1 for p in per_task if p["runs"] > 1)},
        "stages": stages, "trips_live": sorted(trips.items()), "trips_all": sorted(trips_all.items()),
        "visits_reset_runs": sum(1 for x in rs if x["visits_reset"]),
        "slowest": [{"id": x["id"], "task": x["task"], "ms": x["total_ms"], "top": sorted(x["stages"].items(), key=lambda kv: -kv[1])[:3]} for x in sorted(live, key=lambda x: -x["total_ms"])[:10]],
    }
    # fix time (the change's own session) vs everything else, per live run
    fix = [sum(v for k, v in x["stages"].items() if STAGE_KIND.get(k) == "fix") for x in live]
    out["fix_ms_total"] = sum(fix); out["total_ms_sum"] = sum(tot)
    out["fix_p50_hit"] = pct([f for f in fix if f], 50); out["fix_runs"] = sum(1 for f in fix if f)
    lease = [x["lease"] for x in live if x.get("lease")]
    out["lease"] = {"n": len(lease), "data_from": LEASE_DATA_FROM,
                    "live_since_data": sum(1 for x in live if LEASE_DATA_FROM and x["created_at"] >= LEASE_DATA_FROM),
                    "wait_p50": pct([l["wait_ms"] for l in lease], 50), "wait_p90": pct([l["wait_ms"] for l in lease], 90),
                    "hold_p50": pct([l["hold_ms"] for l in lease], 50), "hold_p90": pct([l["hold_ms"] for l in lease], 90),
                    "multi_grant": sum(1 for l in lease if l["grants"] > 1), "lapsed": sum(l["lapsed"] for l in lease)}
    if repo == "codecast":
        tg = [t for x in live for t in (x.get("targets") or [])]
        out["targets"] = {"runs_with_list": sum(1 for x in live if x.get("targets")), "critical": collections.Counter(t["target"] for t in tg if t.get("critical")).most_common(),
                          "per": {k: {"n": len(v), "req_p50": pct([t["requested_ms"] for t in v], 50), "req_p90": pct([t["requested_ms"] for t in v], 90),
                                      "dep_p50": pct([t["deploying_ms"] for t in v], 50), "dep_p90": pct([t["deploying_ms"] for t in v], 90),
                                      "live_p50": pct([t["live_ms"] for t in v], 50), "live_p90": pct([t["live_ms"] for t in v], 90)}
                                  for k, v in collections.defaultdict(list, {k: [t for t in tg if t["target"] == k] for k in {t["target"] for t in tg}}).items()}}
        mc = [x["main_ci"] for x in live if x.get("main_ci")]
        out["main_ci"] = {"n": len(mc), "of": len(live), "queue_p50": pct([c["queue_ms"] for c in mc], 50), "queue_p90": pct([c["queue_ms"] for c in mc], 90),
                          "run_p50": pct([c["run_ms"] for c in mc], 50), "run_p90": pct([c["run_ms"] for c in mc], 90), "data_from": CI_DATA_FROM}
        out["rebases"] = sorted(collections.Counter(x["rebases"] for x in live).items())
        out["ship_tries"] = sorted(collections.Counter(x["ship_tries"] for x in live).items())
        out["local_ci_rounds"] = sorted(collections.Counter(x["local_ci_rounds"] for x in live).items())
        out["trip_causes"] = dict(sum((collections.Counter({k: max(0, v) for k, v in x["trip_causes"].items()}) for x in live), collections.Counter()))
    else:
        ci = [x["ci"] for x in live if x.get("ci")]
        out["ci"] = {"n": len(ci), "of": len(live), "queue_p50": pct([c["queue_ms"] for c in ci], 50), "queue_p90": pct([c["queue_ms"] for c in ci], 90),
                     "run_p50": pct([c["run_ms"] for c in ci], 50), "run_p90": pct([c["run_ms"] for c in ci], 90),
                     "leases_p50": pct([c["leases"] for c in ci], 50), "leases_p90": pct([c["leases"] for c in ci], 90), "data_from": CI_DATA_FROM,
                     "live_since_data": sum(1 for x in live if CI_DATA_FROM and x["created_at"] >= CI_DATA_FROM)}
        dl = [x["deploy"] for x in live if x.get("deploy")]
        got = [d for d in dl if d.get("deploy_run")]
        out["deploy"] = {"n": len(got), "no_commit": sum(1 for x in live if not x["landed_sha"]), "undeployed": sum(1 for d in dl if not d.get("deploy_run")),
                         "dispatch_p50": pct([d["dispatched_ms"] for d in got], 50), "dispatch_p90": pct([d["dispatched_ms"] for d in got], 90),
                         "deployed_p50": pct([d["deployed_ms"] for d in got], 50), "deployed_p90": pct([d["deployed_ms"] for d in got], 90),
                         "data_from": min((d["created_at"] for d in union_live_deploys), default=None)}
        out["retests"] = sorted(collections.Counter(x["retests"] for x in live if x["retests"] is not None).items())
        out["retests_all"] = sorted(collections.Counter(x["retests"] for x in rs if x["retests"] is not None).items())
        out["merge_tries"] = sorted(collections.Counter(x["merge_tries"] for x in live).items())
        out["trip_causes"] = dict(sum((collections.Counter(x["trip_causes"]) for x in live), collections.Counter()))
    import datetime
    trend_from = datetime.date.fromtimestamp(NOW / 1000) - datetime.timedelta(days=TREND_DAYS - 1)
    days = collections.defaultdict(list)
    for x in rows:
        if x["repo"] == repo and x["live_at"]: days[datetime.date.fromtimestamp(x["live_at"] / 1000)].append(x)
    out["daily"] = [{"day": d.isoformat(), "live": len(days.get(d, [])), "partial": d == datetime.date.fromtimestamp(NOW / 1000),
                     "p50": pct([x["total_ms"] for x in days.get(d, [])], 50), "p90": pct([x["total_ms"] for x in days.get(d, [])], 90)}
                    for d in (trend_from + datetime.timedelta(days=i) for i in range(TREND_DAYS))]
    out["stage_kinds"] = STAGE_KIND
    return out

def ci_queue_daily():
    import datetime
    d = collections.defaultdict(lambda: collections.defaultdict(list))
    for c in ci_leases:
        if not c.get("claimed_at") or c["queued_at"] < NOW - TREND_DAYS * 86400_000 or str(c.get("conclusion", "")).startswith(("superseded", "refused")): continue
        key = {("union-ai/union-mobile", "pull_request"): "union", ("codecast-sh/codecast", "push"): "codecast"}.get((c["repository"], c["event"]))
        if key: d[datetime.datetime.fromtimestamp(c["queued_at"] / 1000).strftime("%m-%d")][key].append(c["claimed_at"] - c["queued_at"])
    return {day: {k: {"n": len(v), "p50": pct(v, 50), "p90": pct(v, 90)} for k, v in ks.items()} for day, ks in d.items()}

oldest = min((r["created_at"] for r in runs), default=NOW)
result = {"generated_at": NOW, "ci_queue_daily": ci_queue_daily(), "window_days": DAYS, "trend_days": TREND_DAYS, "from": CUT,
          "runs_read_from": oldest, "runs_cover_window": oldest <= READ_CUT, "codecast": agg("codecast"), "union": agg("union"),
          "excluded_other_paths": sum(1 for r in runs if r.get("workflow_name") == "change" and r["created_at"] >= CUT and not repo_of(r)),
          "runs": [x for x in rows if x["created_at"] >= CUT]}
os.makedirs(os.path.dirname(os.path.abspath(A.out)), exist_ok=True)
json.dump(result, open(A.out + ".tmp", "w"), indent=1, default=str)
os.replace(A.out + ".tmp", A.out)
m = lambda v: "-" if v is None else f"{v/60000:.0f}m"
for repo in ("codecast", "union"):
    a = result[repo]
    print(f"== {repo}: {a['runs']} runs, {a['live']} live; p50 {m(a['p50_ms'])} p90 {m(a['p90_ms'])}; single-pass {a['single_pass']}, per change {a['per_change']}")
    print("  ends:", a["ends"])
    for s in a["stages"][:25]:
        print(f"  {s['stage']:<34} {s['kind']:<6} runs={s['runs']:<4} p50hit={m(s['p50_hit']):>6} p90hit={m(s['p90_hit']):>6} p50all={m(s['p50_all']):>5} p90all={m(s['p90_all']):>5} sum={s['sum_ms']/3600000:.0f}h single={s['sum_single_ms']/3600000:.0f}h")
    print("  trips(live):", a["trips_live"], "trips(all):", a["trips_all"], "causes:", a["trip_causes"])
    print("  lease:", {k: (m(v) if k.endswith(('p50', 'p90')) else v) for k, v in a["lease"].items()})
    for k in ("main_ci", "ci", "deploy"):
        if k in a: print(f"  {k}:", {kk: (m(v) if kk.endswith(('p50', 'p90')) else v) for kk, v in a[k].items()})
    if "targets" in a: print("  targets:", json.dumps(a["targets"], default=str)[:1500])
    print("  daily:", [(d["day"], d["live"], m(d["p50"]), m(d["p90"])) for d in a["daily"]])
    for k in ("rebases", "ship_tries", "local_ci_rounds", "retests", "retests_all", "merge_tries"):
        if k in a: print(f"  {k}:", a[k])
    print("  fix: runs", a["fix_runs"], "p50", m(a["fix_p50_hit"]), "share", round(a["fix_ms_total"] / max(1, a["total_ms_sum"]), 3))
print("excluded (other paths):", result["excluded_other_paths"])
