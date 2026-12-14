'use strict';
// Forever AH Farm Tracker dashboard. Data: data/summary.json, data/items/<id % 64>.json, data/sources.json
const SHARDS = 64;
const state = { win: 24, page: 0, sortKey: 'gold', sortDir: -1, items: [], byId: new Map(), sources: {}, meta: null, shardCache: new Map(), charts: [] };
const $ = (s, el = document) => el.querySelector(s);

// ---------- formatting
function money(c) {
  if (c == null || isNaN(c)) return '–';
  c = Math.round(c);
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cp = c % 100;
  if (g >= 1000) return g.toLocaleString() + 'g';
  if (g >= 100) return g + 'g';
  if (g > 0) return g + 'g ' + String(s).padStart(2, '0') + 's';
  if (s > 0) return s + 's ' + String(cp).padStart(2, '0') + 'c';
  return cp + 'c';
}
const goldShort = c => (c == null ? '–' : (c / 10000 >= 1000 ? Math.round(c / 10000).toLocaleString() : (c / 10000).toFixed(c / 10000 >= 100 ? 0 : 1)) + 'g');
const fnum = (n, d = 0) => (n == null ? '–' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d }));
const fpct = p => (p == null ? '–' : (p > 0 ? '+' : '') + p.toFixed(1) + '%');
const cls = p => (p == null ? '' : p > 0 ? 'up' : p < 0 ? 'down' : '');
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const when = ts => new Date(ts * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const whLink = it => `<a href="https://www.wowhead.com/forever/item=${it.id}" class="q${it.quality}" data-wh-rename-link="false" target="_blank" rel="noopener">${esc(it.name)}</a>`;

// ---------- sales metrics (own estimates once enough hours exist, otherwise TSM region figures)
function useEstimates() {
  const m = state.meta;
  return state.win === 24 ? m.sales_hours_24 >= 6 : m.sales_hours_7d >= 24;
}
function m(it) {
  const est = useEstimates();
  const days = state.win === 24 ? 1 : 7;
  const sold = est ? (state.win === 24 ? it.sold24 : it.sold7) : (it.tsm_spd != null ? it.tsm_spd * days : null);
  const gold = est ? (state.win === 24 ? it.gold24 : it.gold7) : (it.tsm_spd != null && it.tsm_sale ? it.tsm_spd * it.tsm_sale * days : null);
  const perDay = sold == null ? null : sold / days;
  const rate = state.meta.sales_hours_7d >= 24 && it.rate7 != null ? it.rate7 : (it.tsm_rate != null ? it.tsm_rate / 10 : null);
  const ch = state.win === 24 ? it.ch24 : it.ch7;
  return { sold, gold, perDay, rate, ch, est };
}
function passes(it) {
  const minP = parseFloat($('#minPrice').value || 0) * 10000;
  const minS = parseFloat($('#minSold').value || 0);
  const cat = $('#cat').value;
  if (cat && it.cat !== cat) return false;
  if ((it.mkt || 0) < minP) return false;
  const x = m(it);
  if (minS > 0 && (x.perDay == null || x.perDay < minS)) return false;
  return true;
}

// ---------- tables
const COLS = {
  name: { h: 'Item', v: it => it.name, f: it => whLink(it) + (state.sources[it.id] ? '<span class="tag">farm</span>' : '') },
  price: { h: 'AH price', v: it => it.mkt, f: it => `<span class="g">${money(it.mkt)}</span>` },
  ch: { h: 'Change', v: it => m(it).ch, f: it => `<span class="${cls(m(it).ch)}">${fpct(m(it).ch)}</span>` },
  ch24: { h: '24h', v: it => it.ch24, f: it => `<span class="${cls(it.ch24)}">${fpct(it.ch24)}</span>` },
  ch7: { h: '7d', v: it => it.ch7, f: it => `<span class="${cls(it.ch7)}">${fpct(it.ch7)}</span>` },
  listings: { h: 'Listed', v: it => it.listings, f: it => fnum(it.listings), sm: true },
  perDay: { h: () => (useEstimates() ? 'Sold/day' : 'Region sold/day'), v: it => m(it).perDay, f: it => fnum(m(it).perDay, m(it).perDay < 10 ? 1 : 0) },
  avgSale: { h: 'Avg sale', v: it => it.tsm_sale, f: it => money(it.tsm_sale), sm: true },
  sold: { h: () => (useEstimates() ? 'Sold' : 'Region sold'), v: it => m(it).sold, f: it => fnum(m(it).sold, 0) },
  gold: { h: () => (useEstimates() ? 'Gold moved' : (state.win === 24 ? 'Region gold/day' : 'Region gold/7d')), v: it => m(it).gold, f: it => `<span class="g">${goldShort(m(it).gold)}</span>` },
  rate: { h: 'Sale rate', v: it => m(it).rate, f: it => (m(it).rate == null ? '–' : m(it).rate.toFixed(0) + '%') },
};
function table(rows, cols, opts = {}) {
  if (!rows.length) return `<p class="muted">${opts.empty || 'Nothing matches the filters yet.'}</p>`;
  const head = cols.map(c => `<th class="${opts.sortable ? 'sortable' : ''}${state.sortKey === c && opts.sortable ? ' sorted' : ''}${COLS[c].sm ? ' hide-sm' : ''}" data-k="${c}">${typeof COLS[c].h === 'function' ? COLS[c].h() : COLS[c].h}${opts.sortable && state.sortKey === c ? (state.sortDir < 0 ? ' ▾' : ' ▴') : ''}</th>`).join('');
  const body = rows.map(it => `<tr class="row" data-id="${it.id}">` + cols.map(c => `<td class="${c === 'name' ? 'name' : ''}${COLS[c].sm ? ' hide-sm' : ''}">${COLS[c].f(it)}</td>`).join('') + '</tr>').join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}
function topN(list, key, dir, n = 15) {
  return list.filter(it => COLS[key].v(it) != null).sort((a, b) => dir * (COLS[key].v(a) - COLS[key].v(b))).slice(0, n);
}
function renderTables() {
  const est = useEstimates();
  const wlabel = state.win === 24 ? '(24h)' : '(7d)';
  document.querySelectorAll('.w').forEach(e => (e.textContent = wlabel));
  const pool = state.items.filter(passes);
  // movers must trade real gold (default 5g/day) so vendor junk relisted at silly prices doesn't dominate
  const minGold = parseFloat($('#minGold').value || 0) * 10000;
  const days = state.win === 24 ? 1 : 7;
  const priced = pool.filter(it => it.mkt && (it.listings || 0) >= 2 && ((m(it).gold || 0) / days) >= minGold);
  const salesTag = est ? '' : '<div class="muted" style="margin:-4px 0 6px"><span class="tag tsm" style="margin-left:0">TSM region</span> Sales are for all US Forever auction houses combined, valued at TSM\'s region average sale price. Switches to your AH\'s own estimates after a few hours of hourly snapshots.</div>';
  const noCh = state.win === 24 && state.meta.hours_collected < 20
    ? { empty: '24-hour changes appear after about a day of hourly snapshots. Switch to 7 days to compare against the TSM snapshots from Dec 8–13.' } : {};
  $('#gainers .tbl').innerHTML = table(topN(priced.filter(it => m(it).ch > 0), 'ch', -1), ['name', 'price', 'ch', 'perDay'], noCh);
  $('#losers .tbl').innerHTML = table(topN(priced.filter(it => m(it).ch < 0), 'ch', 1), ['name', 'price', 'ch', 'perDay'], noCh);
  const sale = est ? [] : ['avgSale'];
  $('#volume .tbl').innerHTML = salesTag + table(topN(pool, 'sold', -1), ['name', 'price', ...sale, 'sold', 'rate']);
  $('#gold .tbl').innerHTML = salesTag + table(topN(pool, 'gold', -1), ['name', 'price', ...sale, 'perDay', 'gold']);
  $('#rate .tbl').innerHTML = table(topN(pool.filter(it => (m(it).perDay || 0) >= Math.max(1, parseFloat($('#minSold').value || 0))), 'rate', -1), ['name', 'price', 'rate', 'perDay']);
  // skip troll listings: current price far above what the item actually sells for (TSM average sale)
  const sane = it => !it.tsm_sale || it.mkt <= it.tsm_sale * 4;
  $('#pricey .tbl').innerHTML = salesTag + table(topN(pool.filter(it => (it.mkt || 0) >= 50000 && (m(it).perDay || 0) >= 0.3 && sane(it)), 'price', -1), ['name', 'price', 'perDay', 'gold']);
  const farm = pool.filter(it => state.sources[it.id] && it.mkt);
  $('#farmable .tbl').innerHTML = table(topN(farm, 'gold', -1), ['name', 'price', 'ch24', 'ch7', 'perDay', 'gold']);
  renderAll();
}
function renderAll() {
  const pool = state.items.filter(passes);
  const k = state.sortKey, dir = state.sortDir;
  const rows = pool.filter(it => COLS[k].v(it) != null).sort((a, b) => {
    const va = COLS[k].v(a), vb = COLS[k].v(b);
    return typeof va === 'string' ? dir * va.localeCompare(vb) : dir * (va - vb);
  });
  const per = 50, pages = Math.max(1, Math.ceil(rows.length / per));
  state.page = Math.min(state.page, pages - 1);
  $('#all .tbl').innerHTML = table(rows.slice(state.page * per, state.page * per + per), ['name', 'price', 'ch24', 'ch7', 'listings', 'perDay', 'gold', 'rate'], { sortable: true });
  $('#page').textContent = `Page ${state.page + 1} of ${pages} · ${rows.length.toLocaleString()} items`;
  refreshTooltips();
}
function renderSearch() {
  const q = $('#search').value.trim().toLowerCase();
  const box = $('#searchResults');
  if (q.length < 2) { box.classList.add('hidden'); return; }
  const rows = state.items.filter(it => it.name.toLowerCase().includes(q)).sort((a, b) => (m(b).gold || 0) - (m(a).gold || 0)).slice(0, 40);
  $('.tbl', box).innerHTML = table(rows, ['name', 'price', 'ch24', 'ch7', 'listings', 'perDay', 'gold', 'rate']);
  box.classList.remove('hidden');
  refreshTooltips();
}
function refreshTooltips() { if (window.$WowheadPower && $WowheadPower.refreshLinks) try { $WowheadPower.refreshLinks(); } catch (e) {} }

// ---------- item detail
async function loadShard(id) {
  const k = id % SHARDS;
  if (!state.shardCache.has(k)) state.shardCache.set(k, fetch(`data/items/${k}.json`).then(r => (r.ok ? r.json() : {})).catch(() => ({})));
  return (await state.shardCache.get(k))[id] || { h: [], d: [], s: [] };
}
function stat(k, v) { return `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`; }
async function openItem(id) {
  const it = state.byId.get(id);
  if (!it) return;
  location.hash = 'item=' + id;
  const hist = await loadShard(id);
  const srcs = state.sources[id] || [];
  const est24 = state.meta.sales_hours_24 >= 6, est7 = state.meta.sales_hours_7d >= 24;
  $('#detail').innerHTML = `
    <div class="dhead"><h3 class="q${it.quality}">${esc(it.name)}</h3>
      <a href="https://www.wowhead.com/forever/item=${id}" target="_blank" rel="noopener">Wowhead ↗</a>
      <a href="https://www.wowhead.com/forever/item=${id}#dropped-by" target="_blank" rel="noopener">Dropped by ↗</a>
      <span class="muted">${esc(it.cat)}${it.ilvl ? ' · item level ' + it.ilvl : ''}</span></div>
    <div class="stats">
      ${stat('Market price', `<span class="g">${money(it.mkt)}</span>`)}
      ${stat('Lowest listing', money(it.min))}
      ${stat('Listings / quantity', `${fnum(it.listings)} / ${fnum(it.qty)}`)}
      ${stat('Change 24h', `<span class="${cls(it.ch24)}">${fpct(it.ch24)}</span>`)}
      ${stat('Change 7d', `<span class="${cls(it.ch7)}">${fpct(it.ch7)}</span>`)}
      ${stat('Sold 24h (est.)', est24 ? fnum(it.sold24, 1) : 'collecting…')}
      ${stat('Sold 7d (est.)', est7 ? fnum(it.sold7, 1) : 'collecting…')}
      ${stat('Gold moved 7d', est7 ? `<span class="g">${goldShort(it.gold7)}</span>` : 'collecting…')}
      ${stat('Sale rate', it.rate7 != null && est7 ? it.rate7.toFixed(0) + '%' : '–')}
      ${stat('TSM region sold/day', fnum(it.tsm_spd, 1))}
      ${stat('TSM region sale rate', it.tsm_rate != null ? (it.tsm_rate / 10).toFixed(0) + '%' : '–')}
      ${stat('TSM avg sale price', money(it.tsm_sale))}
    </div>
    <div class="seg" id="range"><button data-r="h" class="on">Last 7 days (hourly)</button><button data-r="all">All history</button></div>
    <div class="chartbox"><canvas id="cPrice"></canvas></div>
    <div class="chartbox small"><canvas id="cVol"></canvas></div>
    <div class="sub">Where to farm it</div>
    ${srcs.length ? sourcesTable(srcs) : `<p class="muted">No sources recorded for this item yet. Check <a href="https://www.wowhead.com/forever/item=${id}#dropped-by" target="_blank" rel="noopener">Wowhead's "Dropped by" list</a>, or ask Claude to research it.</p>`}
  `;
  $('#modal').classList.remove('hidden');
  drawCharts(hist, 'h');
  $('#range').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $('#range').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    drawCharts(hist, b.dataset.r);
  });
}
function sourcesTable(srcs) {
  const rows = srcs.map(s => `<tr><td class="name">${esc(s.mob)}${s.note ? `<div class="muted">${esc(s.note)}</div>` : ''}</td>
    <td>${esc(s.zone)}</td><td>${esc(s.level || '')}</td><td>${esc(s.type)}</td>
    <td>${s.chance == null ? '–' : s.chance + '%'}</td><td class="hide-sm">${s.kills ? fnum(s.kills) : '–'}</td>
    <td class="solo-${esc(s.solo)}">${esc(s.solo)}</td><td class="hide-sm muted">${esc(s.data)}</td></tr>`).join('');
  return `<table><thead><tr><th>Source</th><th>Zone</th><th>Level</th><th>Type</th><th>Chance</th><th class="hide-sm">Sample</th><th>Solo</th><th class="hide-sm">Data</th></tr></thead><tbody>${rows}</tbody></table>`;
}
function drawCharts(hist, range) {
  state.charts.forEach(c => c.destroy()); state.charts = [];
  if (!window.Chart) return;
  let pts;
  if (range === 'h') {
    pts = hist.h.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: r[3], sold: r[5] }));
  } else {
    const day = d => Math.floor(Date.parse(d + 'T12:00:00Z') / 1000);
    pts = [
      ...hist.s.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: null, sold: null, tsm: true })),
      ...hist.d.map(r => ({ t: day(r[0]), mkt: r[1], min: r[2], qty: r[3], sold: r[5] })),
      ...hist.h.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: r[3], sold: r[5] })),
    ].sort((a, b) => a.t - b.t);
  }
  if (!pts.length) { $('#cPrice').parentElement.innerHTML = '<p class="muted">No price history yet.</p>'; return; }
  const labels = pts.map(p => when(p.t));
  const opts = (yfmt) => ({ responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
    plugins: { legend: { labels: { color: '#8b93a1', boxWidth: 12 } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${yfmt(c.parsed.y)}` } } },
    scales: { x: { ticks: { color: '#8b93a1', maxTicksLimit: 8 }, grid: { color: '#20242d' } }, y: { ticks: { color: '#8b93a1', callback: yfmt }, grid: { color: '#20242d' } } } });
  state.charts.push(new Chart($('#cPrice'), { type: 'line', data: { labels, datasets: [
    { label: 'Market price', data: pts.map(p => p.mkt), borderColor: '#f2c94c', backgroundColor: '#f2c94c', pointRadius: 0, borderWidth: 2, spanGaps: true, tension: .2 },
    { label: 'Lowest listing', data: pts.map(p => p.min), borderColor: '#4ea3ff', backgroundColor: '#4ea3ff', pointRadius: 0, borderWidth: 1, borderDash: [4, 3], spanGaps: true },
  ] }, options: opts(money) }));
  state.charts.push(new Chart($('#cVol'), { type: 'bar', data: { labels, datasets: [
    { label: range === 'h' ? 'Sold that hour (est.)' : 'Sold (est.)', data: pts.map(p => p.sold), backgroundColor: '#3ecf8e' },
    { label: 'Quantity listed', data: pts.map(p => p.qty), type: 'line', borderColor: '#8b93a1', pointRadius: 0, borderWidth: 1, yAxisID: 'y1', spanGaps: true },
  ] }, options: { ...opts(v => fnum(v)), scales: { ...opts(v => fnum(v)).scales, y1: { position: 'right', ticks: { color: '#8b93a1' }, grid: { display: false } } } } }));
}

// ---------- boot
async function init() {
  const [sum, src] = await Promise.all([
    fetch('data/summary.json').then(r => r.json()),
    fetch('data/sources.json').then(r => (r.ok ? r.json() : { items: {} })).catch(() => ({ items: {} })),
  ]);
  state.meta = sum;
  const F = sum.fields;
  state.items = sum.items.map(row => Object.fromEntries(F.map((f, i) => [f, row[i]])));
  state.items.forEach(it => state.byId.set(it.id, it));
  state.sources = Object.fromEntries(Object.entries(src.items || {}).map(([k, v]) => [+k, v]));
  $('#status').textContent = `US PvP Horde · last snapshot ${when(sum.latest)} · ${sum.hours_collected} hourly snapshots · ${state.items.length.toLocaleString()} items`;
  const notes = [];
  if (sum.sales_hours_24 < 6) notes.push('Sales estimates need a few hours of snapshots. Until then, sold/day, gold moved and sale rate use TSM region figures (US, all houses, as of Dec 13).');
  if (sum.hours_collected < 30) notes.push('24-hour price changes fill in after about a day of collection; 7-day changes use TSM snapshots from Dec 8–13 until a week of hourly data exists.');
  if (notes.length) { $('#notice').innerHTML = notes.map(esc).join('<br>'); $('#notice').classList.remove('hidden'); }
  renderTables();
  const h = location.hash.match(/item=(\d+)/);
  if (h) openItem(+h[1]);
}
document.addEventListener('DOMContentLoaded', () => {
  init().catch(e => { $('#status').textContent = 'Could not load data: ' + e.message; });
  $('#window').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    state.win = +b.dataset.w;
    $('#window').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    renderTables(); renderSearch();
  });
  ['#minPrice', '#minSold', '#minGold', '#cat'].forEach(s => $(s).addEventListener('input', () => { state.page = 0; renderTables(); renderSearch(); }));
  $('#search').addEventListener('input', renderSearch);
  document.body.addEventListener('click', e => {
    const th = e.target.closest('th.sortable');
    if (th) { const k = th.dataset.k; state.sortDir = state.sortKey === k ? -state.sortDir : -1; state.sortKey = k; renderAll(); return; }
    if (e.target.closest('a')) return;
    const tr = e.target.closest('tr.row');
    if (tr) openItem(+tr.dataset.id);
  });
  $('#prev').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderAll(); });
  $('#next').addEventListener('click', () => { state.page++; renderAll(); });
  const close = () => { $('#modal').classList.add('hidden'); history.replaceState(null, '', location.pathname); };
  $('#close').addEventListener('click', close);
  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
});
