# LAAI Status Page

Public status page for LAAI products and websites, served at [status.laai.ai](https://status.laai.ai) from GitHub Pages and updated by GitHub Actions every ~10 minutes.

Plain HTML/CSS/JS and a stdlib-only Python checker: no framework, no npm dependencies, no build step.

## How it works

```
services.json ──► scripts/check.py ──► data branch ──► deploy ──► status.laai.ai
                  (every ~10 min)      status.json      copies     index.html + app.js
                                       summary.json     status.json   render summary.json
                                       history.json     summary.json
```

`.github/workflows/monitor.yml` runs on a 10-minute cron (GitHub often skips or delays scheduled runs, so real gaps of up to ~2 hours happen). It has three jobs:

| Job | What it does |
|---|---|
| `monitor` | Checks out `main` and the `data` branch, runs `scripts/check.py`, and force-pushes the updated JSON to `data`. Runs one at a time (`status-monitor` concurrency group, never cancelled) so pushes never race. |
| `deploy` | Copies `status.json` and `summary.json` from `data` into `public/` and deploys `public/` to Pages. A newer run cancels a deploy still in progress (`status-deploy` group). |
| `verify-live` | Runs `scripts/verify_live.py`: fetches the live `status.json` and fails the run if it is more than 3 hours old. A failed scheduled run emails the repo's watchers, so a stuck or silently stale deploy gets noticed. Does not depend on `deploy`. |

Concurrency is set per job, not per workflow. In October 2026 a deploy waited 30 days on environment protection rules, and the workflow-level group cancelled every later run, so no checks ran and the page showed stale "operational" data. Now a stuck deploy cannot stop the `monitor` job, and the page itself refuses to show a status for data older than 3 hours.

### Files

| File | Where | Contents |
|---|---|---|
| `services.json` | `main` | What to monitor (see below). |
| `status.json` | `data` branch, deployed | `generated_at`, `overall`, and the latest result for each check. Small; used by `verify-live`. |
| `summary.json` | `data` branch, deployed | Everything the page renders, precomputed: per product current status, 24h/7d/90d uptime, 90 daily bars, check results, last 50 runs. |
| `history.json` | `data` branch only (not deployed) | Raw records `{ts, check, status, http_status, response_time_ms}`, one per line, kept for 90 days. |
| `history.corrupt.json` | `data` branch, only if needed | Copy of a `history.json` that could not be parsed (see Troubleshooting). |

The `data` branch is force-pushed on every run; its git history is disposable. Generated files never touch `main`.

## Status rules

- **Check result**: HTTP 2xx/3xx in under 5 s is `operational`; 2xx/3xx in 5 s or more is `degraded`; anything else (4xx/5xx, timeout after 15 s, DNS/TLS/connection error) is `down`. If the check has `expect_json`, a body that isn't JSON or doesn't match is also `down`.
- **Retry**: a `down` result is retried once after 3 s and the retry's result is recorded.
- **Runner network guard**: if every check fails with no HTTP response at all, the run is treated as a problem with the GitHub runner, not with our services. The checker prints a warning and writes nothing.
- **Product status** = worst of its checks. **Overall** = `partial_outage` if any product is down, else `degraded` if any is degraded, else `operational`.
- **Uptime** = runs where the product was not down ÷ runs with data in the window, rounded down to 2 decimals. Days without data show as grey bars and don't count.
- **Stale data**: if `summary.json` is more than 3 hours old, the page shows "Status data delayed" and neutral pills instead of any status.

The page and output files only ever show status, HTTP code and response time. Response bodies and error messages are never stored or displayed.

## Adding or changing a service

Edit `services.json` on `main`:

```json
{"id": "esteno", "name": "Esteno", "group": "applications", "link": "https://esteno.io",
 "checks": [
   {"id": "esteno-web", "label": "Web app", "url": "https://esteno.io/"},
   {"id": "esteno-api", "label": "API", "url": "https://api.esteno.io/health", "expect_json": {"status": "ok"}}
 ]}
```

- `group`: `applications` or `websites` (applications render first; any other group renders after them).
- `link`: the product homepage shown on the page. Check URLs are never shown publicly.
- `checks[].id`: **permanent**. History is keyed by check id, so renaming an id starts that check's history from scratch. `name` and `label` can change freely.
- `expect_json` (optional): the response must be a JSON object whose listed top-level keys equal these values (type-strict: `1` does not match `true`). **Use it for every API or health check.** Our web apps are SPAs that answer any unknown path with `200` + `index.html`, so a wrong health URL would otherwise show as operational.

The new check appears after the next run. Removed checks disappear from the page; their history ages out after 90 days.

## Run locally

Requires Python 3.10+ (CI uses 3.12) and Node only for the static file server.

```bash
# Run the checker; by default it writes public/status.json, public/summary.json, public/history.json (all gitignored)
python3 scripts/check.py

# Or write somewhere else
STATUS_JSON_PATH=/tmp/s/status.json SUMMARY_JSON_PATH=/tmp/s/summary.json HISTORY_JSON_PATH=/tmp/s/history.json \
  python3 scripts/check.py

# Serve the page at http://localhost:3000 (needs public/summary.json)
npm run dev

# Check the live page's freshness (exit 1 if older than MAX_AGE_MINUTES, default 180)
python3 scripts/verify_live.py
LIVE_STATUS_URL=http://localhost:3000/status.json python3 scripts/verify_live.py
```

To preview with real history, download it from the `data` branch first:

```bash
curl -sL https://raw.githubusercontent.com/LAAI-Inc/laai-status/data/history.json -o public/history.json
python3 scripts/check.py && npm run dev
```

`check.py` exits 0 for every monitoring outcome (including everything down). It exits 1 only if the checker itself fails, for example on an invalid `services.json`; in that case it writes nothing and the run fails visibly.

## Setup

1. **Settings → Pages**: set "Build and deployment" to **GitHub Actions**; custom domain `status.laai.ai`.
2. **Settings → Environments → github-pages**: keep protection rules minimal (no required reviewers or wait timer). Deploys run unattended every 10 minutes; a pending approval blocks deploys until it is approved, rejected, or expires.
3. The `data` branch must exist. The workflow needs `contents: write` (push to `data`) and `pages: write` / `id-token: write` (deploy); no secrets are needed.
4. Trigger **Actions → Monitor and Deploy → Run workflow**, or wait for the cron.

## Troubleshooting

- **`verify-live` failed ("Live status page is stale")**: the checks are still running, but the public page is old. Look at the `deploy` job: is it waiting on environment approval, failing, or succeeding while Pages keeps serving an old artifact? The page shows "Status data delayed" until this is fixed.
- **Warning "Every check failed with no HTTP response"**: the runner probably had no network. That run was skipped on purpose. If it keeps happening, check whether the runner can reach the internet at all.
- **Warning "history.json could not be parsed"**: the bad file was saved as `history.corrupt.json` on the `data` branch and history restarted empty. Fix the JSON (or recover what you can) and push it back as `history.json` on `data`.
- **A health check shows `down` with HTTP 200**: the body did not match `expect_json`. Check the URL and the endpoint's response, for example with `curl -s <url>`.
