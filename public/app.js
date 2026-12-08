/* LAAI status page: renders summary.json. Plain JS, no framework or build step. */
(function () {
  'use strict';

  // Read the data branch directly (GitHub Pages can serve deploys hours late); fall back to the deployed copy.
  var DATA_URL = 'https://raw.githubusercontent.com/LAAI-Inc/laai-status/data/summary.json';
  var FALLBACK_URL = 'summary.json';
  var FETCH_TIMEOUT_MS = 8000;  // a hung request falls through to the fallback instead of blocking the page
  // ?local skips the data branch so a local preview renders public/summary.json (e.g. fixture data).
  var LOCAL_ONLY = new URLSearchParams(location.search).has('local');

  var STALE_MS = 3 * 60 * 60 * 1000;  // runs can gap ~2 h when GitHub drops schedules; older data is shown as delayed
  var REFRESH_MS = 5 * 60 * 1000;
  var TICK_MS = 60 * 1000;
  var RECENT_VISIBLE = 5;
  var NARROW_DAYS = 30;  // bars shown at ≤640px; styles.css hides the rest

  var STATUS_TEXT = {
    operational: 'Operational', degraded: 'Degraded', down: 'Down',
    none: 'No data', unknown: 'No recent data'
  };
  var OVERALL_TEXT = {
    operational: 'All systems operational', degraded: 'Degraded performance', partial_outage: 'Partial outage'
  };
  var OVERALL_DOT = { operational: 'operational', degraded: 'degraded', partial_outage: 'down' };
  var UPTIME_WINDOWS = [['24h', '24 hours'], ['7d', '7 days'], ['90d', '90 days']];
  var ARROW_SVG = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3.5 8.5l5-5M4.5 3.5h4v4"/></svg>';

  var state = { summary: null, stale: false, products: {}, rendered: false };
  var lastPointer = 'mouse';

  // ── Helpers ───────────────────────────────────────────────────
  function el(id) { return document.getElementById(id); }

  /** Escape text for HTML content and quoted attribute values. */
  function escapeHtml(s) {
    if (s == null) return '';
    var d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** Map any status to a known key, so unexpected data never reaches a class attribute. */
  function statusKey(s) { return Object.prototype.hasOwnProperty.call(STATUS_TEXT, s) ? s : 'unknown'; }

  function pill(status) {
    var s = statusKey(status);
    return '<span class="pill ' + s + '">' + STATUS_TEXT[s] + '</span>';
  }

  function dot(status) { return '<span class="dot ' + statusKey(status) + '" aria-hidden="true"></span>'; }

  function fmtPct(p) {
    if (typeof p !== 'number') return '—';
    return (p === 100 ? '100' : p.toFixed(2)) + '%';
  }

  function fmtMs(ms) { return typeof ms === 'number' ? ms.toLocaleString('en-US') + ' ms' : null; }

  function fmtDay(key) {
    var d = new Date(key + 'T12:00:00Z');
    return isNaN(d) ? key : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }

  function fmtUtc(ts, withYear) {
    var d = new Date(ts);
    if (isNaN(d)) return '—';
    var opts = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' };
    if (withYear) opts.year = 'numeric';
    return d.toLocaleString('en-US', opts);
  }

  function fmtAgo(ms) {
    var min = Math.floor(ms / 60000);
    if (!(min >= 1)) return 'just now';
    if (min < 60) return min + ' min ago';
    var h = Math.floor(min / 60);
    if (h < 48) return h + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '') + ' ago';
    return Math.floor(h / 24) + ' days ago';
  }

  function hostOf(url) {
    try { return new URL(url).host.replace(/^www\./, ''); } catch (_) { return url; }
  }

  /** Product links come from data: only allow http(s). */
  function safeUrl(url) { return /^https?:\/\//i.test(url || '') ? url : '#'; }

  function ageMs(summary) { return Date.now() - Date.parse(summary.generated_at); }

  /** Stale (or unparseable) data must never render a status colour. */
  function isStale(summary) {
    var age = ageMs(summary);
    return isNaN(age) || age > STALE_MS;
  }

  // ── Tooltip ───────────────────────────────────────────────────
  var tooltip = el('bar-tooltip');

  function showTooltip(day, evt) {
    if (!tooltip || !day) return;
    var detail;
    if (!day.runs) {
      detail = 'No data';
    } else {
      detail = STATUS_TEXT[statusKey(day.status)] + ' &middot; ' + fmtPct(day.uptime_pct) + ' uptime' +
        '<span class="muted">Checked ' + escapeHtml(day.runs) + (day.runs === 1 ? ' time' : ' times') + '</span>';
    }
    tooltip.innerHTML = '<strong>' + escapeHtml(fmtDay(day.date)) + '</strong><br>' + detail;
    positionTooltip(evt);
    tooltip.setAttribute('aria-hidden', 'false');
    tooltip.classList.add('visible');
  }

  function hideTooltip() {
    if (!tooltip) return;
    tooltip.classList.remove('visible');
    tooltip.setAttribute('aria-hidden', 'true');
  }

  function positionTooltip(evt) {
    if (!tooltip) return;
    var x = evt.clientX + 12;
    var y = evt.clientY - 44;
    var tw = tooltip.offsetWidth || 160;
    if (x + tw > window.innerWidth - 8) x = evt.clientX - tw - 12;
    if (x < 8) x = 8;
    if (y < 4) y = evt.clientY + 16;
    tooltip.style.left = x + 'px';
    tooltip.style.top = y + 'px';
  }

  /** Tooltip anchored above a bar, for keyboard focus and taps. */
  function showTooltipForBar(bar) {
    var rect = bar.getBoundingClientRect();
    showTooltip(dayForBar(bar), { clientX: rect.left + rect.width / 2, clientY: rect.top });
  }

  function dayForBar(bar) {
    var p = state.products[bar.parentNode.getAttribute('data-product')];
    return p && p.days[+bar.getAttribute('data-idx')];
  }

  // ── Renderers ─────────────────────────────────────────────────
  function renderHero() {
    var s = state.summary;
    var title = el('hero-title');
    var meta = el('hero-meta');
    var dotEl = el('hero-dot');
    var abs = fmtUtc(s.generated_at, true) + ' UTC';
    var age = ageMs(s);

    if (state.stale) {
      dotEl.className = 'dot hero-dot unknown';
      title.textContent = 'Status data delayed';
      meta.textContent = 'Last updated ' + abs + (isNaN(age) ? '' : ' (' + fmtAgo(age) + ')');
      meta.removeAttribute('title');
    } else {
      dotEl.className = 'dot hero-dot ' + (OVERALL_DOT[s.overall] || 'unknown');
      title.textContent = OVERALL_TEXT[s.overall] || 'Status unknown';
      meta.textContent = 'Updated ' + fmtAgo(age);
      meta.title = abs;
    }
  }

  function barsHtml(p) {
    var last = p.days.length - 1;
    var bars = p.days.map(function (d, i) {
      var label = fmtDay(d.date) + ': ' + (d.runs
        ? STATUS_TEXT[statusKey(d.status)].toLowerCase() + ', ' + fmtPct(d.uptime_pct) + ' uptime'
        : 'no data');
      // Roving tabindex: one tab stop per strip (today); arrow keys move between days.
      return '<span class="bar ' + statusKey(d.status) + '" role="img" tabindex="' + (i === last ? '0' : '-1') +
        '" data-idx="' + i + '" aria-label="' + escapeHtml(label) + '"></span>';
    }).join('');
    // Captions name the first visible bar's date: all days, or the last NARROW_DAYS on narrow screens.
    var first = p.days[0];
    var firstNarrow = p.days[Math.max(0, p.days.length - NARROW_DAYS)];
    return '<span class="bars" data-product="' + escapeHtml(p.id) + '">' + bars + '</span>' +
      '<span class="bars-legend" aria-hidden="true">' +
        '<span class="span-90">' + escapeHtml(first ? fmtDay(first.date) : '') + '</span>' +
        '<span class="span-30">' + escapeHtml(firstNarrow ? fmtDay(firstNarrow.date) : '') + '</span>' +
        '<span>Today</span>' +
      '</span>';
  }

  function checksHtml(p) {
    return '<ul class="check-list">' + p.checks.map(function (c) {
      var meta = [c.http_status != null ? 'HTTP ' + c.http_status : 'No response', fmtMs(c.response_time_ms)]
        .filter(Boolean).join(' · ');
      return '<li class="check-row">' +
        '<span>' + escapeHtml(c.label) + '</span>' +
        '<span>' + pill(state.stale ? 'unknown' : c.status) + '</span>' +
        '<span class="check-meta">' + escapeHtml(meta) + '</span>' +
      '</li>';
    }).join('') + '</ul>';
  }

  function recentHtml(p, showAll) {
    if (!p.recent || !p.recent.length) return '<p class="muted">No checks recorded yet.</p>';
    var head = '<th scope="col">Time (UTC)</th><th scope="col">Status</th>' + p.checks.map(function (c) {
      return '<th scope="col">' + escapeHtml(c.label) + '</th>';
    }).join('');
    var rows = p.recent.map(function (r, i) {
      var cells = p.checks.map(function (c) {
        var x = r.checks && r.checks[c.id];
        if (!x) return '<td class="muted">—</td>';
        var s = statusKey(x.status);
        var parts = [x.http_status != null ? x.http_status : 'No response', fmtMs(x.response_time_ms)];
        if (s !== 'operational') parts.unshift(STATUS_TEXT[s]);
        return '<td>' + dot(s) + escapeHtml(parts.filter(Boolean).join(' · ')) + '</td>';
      }).join('');
      var hidden = i >= RECENT_VISIBLE && !showAll ? ' hidden' : '';
      return '<tr' + (i >= RECENT_VISIBLE ? ' class="extra"' : '') + hidden + '>' +
        '<td class="time">' + escapeHtml(fmtUtc(r.ts)) + '</td>' +
        '<td>' + dot(r.status) + '<span class="status-text">' + STATUS_TEXT[statusKey(r.status)] + '</span></td>' + cells +
      '</tr>';
    }).join('');
    var more = p.recent.length > RECENT_VISIBLE
      ? '<button type="button" class="show-more" aria-expanded="' + !!showAll + '">' + (showAll ? 'Show less' : 'Show more') + '</button>'
      : '';
    return '<div class="table-wrap"><table class="recent-table"><thead><tr>' + head + '</tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' + more;
  }

  function productHtml(p, open, showAll) {
    var status = state.stale ? 'unknown' : p.status;
    var uptime90 = p.uptime ? p.uptime['90d'] : null;
    // Explicit name, so screen readers don't read all 90 bar labels as the summary's name.
    var label = p.name + ', ' + STATUS_TEXT[statusKey(status)] + ', ' + fmtPct(uptime90) + ' uptime over 90 days';
    var stats = UPTIME_WINDOWS.map(function (w) {
      return '<div><span class="stat-value">' + fmtPct(p.uptime && p.uptime[w[0]]) + '</span>' +
        '<span class="stat-label">' + w[1] + '</span></div>';
    }).join('');

    return '<details class="product card" data-product="' + escapeHtml(p.id) + '"' + (open ? ' open' : '') + '>' +
      '<summary aria-label="' + escapeHtml(label) + '">' +
        '<span class="summary-head">' +
          '<span class="chevron" aria-hidden="true"></span>' +
          '<span class="product-name">' + escapeHtml(p.name) + '</span>' +
          pill(status) +
          '<span class="product-uptime">' + fmtPct(uptime90) + '<span class="muted"> uptime</span></span>' +
        '</span>' +
        barsHtml(p) +
      '</summary>' +
      '<div class="product-body"><div class="product-body-inner">' +
        '<div class="detail-grid">' +
          '<div><h3 class="sub-title">Checks</h3>' + checksHtml(p) + '</div>' +
          '<div><h3 class="sub-title">Uptime</h3><div class="stats">' + stats + '</div>' +
            '<a class="product-link" href="' + escapeHtml(safeUrl(p.link)) + '" target="_blank" rel="noopener noreferrer">' +
              escapeHtml(hostOf(p.link)) + ARROW_SVG + '</a>' +
          '</div>' +
        '</div>' +
        '<div><h3 class="sub-title">Recent checks</h3>' + recentHtml(p, showAll) + '</div>' +
      '</div></div>' +
    '</details>';
  }

  /** Remember which rows are open / expanded so a background refresh doesn't reset them. */
  function captureUi(container) {
    if (!state.rendered) return null;
    var ui = { open: {}, more: {} };
    Array.prototype.forEach.call(container.querySelectorAll('details.product'), function (d) {
      var id = d.getAttribute('data-product');
      var btn = d.querySelector('.show-more');
      ui.open[id] = d.open;
      ui.more[id] = !!btn && btn.getAttribute('aria-expanded') === 'true';
    });
    return ui;
  }

  function render() {
    var s = state.summary;
    var container = el('groups');
    var ui = captureUi(container);
    state.stale = isStale(s);
    state.products = {};
    renderHero();
    hideTooltip();

    container.innerHTML = (s.groups || []).map(function (g) {
      var headingId = 'group-' + escapeHtml(g.id);
      var rows = (g.products || []).map(function (p) {
        state.products[p.id] = p;
        // First render: problems start expanded. Later renders keep what the visitor chose.
        var open = ui && Object.prototype.hasOwnProperty.call(ui.open, p.id)
          ? ui.open[p.id]
          : !state.stale && p.status !== 'operational';
        return productHtml(p, open, ui && ui.more[p.id]);
      }).join('');
      return '<section class="group" aria-labelledby="' + headingId + '">' +
        '<h2 class="group-title" id="' + headingId + '">' + escapeHtml(g.name) + '</h2>' +
        '<div class="product-list">' + rows + '</div>' +
      '</section>';
    }).join('');
    state.rendered = true;
  }

  function renderError() {
    el('hero-dot').className = 'dot hero-dot unknown';
    el('hero-title').textContent = 'Unable to load status';
    el('hero-meta').textContent = '';
    el('groups').innerHTML = '';
  }

  // ── Interaction (delegated, so it survives re-renders) ───────
  function toggleMore(btn) {
    var expand = btn.getAttribute('aria-expanded') !== 'true';
    var rows = btn.parentNode.querySelectorAll('tr.extra');
    Array.prototype.forEach.call(rows, function (r) { r.hidden = !expand; });
    btn.setAttribute('aria-expanded', String(expand));
    btn.textContent = expand ? 'Show less' : 'Show more';
  }

  /** Arrow/Home/End move focus between the strip's visible bars (30 on narrow screens). */
  function moveBarFocus(bar, key) {
    var bars = Array.prototype.filter.call(bar.parentNode.children, function (b) { return b.getClientRects().length > 0; });
    var i = bars.indexOf(bar);
    var next = { ArrowLeft: bars[i - 1], ArrowRight: bars[i + 1], Home: bars[0], End: bars[bars.length - 1] }[key];
    if (!next) return;
    bar.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  }

  function wireEvents() {
    var groups = el('groups');

    groups.addEventListener('mousemove', function (evt) {
      var bar = evt.target.closest('.bar');
      if (bar) showTooltip(dayForBar(bar), evt);
    });
    groups.addEventListener('mouseout', function (evt) {
      if (evt.target.closest('.bar') && !(evt.relatedTarget && evt.relatedTarget.closest && evt.relatedTarget.closest('.bar'))) hideTooltip();
    });

    groups.addEventListener('focusin', function (evt) {
      if (evt.target.classList.contains('bar')) showTooltipForBar(evt.target);
    });
    groups.addEventListener('focusout', function (evt) {
      var bar = evt.target;
      if (!bar.classList.contains('bar')) return;
      hideTooltip();
      // Leaving the strip: reset its single tab stop to today.
      if (!evt.relatedTarget || evt.relatedTarget.parentNode !== bar.parentNode) {
        bar.tabIndex = -1;
        bar.parentNode.lastElementChild.tabIndex = 0;
      }
    });

    groups.addEventListener('keydown', function (evt) {
      var bar = evt.target;
      if (!bar.classList.contains('bar')) return;
      if (evt.key === 'ArrowLeft' || evt.key === 'ArrowRight' || evt.key === 'Home' || evt.key === 'End') {
        evt.preventDefault();
        moveBarFocus(bar, evt.key);
      } else if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();  // a focused bar sits inside <summary>; don't toggle the row
      } else if (evt.key === 'Escape') {
        hideTooltip();
      }
    });
    groups.addEventListener('keyup', function (evt) {
      if (evt.target.classList.contains('bar') && evt.key === ' ') evt.preventDefault();
    });

    groups.addEventListener('pointerdown', function (evt) { lastPointer = evt.pointerType || 'mouse'; });
    groups.addEventListener('click', function (evt) {
      var more = evt.target.closest('.show-more');
      if (more) { toggleMore(more); return; }
      var bar = evt.target.closest('.bar');
      // On touch, tapping a bar shows its tooltip instead of toggling the row.
      if (bar && lastPointer !== 'mouse') {
        evt.preventDefault();
        showTooltipForBar(bar);
      }
    });

    document.addEventListener('pointerdown', function (evt) {
      if (!evt.target.closest || !evt.target.closest('.bar')) hideTooltip();
    });
    window.addEventListener('scroll', hideTooltip, { passive: true });
  }

  // ── Fetch & refresh ───────────────────────────────────────────
  /** Fetch and validate one summary.json; rejects on network error, timeout, non-2xx or malformed data. */
  function fetchSummary(url) {
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl && setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS);
    return fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (summary) {
        if (!summary || !Array.isArray(summary.groups) || isNaN(Date.parse(summary.generated_at))) {
          throw new Error('malformed summary.json');
        }
        return summary;
      })
      .then(function (summary) {
        clearTimeout(timer);
        return summary;
      }, function (err) {
        clearTimeout(timer);
        throw new Error(url + ': ' + (err && err.message || err));
      });
  }

  /** The data branch first, then the deployed copy; with ?local, only the same-origin file. */
  function fetchLatest() {
    if (LOCAL_ONLY) return fetchSummary(FALLBACK_URL);
    return fetchSummary(DATA_URL).catch(function (err) {
      console.warn('[status page] data branch unavailable, using deployed copy.', err);
      return fetchSummary(FALLBACK_URL);
    });
  }

  function load() {
    return fetchLatest()
      .then(function (summary) {
        // Never swap in older data, e.g. a fallback copy after the data branch already answered.
        if (state.summary && Date.parse(summary.generated_at) <= Date.parse(state.summary.generated_at)) return;
        state.summary = summary;
        render();
      })
      .catch(function (err) {
        console.error('[status page]', err);
        // Keep the last good data on a failed refresh; the staleness check still guards it.
        if (!state.summary) renderError();
      });
  }

  wireEvents();
  load();
  setInterval(load, REFRESH_MS);
  setInterval(function () {
    if (!state.summary) return;
    if (isStale(state.summary) !== state.stale) render();
    else renderHero();
  }, TICK_MS);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) load();
  });
})();
