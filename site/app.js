'use strict';
// Forever AH Farm Tracker dashboard.
// Data: data/summary.json, data/items/<id % 64>.json, data/sources.json
const SHARDS = 64;
const REPO = (() => {
  const owner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : 'rdasch';
  const name = location.pathname.split('/').filter(Boolean)[0] || 'forever-ah-farm-tracker';
  return `${owner}/${name}`;
})();
const state = {
  win: 24, page: 0, sortKey: 'gold', sortDir: -1, expanded: new Set(),
  items: [], byId: new Map(), curated: {}, wowhead: {}, zones: {}, unavailable: {}, meta: null,
  shardCache: new Map(), charts: [], pending: null,
};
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
const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const when = ts => new Date(ts * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const whLink = it => `<a href="https://www.wowhead.com/forever/item=${it.id}" class="q${it.quality}" target="_blank" rel="noopener"${/^Item \d+$/.test(it.name) ? ' data-wh-rename-link="true"' : ''}>${esc(it.name)}</a>`;

// 7-day trend line (values already scaled 0-99 by the build); green when it ended higher than it started
function sparkSvg(v) {
  if (!v || v.length < 2) return '<span class="muted">–</span>';
  const w = 96, h = 24, n = v.length - 1;
  const pts = v.map((y, i) => `${(i / n * w).toFixed(1)},${(h - 2 - y / 99 * (h - 4)).toFixed(1)}`).join(' ');
  const c = v[v.length - 1] > v[0] ? 'var(--up)' : v[v.length - 1] < v[0] ? 'var(--down)' : 'var(--muted)';
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${c}" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
}

// ---------- sales metrics (this AH only, per day, from hours tracked with the current sales rules)
const W = () => (state.win === 24 ? '24' : '7');
function m(it) {
  const w = W();
  return { perDay: it['spd' + w], gold: it['gpd' + w], asp: it['asp' + w], rate: it['rate' + w],
           was: it['was' + w], ch: it['ch' + w], units: it['units' + w] };
}
const salesReady = () => (state.win === 24 ? state.meta.sales_hours_24 : state.meta.sales_hours_7d) >= state.meta.min_sales_hours;
function passes(it) {
  const minP = parseFloat($('#minPrice').value || 0) * 10000;
  const minS = parseFloat($('#minSold').value || 0);
  const minG = parseFloat($('#minGold').value || 0) * 10000;
  const cat = $('#cat').value;
  if (cat && it.cat !== cat) return false;
  if ((it.mkt || 0) < minP) return false;
  if (!salesReady()) return true;
  const x = m(it);
  if (minS > 0 && (x.perDay == null || x.perDay < minS)) return false;
  return !(minG > 0 && (x.gold == null || x.gold < minG));
}
const hasSources = it => !!(state.curated[it.id] || state.wowhead[it.id]);
const winLabel = () => (state.win === 24 ? '24h' : '7d');

// ---------- columns
const TIP = {
  price: 'Market price now: average unit price of the cheapest 15% of units listed, taken as the median of the last 3 hourly snapshots.',
  was: 'Same market price, as the median of the snapshots around that time.',
  asp: 'Average price per unit of the listings we counted as bought in this window.',
  perDay: 'Units bought per day on your AH (estimate; cancelled, reposted and expired listings are not counted).',
  gold: 'Gold spent per day on this item = units bought × the price they were listed at.',
  rate: 'Of listings that left the AH, the share that were bought rather than expired. Cancels/reposts are left out.',
};
const COLS = {
  name: { h: 'Item', v: it => it.name, f: it => whLink(it) + (hasSources(it) ? '<span class="tag">farm</span>' : ''), cls: 'name' },
  trend: { h: '7-day trend', v: it => it.ch7, f: it => sparkSvg(it.spark), cls: 'trend' },
  price: { h: 'Price now', tip: TIP.price, v: it => it.mkt, f: it => `<span class="g">${money(it.mkt)}</span>` },
  was: { h: () => (state.win === 24 ? '24h ago' : '7d ago'), tip: TIP.was, v: it => m(it).was, f: it => money(m(it).was) },
  ch: { h: 'Change', v: it => m(it).ch, f: it => `<span class="${cls(m(it).ch)}">${fpct(m(it).ch)}</span>` },
  ch24: { h: '24h', v: it => it.ch24, f: it => `<span class="${cls(it.ch24)}">${fpct(it.ch24)}</span>` },
  ch7: { h: '7d', v: it => it.ch7, f: it => `<span class="${cls(it.ch7)}">${fpct(it.ch7)}</span>` },
  listings: { h: 'Listed', v: it => it.listings, f: it => fnum(it.listings), cls: 'opt' },
  avgSale: { h: 'Avg sold at', tip: TIP.asp, v: it => m(it).asp, f: it => money(m(it).asp), cls: 'opt' },
  perDay: { h: 'Sold/day', tip: TIP.perDay, v: it => m(it).perDay, f: it => fnum(m(it).perDay, m(it).perDay < 10 ? 1 : 0) },
  gold: { h: 'Gold/day', tip: TIP.gold, v: it => m(it).gold, f: it => `<span class="g">${goldShort(m(it).gold)}</span>` },
  rate: { h: 'Sale rate', tip: TIP.rate, v: it => m(it).rate, f: it => (m(it).rate == null ? '–' : m(it).rate.toFixed(0) + '%'), cls: 'opt' },
};
const head = c => (typeof COLS[c].h === 'function' ? COLS[c].h() : COLS[c].h);
function table(rows, cols, opts = {}) {
  if (!rows.length) return `<p class="muted">${opts.empty || 'Nothing matches the filters yet.'}</p>`;
  const th = cols.map(c => `<th class="${COLS[c].cls || ''}${opts.sortable ? ' sortable' : ''}${opts.sortable && state.sortKey === c ? ' sorted' : ''}" data-k="${c}"${COLS[c].tip ? ` title="${esc(COLS[c].tip)}"` : ''}>${head(c)}${COLS[c].tip ? ' <span class="i">ⓘ</span>' : ''}${opts.sortable && state.sortKey === c ? (state.sortDir < 0 ? ' ▾' : ' ▴') : ''}</th>`).join('');
  const body = rows.map(it => `<tr class="row" data-id="${it.id}">` + cols.map(c => `<td class="${COLS[c].cls || ''}">${COLS[c].f(it)}</td>`).join('') + '</tr>').join('');
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}
function topN(list, key, dir, n) {
  return list.filter(it => COLS[key].v(it) != null).sort((a, b) => dir * (COLS[key].v(a) - COLS[key].v(b))).slice(0, n);
}

// ---------- sections (full-width rows, top 10 with "show more")
// Movers must be real: 3+ listings, a price both now and then, and sales in the window that happened
// at the new level (gainers: avg sold price at or above the old price; losers: at or below it).
const mover = it => it.mkt && (it.listings || 0) >= 3 && m(it).was && m(it).asp != null && (m(it).units || 0) >= 3;
const SECTIONS = [
  { id: 'gainers', title: 'Top gainers', win: true, note: 'Price up, and the units that sold in this window sold at or above the old price.',
    cols: ['name', 'trend', 'was', 'price', 'ch', 'avgSale', 'perDay', 'gold'],
    rows: (p, n) => topN(p.pool.filter(it => mover(it) && m(it).ch > 0 && m(it).asp >= m(it).was), 'ch', -1, n) },
  { id: 'losers', title: 'Top losers', win: true, note: 'Price down, and the units that sold in this window sold at or below the old price.',
    cols: ['name', 'trend', 'was', 'price', 'ch', 'avgSale', 'perDay', 'gold'],
    rows: (p, n) => topN(p.pool.filter(it => mover(it) && m(it).ch < 0 && m(it).asp <= m(it).was), 'ch', 1, n) },
  { id: 'volume', title: 'Most sold (units per day)', win: true, cols: ['name', 'trend', 'price', 'avgSale', 'perDay', 'gold', 'rate'],
    rows: (p, n) => topN(p.pool, 'perDay', -1, n) },
  { id: 'gold', title: 'Most gold per day', win: true, cols: ['name', 'trend', 'price', 'avgSale', 'perDay', 'gold', 'rate'],
    rows: (p, n) => topN(p.pool, 'gold', -1, n) },
  { id: 'rate', title: 'Highest sale rate', win: true, note: 'Needs at least 10 units sold in the window.', cols: ['name', 'trend', 'price', 'avgSale', 'rate', 'perDay', 'gold'],
    rows: (p, n) => topN(p.pool.filter(it => (m(it).units || 0) >= 10), 'rate', -1, n) },
  { id: 'pricey', title: 'High-priced items that sell', win: true, note: '50g+ items with at least one unit bought in the window, ranked by what they actually sold for.',
    cols: ['name', 'trend', 'price', 'avgSale', 'perDay', 'gold'],
    rows: (p, n) => topN(p.pool.filter(it => (m(it).asp || 0) >= 500000 && (m(it).units || 0) >= 1), 'avgSale', -1, n) },
  { id: 'farmable', title: 'Farmable items (with drop sources)', win: true, note: 'Items we have drop data for, ranked by gold per day.',
    cols: ['name', 'trend', 'price', 'ch24', 'ch7', 'perDay', 'gold'],
    rows: (p, n) => topN(p.pool.filter(it => hasSources(it) && it.mkt), 'gold', -1, n) },
];
function renderSections() {
  const pool = state.items.filter(passes);
  const ctx = { pool };
  const ready = salesReady();
  const hrs = state.win === 24 ? state.meta.sales_hours_24 : state.meta.sales_hours_7d;
  const waiting = `Sales tracking restarted with the new counting rules ${state.meta.sales_since ? 'on ' + when(state.meta.sales_since) : 'with the next snapshot'}. Figures appear after ${state.meta.min_sales_hours} tracked hours (have ${hrs}).`;
  $('#sections').innerHTML = SECTIONS.map(sec => {
    const n = state.expanded.has(sec.id) ? 30 : 10;
    const rows = ready || sec.id === 'farmable' ? sec.rows(ctx, n) : [];
    const more = rows.length >= 10 ? `<button class="more" data-sec="${sec.id}">${state.expanded.has(sec.id) ? 'Show less' : 'Show more'}</button>` : '';
    return `<section class="card" id="${sec.id}"><div class="sechead"><h2>${sec.title}${sec.win ? ` <span class="w">(${winLabel()})</span>` : ''}</h2>${more}</div>
      ${sec.note ? `<p class="note">${sec.note}</p>` : ''}${table(rows, sec.cols, { empty: ready ? undefined : waiting })}</section>`;
  }).join('');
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
  $('#all .tbl').innerHTML = table(rows.slice(state.page * per, state.page * per + per), ['name', 'trend', 'price', 'ch24', 'ch7', 'listings', 'avgSale', 'perDay', 'gold', 'rate'], { sortable: true });
  $('#page').textContent = `Page ${state.page + 1} of ${pages} · ${rows.length.toLocaleString()} items`;
  refreshTooltips();
}
function renderSearch() {
  const q = $('#search').value.trim().toLowerCase();
  const box = $('#searchResults');
  if (q.length < 2) { box.classList.add('hidden'); return; }
  const rows = state.items.filter(it => it.name.toLowerCase().includes(q)).sort((a, b) => (m(b).gold || 0) - (m(a).gold || 0)).slice(0, 40);
  $('.tbl', box).innerHTML = table(rows, ['name', 'trend', 'price', 'ch24', 'ch7', 'listings', 'perDay', 'gold']);
  box.classList.remove('hidden');
  refreshTooltips();
}
function refreshTooltips() { if (window.$WowheadPower && $WowheadPower.refreshLinks) try { $WowheadPower.refreshLinks(); } catch (e) {} }

// ---------- drop data requests (GitHub issues titled "Drop data: <name> (<id>)")
async function loadPending() {
  if (!state.pending) {
    state.pending = fetch(`https://api.github.com/repos/${REPO}/issues?state=open&per_page=100`)
      .then(r => (r.ok ? r.json() : []))
      .then(list => new Set(list.map(i => (i.title.match(/^Drop data:.*\((\d+)\)\s*$/) || [])[1]).filter(Boolean).map(Number)))
      .catch(() => new Set());
  }
  return state.pending;
}
function requestUrl(it, refresh) {
  const title = `Drop data: ${it.name} (${it.id})`;
  const body = `${refresh ? 'Refresh' : 'Pull'} Wowhead drop data for item ${it.id}.\nhttps://www.wowhead.com/forever/item=${it.id}\n\n(Submitted from the dashboard. Ask Claude to "pull the drop requests".)`;
  return `https://github.com/${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}
const KIND = { 0: 'Normal', 1: 'Elite', 2: 'Rare elite', 3: 'Boss', 4: 'Rare' };
function wowheadTable(it, w) {
  // reliable rows first (3+ drops seen over 50+ kills), sorted by chance; tiny samples go under "show all"
  const all = (w.droppers || []).filter(d => d.outof >= 10);
  const byChance = (a, b) => b.count / b.outof - a.count / a.outof;
  const off = d => !!state.unavailable[d.id];
  const good = d => d.count >= 3 && d.outof >= 50 && !off(d);
  const solid = all.filter(good).sort(byChance);
  const rows = [...solid, ...all.filter(d => !good(d) && !off(d)).sort(byChance), ...all.filter(off).sort(byChance)];
  const shown = Math.min(15, solid.length || 15);
  if (!rows.length) return '<p class="muted">Wowhead lists no mobs with enough kills recorded for this item.</p>';
  const body = rows.map((d, i) => {
    const chance = d.count / d.outof * 100;
    const names = (d.zones || []).map(z => z.name);
    const zones = names.filter(n => !names.some(o => o !== n && o.startsWith(n + ' ('))).join(' / ') || '–';
    const kind = (d.zones || []).map(z => z.kind).find(k => k && k !== 'open');
    const where = kind === 'dungeon' ? 'Dungeon' : kind === 'raid' ? 'Raid' : kind === 'battleground' ? 'PvP' : '';
    const solo = off(d) ? 'no' : kind === 'raid' ? 'group' : kind === 'battleground' ? 'no' : (kind === 'dungeon' || d.cls === 3) ? 'maybe' : 'yes';
    const lvl = d.min ? (d.min === d.max ? d.min : d.min + '–' + d.max) : '–';
    const type = (KIND[d.cls] || 'Normal');
    const perKill = it.mkt ? chance / 100 * it.mkt * (d.stack || 1) : null;
    return `<tr class="${i >= shown ? 'xtra hidden' : ''}${off(d) ? ' off' : ''}"><td class="name"><a class="npc" href="https://www.wowhead.com/forever/npc=${d.id}" target="_blank" rel="noopener">${esc(d.name)}</a>
        <div class="muted mob">${type} · level ${lvl}${where ? ' · ' + where : ''}</div>${off(d) ? `<div class="muted">${esc(state.unavailable[d.id])}</div>` : ''}</td>
      <td class="opt">${lvl}</td><td class="zone">${esc(zones)}</td>
      <td class="opt">${type}${where ? ` <span class="tag">${where}</span>` : ''}</td>
      <td><b>${chance >= 10 ? chance.toFixed(1) : chance.toFixed(2)}%</b>${d.stack && d.stack > 1 ? ` <span class="muted">×${d.stack}</span>` : ''}</td>
      <td class="opt">${fnum(d.outof)}</td><td class="g">${perKill == null ? '–' : money(perKill)}</td>
      <td class="solo-${solo} opt">${off(d) ? 'not up' : solo}</td><td class="opt muted">${d.classic ? 'Classic' : 'Forever'}</td></tr>`;
  }).join('');
  const more = rows.length > shown ? `<button class="more" id="moreDrops">Show all ${rows.length} (incl. small samples)</button>` : '';
  return `<table class="drops"><thead><tr><th class="name">Dropped by</th><th class="opt">Level</th><th class="zone">Zone</th><th class="opt">Type</th><th>Chance</th><th class="opt">Kills seen</th><th>Value / kill</th><th class="opt">Solo</th><th class="opt">Data</th></tr></thead><tbody>${body}</tbody></table>${more}
    <p class="muted">From Wowhead's Forever item page, pulled ${esc(String(w.pulled).slice(0, 10))}. "Kills seen" is the sample behind each chance; small samples are rough. "Classic" rows use Classic Era data. Value per kill = chance × your AH price.</p>`;
}
function curatedTable(srcs) {
  const rows = srcs.map(s => `<tr><td class="name">${esc(s.mob)}${s.note ? `<div class="muted">${esc(s.note)}</div>` : ''}</td>
    <td class="zone">${esc(s.zone)}</td><td>${esc(s.level || '')}</td><td>${esc(s.type)}</td>
    <td>${s.chance == null ? '–' : s.chance + '%'}</td><td class="opt">${s.kills ? fnum(s.kills) : '–'}</td>
    <td class="solo-${esc(s.solo)}">${esc(s.solo)}</td><td class="opt muted">${esc(s.data)}</td></tr>`).join('');
  return `<table><thead><tr><th class="name">Source</th><th class="zone">Zone</th><th>Level</th><th>Type</th><th>Chance</th><th class="opt">Kills seen</th><th>Solo</th><th class="opt">Data</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// ---------- item detail
async function loadShard(id) {
  const k = id % SHARDS;
  if (!state.shardCache.has(k)) state.shardCache.set(k, fetch(`data/items/${k}.json?v=${state.meta.generated}`).then(r => (r.ok ? r.json() : {})).catch(() => ({})));
  return (await state.shardCache.get(k))[id] || { h: [], d: [], s: [] };
}
const stat = (k, v) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`;
async function openItem(id) {
  const it = state.byId.get(id);
  if (!it) return;
  history.replaceState(null, '', '#item=' + id);
  const hist = await loadShard(id);
  const cur = state.curated[id], wh = state.wowhead[id];
  $('#detail').innerHTML = `
    <div class="dhead"><h3 class="q${it.quality}">${esc(it.name)}</h3>
      <a href="https://www.wowhead.com/forever/item=${id}" target="_blank" rel="noopener">Wowhead ↗</a>
      <span class="muted">${esc(it.cat)}${it.ilvl ? ' · item level ' + it.ilvl : ''}</span></div>
    <div class="stats">
      ${stat('Price now', `<span class="g">${money(it.mkt)}</span>`)}
      ${stat('Lowest listing', money(it.min))}
      ${stat('Listings / quantity', `${fnum(it.listings)} / ${fnum(it.qty)}`)}
      ${stat('24h ago → change', `${money(it.was24)} <span class="${cls(it.ch24)}">${fpct(it.ch24)}</span>`)}
      ${stat('7d ago → change', `${money(it.was7)} <span class="${cls(it.ch7)}">${fpct(it.ch7)}</span>`)}
      ${stat('Sold/day (24h · 7d)', `${fnum(it.spd24, 1)} · ${fnum(it.spd7, 1)}`)}
      ${stat('Avg sold at (24h · 7d)', `${money(it.asp24)} · ${money(it.asp7)}`)}
      ${stat('Gold/day (24h · 7d)', `<span class="g">${goldShort(it.gpd24)} · ${goldShort(it.gpd7)}</span>`)}
      ${stat('Sale rate (7d)', it.rate7 == null ? '–' : it.rate7.toFixed(0) + '%')}
      ${stat('Cancelled/reposted (7d)', fnum(it.cxl7, 0))}
      ${stat('Region sold/day (TSM, Dec 13)', fnum(it.tsm_spd, 1))}
    </div>
    <div class="seg" id="range"><button data-r="h" class="on">Last 7 days (hourly)</button><button data-r="all">All history</button></div>
    <div class="chartbox"><canvas id="cPrice"></canvas></div>
    <div class="chartbox small"><canvas id="cVol"></canvas></div>
    <div class="sechead"><div class="sub">Where to farm it</div><div id="reqbox"></div></div>
    ${wh ? wowheadTable(it, wh) : ''}
    ${cur ? `<div class="sub small">Notes from our research</div>${curatedTable(cur)}` : ''}
    ${!wh && !cur ? '<p class="muted">No drop data yet. Use "Request drop data" and Claude will pull the full drop list from Wowhead.</p>' : ''}
  `;
  $('#modal').classList.remove('hidden');
  drawCharts(hist, 'h');
  $('#range').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $('#range').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    drawCharts(hist, b.dataset.r);
  });
  const mb = $('#moreDrops');
  if (mb) mb.addEventListener('click', () => { document.querySelectorAll('tr.xtra').forEach(r => r.classList.remove('hidden')); mb.remove(); });
  const pending = await loadPending();
  $('#reqbox').innerHTML = pending.has(id)
    ? '<span class="pending">Drop data requested · waiting for Claude</span>'
    : `<a class="btn" href="${requestUrl(it, !!wh)}" target="_blank" rel="noopener">${wh ? 'Refresh drop data' : 'Request drop data'}</a>`;
}
function drawCharts(hist, range, tries = 0) {
  state.charts.forEach(c => c.destroy()); state.charts = [];
  if (!window.Chart) { if (tries < 40) setTimeout(() => drawCharts(hist, range, tries + 1), 250); return; }
  const day = d => Math.floor(Date.parse(d + 'T12:00:00Z') / 1000);
  const seed = hist.s.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: null, sold: null }));
  let pts = range === 'h'
    ? hist.h.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: r[3], sold: r[5] }))
    : [...seed, ...hist.d.map(r => ({ t: day(r[0]), mkt: r[1], min: r[2], qty: r[3], sold: r[5] })),
       ...hist.h.map(r => ({ t: r[0], mkt: r[1], min: r[2], qty: r[3], sold: r[5] }))].sort((a, b) => a.t - b.t);
  if (range === 'h' && pts.length < 12) pts = [...seed, ...pts].sort((a, b) => a.t - b.t);
  if (!pts.length) { $('#cPrice').parentElement.innerHTML = '<p class="muted">No price history yet.</p>'; return; }
  const labels = pts.map(p => when(p.t));
  const UP = '#3ecf8e', DOWN = '#ff6b6b';
  const opts = yfmt => ({ responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
    plugins: { legend: { labels: { color: '#8b93a1', boxWidth: 12 } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${yfmt(c.parsed.y)}` } } },
    scales: { x: { ticks: { color: '#8b93a1', maxTicksLimit: 8 }, grid: { color: '#20242d' } }, y: { ticks: { color: '#8b93a1', callback: yfmt }, grid: { color: '#20242d' } } } });
  const first = pts.find(p => p.mkt != null), last = [...pts].reverse().find(p => p.mkt != null);
  const overall = first && last && last.mkt < first.mkt ? DOWN : UP;
  state.charts.push(new Chart($('#cPrice'), { type: 'line', data: { labels, datasets: [
    { label: 'Market price', data: pts.map(p => p.mkt), borderWidth: 2.2, pointRadius: 0, spanGaps: true, tension: .15,
      borderColor: overall, backgroundColor: overall + '22', fill: 'origin',
      segment: { borderColor: c => (c.p1.parsed.y >= c.p0.parsed.y ? UP : DOWN) } },
    { label: 'Lowest listing', data: pts.map(p => p.min), borderColor: '#4ea3ff', backgroundColor: '#4ea3ff', pointRadius: 0, borderWidth: 1, borderDash: [4, 3], spanGaps: true },
  ] }, options: opts(money) }));
  const vopts = opts(v => fnum(v));
  vopts.scales.y1 = { position: 'right', ticks: { color: '#8b93a1' }, grid: { display: false } };
  state.charts.push(new Chart($('#cVol'), { type: 'bar', data: { labels, datasets: [
    { label: range === 'h' ? 'Sold that hour (est.)' : 'Sold (est.)', data: pts.map(p => p.sold), backgroundColor: '#3ecf8e' },
    { label: 'Quantity listed', data: pts.map(p => p.qty), type: 'line', borderColor: '#8b93a1', pointRadius: 0, borderWidth: 1, yAxisID: 'y1', spanGaps: true },
  ] }, options: vopts }));
}

// ---------- boot
async function init() {
  const [sum, src] = await Promise.all([
    fetch('data/summary.json', { cache: 'no-cache' }).then(r => r.json()),
    fetch('data/sources.json', { cache: 'no-cache' }).then(r => (r.ok ? r.json() : {})).catch(() => ({})),
  ]);
  state.meta = sum;
  state.items = sum.items.map(row => Object.fromEntries(sum.fields.map((f, i) => [f, row[i]])));
  state.items.forEach(it => state.byId.set(it.id, it));
  state.curated = Object.fromEntries(Object.entries(src.items || {}).map(([k, v]) => [+k, v]));
  state.wowhead = Object.fromEntries(Object.entries(src.wowhead || {}).map(([k, v]) => [+k, v]));
  state.zones = src.zones || {};
  state.unavailable = src.unavailable || {};
  $('#status').textContent = `US PvP Horde · last snapshot ${when(sum.latest)} · ${sum.hours_collected} hourly snapshots · ${state.items.length.toLocaleString()} items`;
  const notes = [];
  if (sum.sales_hours_7d < 7 * 24 - 12) notes.push(`7-day sales figures are per day, averaged over the ${sum.sales_hours_7d} hours tracked so far with the current counting rules.`);
  if (sum.hours_collected < 7 * 24) notes.push('7-day price changes compare against TSM snapshots from Dec 8–13 until a full week of hourly data exists.');
  if (notes.length) { $('#notice').innerHTML = notes.map(esc).join('<br>'); $('#notice').classList.remove('hidden'); }
  renderSections();
  const h = location.hash.match(/item=(\d+)/);
  if (h) openItem(+h[1]);
}
const stillLoading = () => /^Loading/.test($('#status').textContent);
window.addEventListener('error', e => { if (stillLoading()) $('#status').textContent = 'Page error: ' + e.message + ' (try Ctrl+F5)'; });
document.addEventListener('DOMContentLoaded', () => {
  init().catch(e => { $('#status').textContent = 'Could not load data: ' + e.message + ' (try Ctrl+F5)'; });
  setTimeout(() => { if (stillLoading()) $('#status').textContent = 'Still loading… if this sticks, press Ctrl+F5'; }, 15000);
  $('#window').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    state.win = +b.dataset.w;
    $('#window').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    renderSections(); renderSearch();
  });
  ['#minPrice', '#minSold', '#minGold', '#cat'].forEach(s => $(s).addEventListener('input', () => { state.page = 0; renderSections(); renderSearch(); }));
  $('#search').addEventListener('input', renderSearch);
  document.body.addEventListener('click', e => {
    const mb = e.target.closest('button.more[data-sec]');
    if (mb) { const s = mb.dataset.sec; state.expanded.has(s) ? state.expanded.delete(s) : state.expanded.add(s); renderSections(); return; }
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
