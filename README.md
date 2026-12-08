# LAAI Status Page

Public status page for LAAI products and websites, served at [status.laai.ai](https://status.laai.ai) from GitHub Pages and updated by GitHub Actions every ~10 minutes.

Plain HTML/CSS/JS and a stdlib-only Python checker: no framework, no npm dependencies, no build step.

## How it works

```
services.json ──► scripts/check.py ──► data branch ──┬──► raw.githubusercontent.com ──┐
                  (every ~10 min)      status.json   │                                ├──► page (app.js) renders summary.json:
                                       summary.json  │                                │    raw first, deployed copy if that fails
                                       history.json  └──► deploy ──► status.laai.ai ──┘
                                                                     (page code + copies of
                                                                      status.json, summary.json)
```

The page loads `summary.json` straight from the `data` branch via `raw.githubusercontent.com` (cached for at most 5 minutes), because GitHub Pages can serve a successful deploy hours late: on 2026-12-08 status.laai.ai served data 108 minutes old while the `data` branch was current. If that request fails (network error, 8 s timeout, non-2xx or malformed data), the page uses the `summary.json` deployed alongside it. The 3-hour staleness rule applies to whichever copy loaded.

`.github/workflows/monitor.yml` runs on a 10-minute cron (GitHub often skips or delays scheduled runs, so real gaps of up to ~2 hours happen). It has three jobs:

| Job | What it does |
|---|---|
| `monitor` | Checks out `main` and the `data` branch, runs `scripts/check.py`, and force-pushes the updated JSON to `data`. Runs one at a time (`status-monitor` concurrency group, never cancelled) so pushes never race. |
| `deploy` | Deploys `public/` (the page code) to Pages, with copies of `status.json` and `summary.json` from `data` as the page's fallback data. A newer run cancels a deploy still in progress (`status-deploy` group). |
| `verify-live` | Runs `scripts/verify_live.py`: fetches the `data` branch's `status.json` from `raw.githubusercontent.com`, the same path the page uses, and fails the run if it is more than 3 hours old. Does not depend on `deploy`. |

Concurrency is set per job, not per workflow. In October 2026 a deploy waited 30 days on environment protection rules, and the workflow-level group cancelled every later run, so no checks ran and the page showed stale "operational" data. Now a stuck deploy cannot stop the `monitor` job, and the page itself refuses to show a status for data older than 3 hours.

**Who gets alerted**: GitHub notifies a failed scheduled run only to the user who last modified the `cron` line in `monitor.yml` (currently narrnar), or to whoever re-enabled the workflow if it was disabled. Repo watchers are not notified. To move alerts to someone else, that person makes the next edit to the `cron` line. `verify-live` runs inside this workflow, so if the schedule stops altogether nothing fails; the page still shows "Status data delayed" after 3 hours.

### Files

| File | Where | Contents |
|---|---|---|
| `services.json` | `main` | What to monitor (see below). |
| `status.json` | `data` branch; deployed copy | `generated_at`, `overall`, and the latest result for each check. Small; checked by `verify-live`. |
| `summary.json` | `data` branch (read by the page); deployed copy as fallback | Everything the page renders, precomputed: per product current status, 24h/7d/90d uptime, 90 daily bars, check results, last 50 runs. |
| `history.json` | `data` branch only (not deployed) | Raw records `{ts, check, status, http_status, response_time_ms}`, one per line, kept for 90 days. |
| `history.corrupt.json` | `data` branch, only if needed | Copy of a `history.json` that could not be parsed (see Troubleshooting). |

The `data` branch is force-pushed on every run; its git history is disposable. Generated files never touch `main`.

## Status rules

- **Check result**: HTTP 2xx/3xx in under 5 s is `operational`; 2xx/3xx in 5 s or more is `degraded`; anything else (4xx/5xx, timeout after 15 s, DNS/TLS/connection error) is `down`. If the check has `expect_json`, a body that isn't JSON or doesn't match is also `down`.
- **Retry**: a `down` result is retried once after 3 s and the retry's result is recorded, unless the first attempt got an HTTP response and the retry got none; then the first is kept.
- **Runner network guard**: if every check fails with no HTTP response at all, the run is treated as a problem with the GitHub runner, not with our services. The checker prints a warning and writes nothing.
- **Product status** = worst of its checks. **Overall** = `partial_outage` if any product is down, else `degraded` if any is degraded, else `operational`.
- **Uptime** = runs where the product was not down ÷ runs with data in the window, rounded down to 2 decimals. Days without data show as grey bars and don't count.
- **Stale data**: if the `summary.json` the page loaded (from either source) is more than 3 hours old, the page shows "Status data delayed" and neutral pills instead of any status.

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

# Serve the page at http://localhost:3000 (live data), or http://localhost:3000/?local (your public/summary.json)
npm run dev

# Check the freshness of the data visitors load (exit 1 if older than MAX_AGE_MINUTES, default 180)
python3 scripts/verify_live.py
LIVE_STATUS_URL=https://status.laai.ai/status.json python3 scripts/verify_live.py   # the deployed fallback copy
```

`npm run dev` shows live production data: like the deployed page, it loads `summary.json` from the `data` branch first, and your local `public/summary.json` only if that request fails. To preview your own `public/summary.json` (from a local `check.py` run, or fixture data), open the page with `?local`, which skips the `data` branch.

To run the checker against real history, download it from the `data` branch first:

```bash
curl -sL https://raw.githubusercontent.com/LAAI-Inc/laai-status/data/history.json -o public/history.json
python3 scripts/check.py && npm run dev
```

`check.py` exits 0 for every monitoring outcome (including everything down). It exits 1 only if the checker itself fails, for example on an invalid `services.json`; in that case it writes nothing and the run fails visibly.

## Setup

1. **Settings → Pages**: set "Build and deployment" to **GitHub Actions**; custom domain `status.laai.ai`.
2. **Settings → Environments → github-pages**: keep protection rules minimal (no required reviewers or wait timer). Deploys run unattended every 10 minutes; a pending approval blocks deploys until it is approved, rejected, or expires.
3. The `data` branch must exist, and the repository must stay public: the page reads `raw.githubusercontent.com` without credentials (if it can't, it falls back to the Pages copy). Permissions are set per job in `monitor.yml`: `contents: read` by default, `contents: write` for `monitor` (push to `data`), `pages: write` / `id-token: write` for `deploy`. No secrets are needed.
4. Trigger **Actions → Monitor and Deploy → Run workflow**, or wait for the cron.

## Troubleshooting

- **`verify-live` failed ("Live status data is stale")**: the `data` branch has not been updated for over 3 hours, so visitors see "Status data delayed". Look at the `monitor` job: is it failing, or skipped by the runner network guard on every run? A slow or stuck Pages deploy does not cause this, since the page reads the `data` branch directly.
- **The page shows older data than the `data` branch**: the request to `raw.githubusercontent.com` failed and the page fell back to the deployed copy, which can lag. The browser console shows "data branch unavailable" with the reason.
- **Warning "Every check failed with no HTTP response"**: the runner probably had no network. That run was skipped on purpose. If it keeps happening, check whether the runner can reach the internet at all.
- **Warning "history.json could not be parsed"**: the bad file was saved as `history.corrupt.json` on the `data` branch and history restarted empty. Fix the JSON (or recover what you can) and push it back as `history.json` on `data`.
- **A health check shows `down` with HTTP 200**: the body did not match `expect_json`. Check the URL and the endpoint's response, for example with `curl -s <url>`.
