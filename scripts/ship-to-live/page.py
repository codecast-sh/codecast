#!/usr/bin/env python3
"""Render measure.py's out.json as the live Ship → Live page: <site>/index.html, plus the data behind every figure:
<site>/runs.csv (one row per run, its stage minutes) and <site>/data.json (every aggregate the page draws).

Usage: python3 page.py [--in FILE] [--site DIR] [--files-url URL]
  --files-url: where the published bundle's files are served (https://a.codecast.sh/<slug>/). Data links are absolute:
  a relative link read through the codecast.sh/a/<slug> wrapper resolves to the app's 404 page, not the file.
"""
import argparse, csv, datetime, html, json, math, os

ap = argparse.ArgumentParser()
ap.add_argument("--in", dest="inp", default=os.path.expanduser("~/.local/state/ship-to-live/out.json"))
ap.add_argument("--site", default=os.path.expanduser("~/.local/state/ship-to-live/site"))
ap.add_argument("--files-url", default="")
A = ap.parse_args()
o = json.load(open(A.inp))
os.makedirs(A.site, exist_ok=True)
E = html.escape
c, u = o["codecast"], o["union"]

def m(ms):
    if ms is None: return "–"
    mins = ms / 60000
    if mins < 1: return "&lt;1m"
    if mins < 90: return f"{mins:.0f}m"
    return f"{mins / 60:.1f}h"
def when(ms): return datetime.datetime.fromtimestamp(ms / 1000).strftime("%b %-d %H:%M")
def label(stage): return f"Before {stage[len('gap → '):]}: earlier rounds + waiting" if stage.startswith("gap → ") else stage

KIND = {"work": "working", "wait": "waiting", "gap": "earlier rounds + waiting", "fix": "fixing (session)", "person": "waiting on a person", "mixed": "work, fixes and waiting, not split", "book": "bookkeeping"}

# ── runs.csv ─────────────────────────────────────────────────────────────────
names = sorted({k for x in o["runs"] for k in (x.get("stages") or {})})
with open(os.path.join(A.site, "runs.csv"), "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["run_id", "repo", "created", "end", "total_min", "multi_visit", "trips_back"] + [f"min:{label(s)}" for s in names])
    for x in sorted(o["runs"], key=lambda x: x["created_at"]):
        st = x.get("stages") or {}
        w.writerow([x["id"], x["repo"], when(x["created_at"]), x["end"], round(x["total_ms"] / 60000, 1) if x["total_ms"] else "",
                    x["multi"], x.get("check_trips")] + [round(st[s] / 60000, 1) if st.get(s) else "" for s in names])

# data.json: everything the page draws. Per run it keeps only what the page's figures are built from: no fail reasons,
# task, team or runner machine, which the page draws nowhere. measure.py writes only the task today; a report saved
# before Dec 29, 2026 still holds the others, and this file is published.
DROP = {"fail_reason", "task", "team", "runner"}
with open(os.path.join(A.site, "data.json"), "w") as f:
    json.dump({**o, "runs": [{k: v for k, v in x.items() if k not in DROP} for x in o["runs"]]}, f, default=str)
BASE = A.files_url.rstrip("/") + "/" if A.files_url else ""
def dl(name): return f"<a href='{BASE}{name}' download>{name}</a>"
def src(text, *keys):
    """A figure's source: the tables it reads, and where its numbers sit in the downloadable data."""
    where = " · ".join(f"<code>{E(k)}</code>" for k in keys)
    return f"<p class=src>Source: {text}{' · data: ' + where if keys else ''}</p>"

# ── pieces ───────────────────────────────────────────────────────────────────
def total(a): return sum(s["sum_ms"] for s in a["stages"]) or 1

def headline(a, name, live_def):
    return f"""<div class=card><h3>{name}</h3><p class=sub>{live_def}</p>
<div class=kpis><div><b>{m(a['p50_ms'])}</b><span>p50 per run</span></div><div><b>{m(a['p90_ms'])}</b><span>p90 per run</span></div>
<div><b>{m(a['per_change']['p50_ms'])}</b><span>p50 per change</span></div><div><b>{m(a['per_change']['p90_ms'])}</b><span>p90 per change</span></div></div>
<p class=sub>{a['runs']} runs started · {a['live']} reached Live ({100 * a['live'] / max(1, a['runs']):.0f}%) · no fix round: p50 {m(a['single_pass']['p50_ms'])}, p90 {m(a['single_pass']['p90_ms'])} ({a['single_pass']['n']} runs) · with one: p50 {m(a['multi_pass']['p50_ms'])}, p90 {m(a['multi_pass']['p90_ms'])} ({a['multi_pass']['n']}){f" · {a['unknown_rounds']} more whose rounds are not recorded" if a['unknown_rounds'] else ""} · per change = first press → first Live</p></div>"""

def top_delays(a):
    t = total(a)
    items = [s for s in a["stages"] if s["kind"] not in ("book", "work", "mixed")][:3]
    return "<ol class=top>" + "".join(
        f"<li><b>{E(label(s['stage']))}</b> <span class='pill {s['kind']}'>{KIND[s['kind']]}</span> {100 * s['sum_ms'] / t:.0f}% of all Ship → Live time · "
        f"{s['runs']} runs, p50 {m(s['p50_hit'])}, p90 {m(s['p90_hit'])} when hit<br><span class=ids>longest: {' '.join(E(i) for i in s['top_runs'][:3])}</span></li>"
        for s in items) + "</ol>"

def kind_split(a):
    t = total(a); k = {}
    for s in a["stages"]: k[s["kind"]] = k.get(s["kind"], 0) + s["sum_ms"]
    order = ["wait", "person", "gap", "mixed", "work", "fix", "book"]
    segs = "".join(f"<i class='{x}' style='width:{100 * k.get(x, 0) / t:.2f}%'></i>" for x in order if k.get(x))
    legend = " · ".join(f"<span class='pill {x}'>{KIND[x]}</span> {100 * k[x] / t:.0f}%" for x in order if k.get(x, 0) / t >= 0.005)
    return f"<div class=stack>{segs}</div><p class=legend>{legend}</p>"

def stage_table(a):
    t = total(a)
    rows = "".join(
        f"<tr><td>{E(label(s['stage']))}</td><td><span class='pill {s['kind']}'>{KIND[s['kind']]}</span></td><td class=n>{s['runs']}</td>"
        f"<td class=n>{m(s['p50_hit'])}</td><td class=n>{m(s['p90_hit'])}</td><td class=n>{m(s['p50_all'])}</td><td class=n>{m(s['p90_all'])}</td>"
        f"<td class=n><div class=bar><i style='width:{100 * s['sum_ms'] / t:.1f}%'></i></div>{100 * s['sum_ms'] / t:.1f}%</td><td class=ids>{' '.join(E(i) for i in s['top_runs'][:2])}</td></tr>"
        for s in a["stages"] if s["sum_ms"] >= 0.002 * t)
    return ("<table><thead><tr><th>Stage</th><th>Kind</th><th>Runs ≥30s</th><th>p50 when hit</th><th>p90 when hit</th><th>p50 all</th><th>p90 all</th>"
            "<th>Share</th><th>Longest</th></tr></thead><tbody>" + rows + "</tbody></table>")

def trend_svg():
    """p50 and p90 per repo by the day runs reached Live, log scale (minutes)."""
    W, H, L, R, T, B = 900, 260, 52, 16, 14, 34
    days = [d["day"] for d in c["daily"]]
    vals = [d[k] for a in (c, u) for d in a["daily"] for k in ("p50", "p90") if d[k]]
    if not vals: return "<p class=sub>No runs reached Live in the trend window.</p>"
    lo, hi = math.log10(max(5, min(vals) / 60000 * 0.8)), math.log10(max(vals) / 60000 * 1.2)
    x = lambda i: L + (W - L - R) * (i / max(1, len(days) - 1))
    y = lambda ms: T + (H - T - B) * (1 - (math.log10(max(ms / 60000, 1)) - lo) / max(1e-9, hi - lo))
    out = [f"<svg viewBox='0 0 {W} {H}' class=trend role=img aria-label='Ship to Live p50 and p90 by day'>"]
    for mins in (10, 30, 60, 120, 240, 480, 960, 1920, 3840):
        if lo <= math.log10(mins) <= hi:
            yy = y(mins * 60000)
            out.append(f"<line x1={L} x2={W - R} y1={yy:.1f} y2={yy:.1f} class=grid /><text x={L - 6} y={yy + 4:.1f} class=ax text-anchor=end>{m(mins * 60000)}</text>")
    for i, d in enumerate(days):
        out.append(f"<text x={x(i):.1f} y={H - 12} class=ax text-anchor=middle>{d[5:]}</text>")
    for a, cls in ((c, "cc"), (u, "un")):
        for k, dash in (("p50", ""), ("p90", " stroke-dasharray='5 4'")):
            pts = [(x(i), y(d[k])) for i, d in enumerate(a["daily"]) if d[k]]
            out.append(f"<polyline class='{cls}' fill=none{dash} points='{' '.join(f'{px:.1f},{py:.1f}' for px, py in pts)}' />")
            out += [f"<circle class='{cls}' cx={px:.1f} cy={py:.1f} r=2.5><title>{k} {m(d[k])} ({d['live']} runs, {d['day']})</title></circle>"
                    for (px, py), d in zip(pts, [d for d in a["daily"] if d[k]])]
    out.append("</svg>")
    return "".join(out) + "<p class=legend><span class='sw cc'></span>Codecast <span class='sw un'></span>Union · solid p50, dashed p90 · by the day a run reached Live · today is partial</p>"

def trend_table():
    rows = "".join(f"<tr><td>{d1['day']}{' (so far)' if d1['partial'] else ''}</td><td class=n>{d1['live']}</td><td class=n>{m(d1['p50'])}</td><td class=n>{m(d1['p90'])}</td>"
                   f"<td class=n>{d2['live']}</td><td class=n>{m(d2['p50'])}</td><td class=n>{m(d2['p90'])}</td></tr>" for d1, d2 in zip(c["daily"], u["daily"]))
    return ("<table class=mini><thead><tr><th>Day reached Live</th><th>Codecast runs</th><th>p50</th><th>p90</th><th>Union runs</th><th>p50</th><th>p90</th></tr></thead><tbody>"
            + rows + "</tbody></table>")

def dist(pairs, head):
    t = sum(n for _, n in pairs) or 1
    return (f"<table class=mini><thead><tr><th>{head}</th><th>Runs</th><th></th></tr></thead><tbody>"
            + "".join(f"<tr><td class=n>{k}</td><td class=n>{n}</td><td><div class=bar><i style='width:{100 * n / t:.1f}%'></i></div>{100 * n / t:.0f}%</td></tr>" for k, n in pairs)
            + "</tbody></table>")

def ends(a):
    t = sum(n for _, n in a["ends"]) or 1
    return ("<table class=mini><thead><tr><th>Where runs ended</th><th>Runs</th><th>Share</th></tr></thead><tbody>"
            + "".join(f"<tr class='{'live' if e == 'Live' else ''}'><td>{E(e)}</td><td class=n>{n}</td><td class=n>{100 * n / t:.0f}%</td></tr>" for e, n in a["ends"]) + "</tbody></table>")

def targets():
    per, crit = c["targets"]["per"], dict(c["targets"]["critical"]); n = sum(crit.values()) or 1
    return ("<table><thead><tr><th>Target</th><th>Last to go live in</th><th>Runs touching it</th><th>Merge → requested p50 / p90</th><th>Requested → live p50 / p90</th><th>Merge → live p50 / p90</th></tr></thead><tbody>"
            + "".join(f"<tr><td>{t}</td><td class=n>{crit.get(t, 0)} ({100 * crit.get(t, 0) / n:.0f}%)</td><td class=n>{v['n']}</td><td class=n>{m(v['req_p50'])} / {m(v['req_p90'])}</td>"
                      f"<td class=n>{m(v['dep_p50'])} / {m(v['dep_p90'])}</td><td class=n>{m(v['live_p50'])} / {m(v['live_p90'])}</td></tr>"
                      for t, v in sorted(per.items(), key=lambda kv: -crit.get(kv[0], 0))) + "</tbody></table>")

def ci_queue():
    q = o["ci_queue_daily"]
    return ("<table class=mini><thead><tr><th>Day</th><th>Union landing CI</th><th>queue p50</th><th>p90</th><th>Codecast main CI</th><th>queue p50</th><th>p90</th></tr></thead><tbody>"
            + "".join(f"<tr><td>{d}</td><td class=n>{v.get('union', {}).get('n', '')}</td><td class=n>{m(v.get('union', {}).get('p50'))}</td><td class=n>{m(v.get('union', {}).get('p90'))}</td>"
                      f"<td class=n>{v.get('codecast', {}).get('n', '')}</td><td class=n>{m(v.get('codecast', {}).get('p50'))}</td><td class=n>{m(v.get('codecast', {}).get('p90'))}</td></tr>"
                      for d, v in sorted(q.items())) + "</tbody></table>")

stale = "" if o.get("runs_cover_window") else f"<p class=warn>The fetch reached back only to {when(o['runs_read_from'])}, short of the window: raise WINDOW_DAYS in fetch.ts.</p>"
lease_from = when(c["lease"]["data_from"]) if c["lease"]["data_from"] else "–"
ud = u["deploy"]

page = f"""<!DOCTYPE html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Ship click → Live, Codecast and Union</title>
<style>
:root{{--bg:#fbfaf7;--fg:#1d1d1b;--mut:#6b6a66;--line:#e4e1da;--card:#fff;--work:#3b7dd8;--wait:#d9822b;--gap:#a7a39a;--fix:#7a5cc7;--person:#c94f4f;--mixed:#4f9a94;--book:#cfcac0;--live:#2f8f5b;--cc:#3b7dd8;--un:#d9822b}}
@media (prefers-color-scheme:dark){{:root{{--bg:#161614;--fg:#ecebe6;--mut:#9b9a94;--line:#2f2e2a;--card:#1e1e1b;--gap:#77746c;--book:#4a4842}}}}
body{{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,-apple-system,system-ui,sans-serif}}
main{{max-width:1180px;margin:0 auto;padding:28px 20px 60px}}
h1{{font-size:24px;margin:0 0 4px}} h2{{font-size:18px;margin:34px 0 8px;border-bottom:1px solid var(--line);padding-bottom:6px}} h3{{margin:0 0 2px;font-size:16px}}
.sub,.legend{{color:var(--mut);margin:4px 0}} .src{{color:var(--mut);font-size:12px;margin:2px 0 10px}} .warn{{color:var(--person);font-weight:600}} .ids{{font:12px ui-monospace,Menlo,monospace;color:var(--mut)}}
.grid{{display:grid;grid-template-columns:1fr 1fr;gap:16px}} @media(max-width:800px){{.grid{{grid-template-columns:1fr}}}}
.card{{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}}
.kpis{{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:12px 0}} .kpis div{{display:flex;flex-direction:column}} .kpis b{{font-size:26px;font-variant-numeric:tabular-nums}} .kpis span{{color:var(--mut);font-size:12px}}
table{{border-collapse:collapse;width:100%;margin:8px 0;background:var(--card)}} th,td{{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}} th{{font-size:12px;color:var(--mut);font-weight:600}}
td.n{{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}} table.mini{{width:auto;min-width:300px}} tr.live td{{color:var(--live);font-weight:600}}
.bar{{display:inline-block;width:80px;height:8px;background:var(--line);border-radius:4px;margin-right:6px;vertical-align:middle;overflow:hidden}} .bar i{{display:block;height:100%;background:var(--fg);opacity:.55}}
.stack{{display:flex;height:16px;border-radius:5px;overflow:hidden;margin:8px 0}} .stack i{{display:block;height:100%}}
.pill{{display:inline-block;padding:0 7px;border-radius:9px;font-size:11px;color:#fff;white-space:nowrap}}
.work{{background:var(--work)}} .wait{{background:var(--wait)}} .gap{{background:var(--gap)}} .fix{{background:var(--fix)}} .person{{background:var(--person)}} .mixed{{background:var(--mixed)}} .book{{background:var(--book);color:var(--fg)}}
ol.top li{{margin-bottom:10px}} .flex{{display:flex;gap:24px;flex-wrap:wrap;align-items:flex-start}}
svg.trend{{width:100%;height:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}} svg .grid{{stroke:var(--line)}} svg .ax{{fill:var(--mut);font-size:11px}}
polyline.cc{{stroke:var(--cc);stroke-width:2}} polyline.un{{stroke:var(--un);stroke-width:2}} circle.cc{{fill:var(--cc)}} circle.un{{fill:var(--un)}}
.sw{{display:inline-block;width:14px;height:3px;vertical-align:middle;margin:0 4px 0 10px}} .sw.cc{{background:var(--cc)}} .sw.un{{background:var(--un)}}
</style></head><body><main>
<h1>Ship click → Live</h1>
<p class=sub>Change-flow runs started in the last {o['window_days']} days ({when(o['from'])} → {when(o['generated_at'])} PT), by the repository they shipped: codecast-sh/codecast and union-ai/union-mobile. Refreshed every 6 hours. Data: {dl('runs.csv')} (every run, its end and stage minutes) and {dl('data.json')} (every figure on this page).</p>
{stale}
<div class=grid>
{headline(c, "Codecast", "Live = every deploy target the change touched is live")}
{headline(u, "Union", f"Live = landed on main. Then a production deploy: sent p50 {m(ud['dispatch_p50'])}, p90 {m(ud['dispatch_p90'])} after landing; live p50 {m(ud['deployed_p50'])}, p90 {m(ud['deployed_p90'])}. {ud['n']} landings matched to a deploy, {ud['undeployed']} not deployed yet, {ud['no_commit']} with no commit recorded, so their deploy is unknown")}
</div>
{src("prod <code>workflow_runs</code> (change flow), run created_at → the Live station's completed_at (Codecast: Deploy's Live; Union: Land's or Drive's Merged). Union deploy: prod <code>deploys</code> (union-mobile production), the first one live after the landing whose commits name the landed commit or whose sha landed after it (main only fast-forwards); sent = sent_at, else created_at", "runs.csv total_min, end", "data.json codecast|union: p50_ms, p90_ms, per_change, union.deploy")}

<h2>Daily trend, last {o['trend_days']} days</h2>
{trend_svg()}
{trend_table()}
{src("prod <code>workflow_runs</code>, live runs grouped by the day they reached Live", "data.json codecast.daily, union.daily")}

<h2>Biggest delays</h2>
<p class=sub>The three largest non-working buckets of Ship → Live time in the window. Union's “Drive to main” station is left out: one session reviews, waits for CI, fixes and lands inside it, and only its lease waits are recorded apart.</p>
<div class=grid><div class=card><h3>Codecast</h3>{top_delays(c)}{kind_split(c)}</div><div class=card><h3>Union</h3>{top_delays(u)}{kind_split(u)}</div></div>
{src("<code>workflow_runs.node_statuses</code> (each station's last visit), with lease waits from <code>repo_lease_grants</code> and CI queue/run from <code>ci_leases</code> carved out of the station they sit in (a Drive run records no commits, so its CI time stays inside “Drive to main”)", "runs.csv min:* columns", "data.json codecast.stages, union.stages")}

<h2>Stages, Codecast</h2>{stage_table(c)}
{src("as Biggest delays; p50/p90 over live runs, “when hit” over runs that spent ≥30s there", "runs.csv min:*", "data.json codecast.stages")}
<h2>Stages, Union</h2>{stage_table(u)}
{src("as Biggest delays", "runs.csv min:*", "data.json union.stages")}

<h2>Codecast: what Live waits on after the merge</h2>
<p class=sub>The deploys the Deploy segment waited on ({c['targets']['runs_with_list']} runs), timed from the merge. Requested = codecast asked for the deploy (main CI green, then the target's schedule).</p>
{targets()}
{src("prod <code>deploys</code> rows named in the Deploy segment's output (Live: … dp-N), times from the run's merge", "data.json codecast.targets")}

<h2>Queues</h2>
<div class=flex>
<div><h3>CI pool: waiting for a host</h3>{ci_queue()}{src("prod <code>ci_leases</code>, queued_at → claimed_at of runs that ran (superseded and refused left out)", "data.json ci_queue_daily")}</div>
<div><h3>Repo lease line</h3><table class=mini><thead><tr><th></th><th>Codecast</th><th>Union</th></tr></thead><tbody>
<tr><td>Runs with a grant</td><td class=n>{c['lease']['n']}</td><td class=n>{u['lease']['n']}</td></tr>
<tr><td>Wait p50 / p90</td><td class=n>{m(c['lease']['wait_p50'])} / {m(c['lease']['wait_p90'])}</td><td class=n>{m(u['lease']['wait_p50'])} / {m(u['lease']['wait_p90'])}</td></tr>
<tr><td>Hold p50 / p90</td><td class=n>{m(c['lease']['hold_p50'])} / {m(c['lease']['hold_p90'])}</td><td class=n>{m(u['lease']['hold_p50'])} / {m(u['lease']['hold_p90'])}</td></tr>
</tbody></table>{src("prod <code>repo_lease_grants</code>, asked_at → granted_at → ended_at, all runs in the window holding a grant", "data.json codecast.lease, union.lease")}</div>
</div>

<h2>Rounds and outcomes</h2>
<div class=flex>
<div><h3>Codecast: trips back to Check</h3>{dist(c['trips_live'], 'Trips')}</div>
<div><h3>Codecast: Local CI runs</h3>{dist(c['local_ci_rounds'], 'Runs of Local CI')}</div>
<div><h3>Union: rounds back to Land (Drive runs not recorded)</h3>{dist(u['trips_live'], 'Extra rounds')}</div>
<div><h3>Union: CI again, main moved (Drive runs not recorded)</h3>{dist(u['retests_all'], 'Retests')}</div>
</div>
<div class=flex><div><h3>Codecast</h3>{ends(c)}</div><div><h3>Union</h3>{ends(u)}</div></div>
{src("<code>workflow_runs</code> visit counts (rounds) and status, current station and stop cause (where runs ended)", "runs.csv trips_back, end", "data.json codecast|union: trips_live, local_ci_rounds, retests_all, ends")}

<h2>How this is measured</h2>
<ul class=sub>
<li>Counted: runs filed in the Codecast and Union teams' workspaces. Runs in someone's personal workspace are not. The page counted those too until Dec 29, 2026: leaving them out took about 4% off Codecast's runs and 3% off Union's.</li>
<li>Start is the run's creation (the Ship press). Each station's time is its <i>last</i> visit: a run keeps one start and end per station. Earlier rounds show as "Before X: earlier rounds + waiting", together with waiting between stations. Runs with no fix round ({c['single_pass']['n']} + {u['single_pass']['n']}) break down exactly.</li>
<li>Lease waits come from the lease ledger (from {lease_from}). CI queue and run time come from the CI pool's leases, matched by commit. Codecast deploy times come from the deploys the Deploy segment named. Union deploys come from the same deploys table (production target).</li>
<li>Not split: Codecast Local CI slot wait vs run (kept on each runner Mac), and a fix session's queue vs work. Union's Drive runs keep one start and end for review, CI, fixes and landing together, so their rounds are not recorded. Trip counts are lower bounds for runs resumed with visits reset ({c['visits_reset_runs']} + {u['visits_reset_runs']}).</li>
<li>Source: <code>scripts/ship-to-live/</code> in codecast-sh/codecast (fetch.ts → measure.py → page.py, refresh.sh runs all three and republishes).</li>
</ul>
</main></body></html>"""
open(os.path.join(A.site, "index.html"), "w").write(page)
print("wrote", A.site)
