// Launch Radar page: renders window.RADAR (written beside dashboard/ by main.ts).
// Board table with search, category/chain filters and sortable columns, plus a
// per-protocol detail view with the model's explanation and the farm plan.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var rows = D.rows;
  var state = { q: '', cat: '', chain: '', wl: false, key: 'rank', dir: 1, sel: null };
  var $ = function (id) { return document.getElementById(id); };

  function money(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function pct(n, digits) {
    if (n == null || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(digits == null ? 1 : digits) + '%';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // --- filters ------------------------------------------------------------
  var cats = [], chains = [], seenC = {}, seenH = {};
  rows.forEach(function (r) {
    if (r.category && !seenC[r.category]) { seenC[r.category] = 1; cats.push(r.category); }
    (r.chains || []).forEach(function (c) { if (!seenH[c]) { seenH[c] = 1; chains.push(c); } });
  });
  cats.sort(); chains.sort();
  cats.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; $('f-cat').appendChild(o); });
  chains.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; $('f-chain').appendChild(o); });

  function visible() {
    var q = state.q.toLowerCase();
    return rows.filter(function (r) {
      if (state.wl && !r.watchlist) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      return true;
    });
  }
  function sorted(list) {
    var k = state.key, d = state.dir;
    return list.slice().sort(function (a, b) {
      var x = a[k], y = b[k];
      if (x == null) return 1; if (y == null) return -1;
      if (typeof x === 'string') return d * x.localeCompare(y);
      return d * (x - y);
    });
  }

  // --- board --------------------------------------------------------------
  function render() {
    var list = sorted(visible());
    $('count').textContent = list.length + ' of ' + rows.length + ' protocols';
    var ths = document.querySelectorAll('#board th');
    ths.forEach(function (th) {
      var on = th.getAttribute('data-k') === state.key;
      th.className = (th.className.replace(/ ?sorted| ?asc/g, '')) + (on ? ' sorted' + (state.dir > 0 ? ' asc' : '') : '');
    });
    var html = '';
    list.forEach(function (r) {
      var chg = r.change_7d == null ? '<td class="num">n/a</td>'
        : '<td class="num ' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">' + pct(r.change_7d) + '</td>';
      html += '<tr data-slug="' + esc(r.slug) + '"' + (state.sel === r.slug ? ' class="sel"' : '') + '>'
        + '<td class="num">' + r.rank + '</td>'
        + '<td><span class="name">' + esc(r.name) + '</span>' + (r.watchlist ? '<span class="wl">watchlist</span>' : '')
        + '<br><span class="slug">' + esc(r.slug) + '</span></td>'
        + '<td>' + esc(r.category || '—') + '</td>'
        + '<td class="num">' + money(r.tvl_usd) + '</td>'
        + '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>'
        + chg
        + '<td class="num">' + Math.round(r.launch_odds * 100) + '%</td></tr>';
    });
    $('rows').innerHTML = html || '<tr><td colspan="7">No protocol matches these filters.</td></tr>';
  }

  // --- detail -------------------------------------------------------------
  function stat(label, value) { return '<div><span>' + label + '</span><b>' + value + '</b></div>'; }
  function showDetail(r) {
    state.sel = r.slug;
    var steps = (r.farm_steps || []).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    $('detail').innerHTML = '<div class="card">'
      + '<button class="back" id="back">← Back to the board</button>'
      + '<h2>#' + r.rank + ' · ' + esc(r.name) + (r.watchlist ? '<span class="wl">watchlist</span>' : '') + '</h2>'
      + '<p class="cat">' + esc(r.category || 'Uncategorised') + ' · ' + esc((r.chains || []).join(', ') || 'chain unlisted')
      + ' · tracked since ' + esc(r.listed_at || 'unknown') + '</p>'
      + '<div class="stats">'
      + stat('Implied value', money(r.implied_value_usd))
      + stat('TVL', money(r.tvl_usd))
      + stat('7d TVL change', r.change_7d == null ? 'n/a' : pct(r.change_7d, 2))
      + stat('Launch odds', Math.round(r.launch_odds * 100) + '%')
      + stat('Odds-weighted value', money(r.expected_value_usd))
      + stat('Age with no token', r.age_years == null ? 'unknown' : r.age_years.toFixed(1) + ' years')
      + '</div>'
      + '<p class="why">' + esc(r.model_explanation) + '</p>'
      + '<h3>Farm plan — what to do before a token exists</h3><ol>' + steps + '</ol>'
      + '</div>';
    $('detail').hidden = false;
    $('back').addEventListener('click', function () {
      state.sel = null; $('detail').hidden = true; $('detail').innerHTML = ''; render();
    });
    $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    render();
  }

  // --- wiring ---------------------------------------------------------------
  $('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
  $('f-cat').addEventListener('change', function (e) { state.cat = e.target.value; render(); });
  $('f-chain').addEventListener('change', function (e) { state.chain = e.target.value; render(); });
  $('f-wl').addEventListener('change', function (e) { state.wl = e.target.checked; render(); });
  document.querySelectorAll('#board th').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      if (state.key === k) state.dir = -state.dir;
      else { state.key = k; state.dir = (k === 'name' || k === 'category') ? 1 : -1; if (k === 'rank') state.dir = 1; }
      render();
    });
  });
  $('rows').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (!tr) return;
    var slug = tr.getAttribute('data-slug');
    for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) { showDetail(rows[i]); return; }
  });

  var m = D.model;
  $('sub').textContent = 'Pre-token protocols ranked by the value a token would carry if it launched on today\'s record'
    + ' — snapshot of ' + D.as_of + ', ' + D.board_size + ' protocols ranked, all ' + D.watchlist_size + ' watchlist names covered.';
  $('model-line').textContent = 'Model: log(market cap) = ' + m.intercept.toFixed(2) + ' + ' + m.slope.toFixed(2)
    + ' × log(TVL) + category and age-cohort adjustments − ' + Math.abs(m.chg_coef).toFixed(2) + ' × (7-day TVL change, weighted by size), refitted on the '
    + m.fit_n + ' snapshot protocols that already record a token. Click a column to sort, a row for the detail and farm plan.';
  render();
})();
