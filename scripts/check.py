#!/usr/bin/env python3
"""LAAI status checker: probes every check in services.json and writes status, summary and history JSON. Stdlib only."""

import http.client
import json
import os
import shutil
import sys
import time
import traceback
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

_ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
_PUBLIC_DIR = os.path.join(_ROOT, "public")
SERVICES_FILE = os.path.join(_ROOT, "services.json")
# Output paths are overridable so the workflow can write into its data-branch checkout.
STATUS_FILE = os.environ.get("STATUS_JSON_PATH", os.path.join(_PUBLIC_DIR, "status.json"))
HISTORY_FILE = os.environ.get("HISTORY_JSON_PATH", os.path.join(_PUBLIC_DIR, "history.json"))
SUMMARY_FILE = os.environ.get("SUMMARY_JSON_PATH", os.path.join(_PUBLIC_DIR, "summary.json"))

TIMEOUT_SEC = 15
DEGRADED_MS = 5000
RETRY_DELAY_SEC = 3
MAX_BODY_BYTES = 1_000_000
HISTORY_RETENTION_DAYS = 90
DAYS_SHOWN = 90
RECENT_RUNS = 50
GROUP_ORDER = ("applications", "websites")
SEVERITY = {"operational": 0, "degraded": 1, "down": 2}
# Records written before services.json were keyed by display name instead of check id.
LEGACY_SERVICE_IDS = {"Esteno Website": "esteno-web"}


def iso_z(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_ts(raw) -> datetime | None:
    """Parse an ISO timestamp ("Z" or offset) as aware UTC; None if unparseable."""
    try:
        ts = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)


def worst(statuses) -> str | None:
    statuses = [s for s in statuses if s in SEVERITY]
    return max(statuses, key=SEVERITY.get) if statuses else None


def json_matches(body: bytes, expected: dict) -> bool:
    """True if body is a JSON object whose listed top-level keys equal the expected values (type-strict: 1 != true)."""
    try:
        data = json.loads(body)
    except (ValueError, RecursionError):  # RecursionError: pathologically nested body
        return False
    canon = lambda v: json.dumps(v, sort_keys=True)
    return isinstance(data, dict) and all(k in data and canon(data[k]) == canon(v) for k, v in expected.items())


def check_url(url: str, expect_json: dict | None = None) -> tuple[str, int | None, int | None]:
    """GET url and classify it. Returns (status, http_status, response_time_ms); http_status is None if no response arrived."""
    start = time.monotonic()
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=TIMEOUT_SEC) as resp:
            elapsed_ms = (time.monotonic() - start) * 1000
            code = resp.status
            body = resp.read(MAX_BODY_BYTES) if expect_json is not None else b""
    except urllib.error.HTTPError as e:
        e.close()
        return "down", e.code, round((time.monotonic() - start) * 1000)
    except (OSError, http.client.HTTPException):  # DNS, connection, TLS, timeout (URLError is an OSError)
        return "down", None, None

    if not 200 <= code < 400:
        return "down", code, round(elapsed_ms)
    if expect_json is not None and not json_matches(body, expect_json):
        return "down", code, round(elapsed_ms)
    return ("operational" if elapsed_ms < DEGRADED_MS else "degraded"), code, round(elapsed_ms)


def run_checks(checks: list) -> list:
    """Probe all checks concurrently; each down result is retried once after RETRY_DELAY_SEC and the retry is kept,
    unless only the first attempt got an HTTP response."""
    probe = lambda c: check_url(c["url"], c.get("expect_json"))
    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        results = list(pool.map(probe, checks))
        retry = [i for i, r in enumerate(results) if r[0] == "down"]
        if retry:
            time.sleep(RETRY_DELAY_SEC)
            for i, r in zip(retry, pool.map(probe, [checks[i] for i in retry])):
                # Keeping the HTTP code means the network guard fires only when no attempt got a response.
                if r[1] is not None or results[i][1] is None:
                    results[i] = r
    return results


def load_json(path: str):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: str, data, indent: int | None = None) -> None:
    """Write JSON via a temp file and rename, so an interrupted run never leaves a half-written file."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        if isinstance(data, list):  # one record per line keeps the large history readable on the data branch
            f.write("[\n" + ",\n".join(json.dumps(r, separators=(",", ":")) for r in data) + "\n]\n")
        else:
            json.dump(data, f, indent=indent, separators=(",", ": ") if indent else (",", ":"))
    os.replace(tmp, path)


def load_services(path: str) -> list:
    """Load products from services.json; raises on missing fields or duplicate check ids (ids are history keys)."""
    products = load_json(path)["products"]
    seen = set()
    for p in products:
        for key in ("id", "name", "group", "link", "checks"):
            if not p.get(key):
                raise ValueError(f"services.json: product {p.get('id')!r} is missing {key!r}")
        for c in p["checks"]:
            if not (c.get("id") and c.get("label") and c.get("url")):
                raise ValueError(f"services.json: a check in {p['id']!r} needs id, label and url")
            if c["id"] in seen:
                raise ValueError(f"services.json: duplicate check id {c['id']!r}")
            seen.add(c["id"])
    return products


def migrate_record(r: dict) -> dict:
    """Upgrade a legacy record ("timestamp", display-name "service") to the current shape; others pass through."""
    if "check" in r or r.get("service") not in LEGACY_SERVICE_IDS:
        return r
    return {
        "ts": r.get("ts", r.get("timestamp")),
        "check": LEGACY_SERVICE_IDS[r["service"]],
        "status": r.get("status"),
        "http_status": r.get("http_status"),
        "response_time_ms": r.get("response_time_ms"),
    }


def load_history(path: str) -> list:
    """Load and migrate history. An unparseable file is copied to history.corrupt.json and history restarts empty."""
    if not os.path.isfile(path):
        return []
    try:
        data = load_json(path)
        if not isinstance(data, list):
            raise ValueError("history is not a list")
    except ValueError:  # JSONDecodeError and UnicodeDecodeError are ValueErrors
        corrupt = os.path.join(os.path.dirname(os.path.abspath(path)), "history.corrupt.json")
        shutil.copyfile(path, corrupt)
        print(f"::warning::{os.path.basename(path)} could not be parsed; copied it to {os.path.basename(corrupt)} and started a new history")
        return []
    return [migrate_record(r) for r in data if isinstance(r, dict)]


def trim_history_by_time(records: list, now_utc: datetime, retention_days: int) -> list:
    """Drop records older than retention_days. Records with unparseable timestamps are kept, with a warning, so data is never silently lost."""
    cutoff = (now_utc - timedelta(days=retention_days)).replace(microsecond=0)
    kept = []
    for r in records:
        ts = parse_ts(r.get("ts"))
        if ts is None:
            print(f"[check.py] warning: unparseable timestamp {r.get('ts')!r}, keeping record", file=sys.stderr)
            kept.append(r)
        elif ts >= cutoff:
            kept.append(r)
    return kept


def uptime_pct(statuses: list) -> float | None:
    """Share of runs not down, floored to 2 decimals so any downtime never displays as 100%."""
    if not statuses:
        return None
    up = sum(1 for s in statuses if s != "down")
    return up * 10000 // len(statuses) / 100


def check_result(rec: dict) -> dict:
    ms = rec.get("response_time_ms")
    return {
        "status": rec.get("status"),
        "http_status": rec.get("http_status"),
        "response_time_ms": round(ms) if isinstance(ms, (int, float)) else None,
    }


def build_product(product: dict, by_check: dict, current: dict, now: datetime) -> dict:
    """Summarise one product: current status, uptime windows, 90 daily bars, current checks and recent runs."""
    runs = {}  # ts string -> {check id: record}
    for c in product["checks"]:
        for ts, rec in by_check.get(c["id"], {}).items():
            runs.setdefault(ts, {})[c["id"]] = rec
    timeline = sorted(
        ((parse_ts(ts), ts, recs, worst(r.get("status") for r in recs.values())) for ts, recs in runs.items()),
        key=lambda run: run[0],
    )
    timeline = [run for run in timeline if run[3]]  # skip runs with no recognised status

    windows = {"24h": timedelta(hours=24), "7d": timedelta(days=7), "90d": timedelta(days=90)}
    uptime = {k: uptime_pct([run[3] for run in timeline if run[0] >= now - w]) for k, w in windows.items()}

    per_day = {}
    for dt, _, _, status in timeline:
        per_day.setdefault(dt.date().isoformat(), []).append(status)
    today = now.date()
    days = []
    for back in range(DAYS_SHOWN - 1, -1, -1):
        date = (today - timedelta(days=back)).isoformat()
        statuses = per_day.get(date, [])
        days.append({"date": date, "runs": len(statuses), "status": worst(statuses) or "none", "uptime_pct": uptime_pct(statuses)})

    checks = [{"id": c["id"], "label": c["label"], **current[c["id"]]} for c in product["checks"]]
    recent = [
        {"ts": ts, "status": status, "checks": {cid: check_result(rec) for cid, rec in recs.items()}}
        for _, ts, recs, status in reversed(timeline[-RECENT_RUNS:])
    ]
    return {
        "id": product["id"],
        "name": product["name"],
        "group": product["group"],
        "link": product["link"],
        "status": worst(c["status"] for c in checks),
        "uptime": uptime,
        "days": days,
        "checks": checks,
        "recent": recent,
    }


def overall_status(product_statuses: list) -> str:
    if "down" in product_statuses:
        return "partial_outage"
    return "degraded" if "degraded" in product_statuses else "operational"


def build_summary(products: list, history: list, current: dict, now: datetime, generated_at: str) -> dict:
    """Precompute everything the page renders, grouped (applications before websites)."""
    by_check = {}
    for r in history:
        if r.get("check") and parse_ts(r.get("ts")):
            by_check.setdefault(r["check"], {})[r["ts"]] = r
    built = [build_product(p, by_check, current, now) for p in products]
    group_ids = [g for g in GROUP_ORDER if any(p["group"] == g for p in built)]
    for p in built:  # unknown groups follow, in config order
        if p["group"] not in group_ids:
            group_ids.append(p["group"])
    return {
        "generated_at": generated_at,
        "overall": overall_status([p["status"] for p in built]),
        "groups": [
            {"id": g, "name": g.capitalize(), "products": [p for p in built if p["group"] == g]}
            for g in group_ids
        ],
    }


def write_overall_output(status_label: str) -> None:
    """Expose overall=<status> as a GitHub Actions step output, or print it for local runs."""
    line = f"overall={status_label}\n"
    gh_output = os.environ.get("GITHUB_OUTPUT")
    if gh_output:
        try:
            with open(gh_output, "a", encoding="utf-8") as f:
                f.write(line)
            return
        except OSError:
            pass
    sys.stdout.write(line)


def run() -> str:
    """Run one monitoring pass and write outputs. Returns the overall status, or "skipped" if the runner looks offline."""
    products = load_services(SERVICES_FILE)
    checks = [dict(c, product=p["id"]) for p in products for c in p["checks"]]
    now = datetime.now(timezone.utc).replace(microsecond=0)
    ts = iso_z(now)

    results = run_checks(checks)
    for c, (status, code, ms) in zip(checks, results):
        print(f"{c['id']}: {status} http={code} ms={ms}")

    if all(status == "down" and code is None for status, code, _ in results):
        print("::warning::Every check failed with no HTTP response; treating this as a runner network problem. "
              "History, status.json and summary.json were left unchanged.")
        return "skipped"

    current = {c["id"]: {"status": s, "http_status": code, "response_time_ms": ms} for c, (s, code, ms) in zip(checks, results)}
    history = load_history(HISTORY_FILE)
    history += [{"ts": ts, "check": cid, **res} for cid, res in current.items()]
    history = trim_history_by_time(history, now, HISTORY_RETENTION_DAYS)

    summary = build_summary(products, history, current, now, ts)
    status = {
        "generated_at": ts,
        "overall": summary["overall"],
        "checks": [{"id": c["id"], "product": c["product"], "label": c["label"], **current[c["id"]]} for c in checks],
    }
    save_json(HISTORY_FILE, history)
    save_json(SUMMARY_FILE, summary)
    save_json(STATUS_FILE, status, indent=2)
    return summary["overall"]


def main() -> int:
    """Exit 0 for every monitoring outcome; exit 1 only if the checker itself fails, leaving outputs untouched."""
    try:
        overall = run()
    except Exception:
        traceback.print_exc()
        print("::error::check.py failed before writing outputs; status data was not updated")
        return 1
    write_overall_output(overall)
    return 0


if __name__ == "__main__":
    sys.exit(main())
