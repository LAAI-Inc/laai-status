#!/usr/bin/env python3
"""Fail (exit 1) when the live status page serves data older than MAX_AGE_MINUTES, so a stale page triggers GitHub's failure email. Stdlib only."""

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

LIVE_STATUS_URL = os.environ.get("LIVE_STATUS_URL", "https://status.laai.ai/status.json")
MAX_AGE_MINUTES = float(os.environ.get("MAX_AGE_MINUTES", "180"))
TIMEOUT_SEC = 20


def fail(message: str) -> int:
    print(f"::error::{message}")
    return 1


def main() -> int:
    try:
        with urllib.request.urlopen(LIVE_STATUS_URL, timeout=TIMEOUT_SEC) as resp:
            data = json.load(resp)
    except urllib.error.HTTPError as e:
        return fail(f"Could not fetch {LIVE_STATUS_URL}: HTTP {e.code}")
    except (OSError, ValueError) as e:  # network/TLS/timeout, or a body that is not JSON
        return fail(f"Could not fetch or parse {LIVE_STATUS_URL} ({type(e).__name__})")

    # "updated" is the field name used by status.json before the services.json rewrite.
    served = (data.get("generated_at") or data.get("updated")) if isinstance(data, dict) else None
    try:
        generated = datetime.fromisoformat(str(served).replace("Z", "+00:00"))
    except ValueError:
        return fail(f"Live status.json has no valid generated_at/updated timestamp (served: {served!r})")
    if generated.tzinfo is None:
        generated = generated.replace(tzinfo=timezone.utc)

    age_min = (datetime.now(timezone.utc) - generated).total_seconds() / 60
    if age_min > MAX_AGE_MINUTES:
        return fail(f"Live status page is stale: served timestamp {served} is {age_min:.0f} min old "
                    f"(limit {MAX_AGE_MINUTES:.0f} min). Check the deploy job and GitHub Pages.")
    print(f"Live status.json is fresh: {served} ({age_min:.0f} min old, limit {MAX_AGE_MINUTES:.0f} min)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
