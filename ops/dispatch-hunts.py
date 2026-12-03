#!/usr/bin/env python3
"""Safqa hunt dispatcher — VM-cron backstop for GitHub Actions schedules.

Why this exists (diagnosed 2026-12-02): GitHub's `schedule` delivery for
Omar08263/safqa-hunter is severely unreliable — feed-hunt (cron every 2h)
delivered ~1-2 runs/day at random times; mega-hunt (hourly) and hot-lane
(30-min) delivered zero schedule events on 2026-12-02 despite workflows
being `active` on the default branch. GitHub drops/delays schedules under
load; that cannot be fixed repo-side, so this dispatcher triggers the same
workflows via workflow_dispatch from a VM cron instead.

Safety gates (ZG):
- D1 read-quota probe (1-row query) before any hunt dispatch: while the
  free read quota is exhausted (error 7500 until 00:00 UTC) hunts are
  skipped, not failed. Hunter plan reads are ~300 rows/run (fixed +
  cached), so post-renewal consumption is <2% of the 5M/day quota.
- Skip-if-running: never dispatch a workflow that already has an
  in_progress/queued run (GitHub's own occasional schedule fire is
  absorbed the same way — it resets the age clock).
- Cadence thresholds mirror the intended GitHub crons.

Usage:
  dispatch-hunts.py            # normal gated pass (VM cron)
  dispatch-hunts.py --dry      # print decisions, dispatch nothing
  dispatch-hunts.py --force safqa-mega-hunt   # manual test (bypasses D1 gate + age)
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

REPO = "Omar08263/safqa-hunter"
REF = "safqa"
TOKEN_FILE = os.path.expanduser("~/workspace/creds/github_pat_classic_omar08263.txt")
LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dispatch-log.txt")

CF_ACCOUNT = "d8144ffa208839893795dbac81f2438f"
D1_ID = "63fe0a16-276c-493c-9889-d7c971422783"
# Second write shard (sutoor account, D1 safqa2): noon/amazon-eg/azzam/wayup write here with
# their OWN daily budget. A dead MAIN read quota must not starve shard hunts (2026-12-03:
# main reads 121.8% exhausted while sutoor sat at 34% — every mega dispatch was skipped).
SHARD_ACCOUNT = "8d3e5f42d1547fe22364454f6a57dcf8"
SHARD_D1_ID = "c1024e3f-7d1d-4c4e-9a0a-f96c3f52e9f9"

WORKFLOWS = [
    # (name, file, min_age_minutes, dispatch inputs)
    ("safqa-mega-hunt", "safqa-mega-hunt.yml", 55, []),
    ("safqa-feed-hunt", "safqa-feed-hunt.yml", 115, []),
    ("safqa-hunt", "safqa-hunt.yml", 23 * 60, []),
    ("safqa-hot-lane", "safqa-hot-lane.yml", 0,
     ["-f", "minutes=350", "-f", "per_store=20", "-f", "identities=4", "-f", "self_restart=true"]),
]


def log(msg: str) -> None:
    line = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} {msg}"
    print(line)
    with open(LOG_FILE, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def gh_env() -> dict:
    env = dict(os.environ)
    with open(TOKEN_FILE, encoding="utf-8") as f:
        env["GH_TOKEN"] = f.read().strip()
    return env


def gh_api(path: str, env: dict):
    out = subprocess.run(
        ["gh", "api", path], env=env, capture_output=True, text=True, timeout=60
    )
    if out.returncode != 0:
        raise RuntimeError(f"gh api {path} failed: {out.stderr.strip()[:200]}")
    return json.loads(out.stdout)


def d1_read_alive(account: str = CF_ACCOUNT, d1_id: str = D1_ID, label: str = "main") -> bool:
    """1-row probe against a D1. False while the free read quota
    is exhausted (Cloudflare error 7500 until 00:00 UTC)."""
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request

    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{account}"
        f"/d1/database/{d1_id}/query"
    )
    # COUNT over the tiny settings table actually reads rows, so it trips
    # Cloudflare error 7500 while the free read quota is exhausted
    # (a bare SELECT 1 reads 0 rows and passes even when quota is dead).
    body = json.dumps({"sql": "SELECT COUNT(*) AS c FROM settings"}).encode()
    # Audit 2026-12-03 (B-25): a transient network error must not read as "quota dead"
    # (that silently stopped all hunting). Retry the probe 3x; only a persistent
    # failure (or an HTTP error from Cloudflare itself) counts as not-alive.
    for attempt in range(3):
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", "application/json")
        add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status == 200
        except urllib.error.HTTPError as e:
            log(f"D1 probe [{label}] HTTP {e.code} — read quota dead or API error")
            return False
        except Exception as e:  # network etc. — retry before declaring dead
            log(f"D1 probe [{label}] error ({type(e).__name__}) attempt {attempt + 1}/3")
            if attempt < 2:
                time.sleep(5)
    return False


def latest_runs(wf_file: str, env: dict) -> list:
    data = gh_api(f"repos/{REPO}/actions/workflows/{wf_file}/runs?per_page=5", env)
    return data.get("workflow_runs", [])


def dispatch(wf_file: str, inputs: list, env: dict) -> None:
    cmd = ["gh", "workflow", "run", wf_file, "--repo", REPO, "--ref", REF] + inputs
    out = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise RuntimeError(f"dispatch {wf_file} failed: {out.stderr.strip()[:300]}")


def main() -> int:
    args = sys.argv[1:]
    dry = "--dry" in args
    force = None
    if "--force" in args:
        i = args.index("--force")
        force = args[i + 1] if i + 1 < len(args) else None

    env = gh_env()
    now = datetime.now(timezone.utc)

    shard_only = False
    if not force and not d1_read_alive():
        # Main D1 reads dead: shard hunts (mega = noon/amazon-eg on sutoor) can still run
        # on their own budget — dispatch mega only instead of starving everything.
        if d1_read_alive(SHARD_ACCOUNT, SHARD_D1_ID, "shard"):
            shard_only = True
            log("main D1 read quota exhausted; shard alive — dispatching safqa-mega-hunt only")
        else:
            log("pass skipped: D1 read quota exhausted on main+shard (renews 00:00 UTC)")
            return 0

    for name, wf_file, min_age_min, inputs in WORKFLOWS:
        if shard_only and name != "safqa-mega-hunt":
            continue
        if force and name != force:
            continue
        try:
            runs = latest_runs(wf_file, env)
        except Exception as e:
            log(f"{name}: run-list failed ({e}) — skipped")
            continue

        active = [r for r in runs if r["status"] in ("in_progress", "queued")]
        if active:
            log(f"{name}: run {active[0]['id']} already {active[0]['status']} — skipped")
            continue

        if not force and runs:
            last = datetime.fromisoformat(runs[0]["created_at"].replace("Z", "+00:00"))
            age_min = (now - last).total_seconds() / 60
            if age_min < min_age_min:
                log(f"{name}: last run {age_min:.0f}m ago (< {min_age_min}m) — skipped")
                continue
            log(f"{name}: last run {age_min:.0f}m ago — due")
        elif not runs:
            log(f"{name}: no runs on record — due")

        if dry:
            log(f"{name}: [dry] would dispatch {wf_file} {' '.join(inputs)}")
            continue
        try:
            dispatch(wf_file, inputs, env)
            log(f"{name}: dispatched {wf_file} via workflow_dispatch")
        except Exception as e:
            log(f"{name}: DISPATCH FAILED ({e})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
