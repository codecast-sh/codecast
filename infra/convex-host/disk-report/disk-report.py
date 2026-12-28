#!/usr/bin/env python3
"""Send how full this server's disks are to PostHog, as one `server_disk` event (README.md beside this file).

It reads two disk figures, sends once and ends. A failure sends nothing: the alarm on silence covers it.
`--print` shows the event without sending it.
"""
import json
import os
import sys
import urllib.request
import uuid

# The public, write-only key every codecast app ships with (packages/mobile/.env.production). It can read nothing.
KEY = "phc_Qfq3Fhk6pyxB8vkDoUVqSKvAgiVkqR3ARoAtwaYqE6Z"
URL = os.environ.get("DISK_REPORT_URL", "https://us.i.posthog.com/i/v0/e/")
HOST = os.environ.get("DISK_REPORT_HOST", "convex-prod")
SEND_LIMIT_S = 10


def figures(name, path, statvfs=os.statvfs):
    """Size and free space, as `df` counts them: free is what a program without root may still write."""
    s = statvfs(path)
    size, free = s.f_blocks * s.f_frsize, s.f_bavail * s.f_frsize
    if size <= 0:
        raise SystemExit(f"{path} has no size")
    return {f"{name}_size_bytes": size, f"{name}_free_bytes": free, f"{name}_free_percent": round(100 * free / size, 1)}


def report(host=HOST, data="/srv", statvfs=os.statvfs, ismount=os.path.ismount):
    # Without its own disk there, /srv reads as the root disk, and that figure would pass for good news.
    if not ismount(data):
        raise SystemExit(f"{data} is not a disk of its own: nothing sent")
    return {"host": host, **figures("srv", data, statvfs), **figures("root", "/", statvfs)}


def event(properties):
    # No person behind it, and no place looked up from the server's address.
    return {
        "api_key": KEY,
        "event": "server_disk",
        "distinct_id": str(uuid.uuid4()),
        "properties": {"source": "convex_host", "$process_person_profile": False, "$geoip_disable": True, **properties},
    }


def send(body, url=URL):
    request = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json", "User-Agent": "server-disk"})
    with urllib.request.urlopen(request, timeout=SEND_LIMIT_S) as answer:
        answer.read(1000)


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--print"]):
        raise SystemExit("usage: disk-report.py [--print]")
    found = report()
    if sys.argv[1:]:
        print(json.dumps(found, indent=2))
    else:
        try:
            send(event(found))
        except OSError as e:
            raise SystemExit(f"not sent: {e}")
