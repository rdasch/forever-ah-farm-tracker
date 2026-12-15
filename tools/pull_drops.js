// Run in a browser tab on www.wowhead.com (Claude runs this through the built-in browser, one item at a
// time at normal browsing pace). Returns the item's "Dropped by" list from Wowhead's Forever item page.
// Usage: pullDrops(13444).then(r => JSON.stringify(r))
async function pullDrops(itemId) {
  const r = await fetch(`/forever/item=${itemId}`);
  if (r.status !== 200) return { error: r.status };
  const h = await r.text();
  // find the listview with id "dropped-by" and parse its data array (bracket matching, strings aware)
  let k = h.indexOf('"id":"dropped-by"');
  if (k < 0) { const mm = h.match(/id: *'dropped-by'/); k = mm ? mm.index : -1; }
  const name = (h.match(/<title>([^<]+)/) || [, ''])[1].replace(/ - Item - WoW Forever.*$/, '').trim();
  if (k < 0) return { item: itemId, name, droppers: [] };
  let i = h.indexOf('[', h.indexOf('data', k)), d = 0, s = false, q = '', end = -1;
  for (let j = i; j < h.length; j++) {
    const c = h[j];
    if (s) { if (c === '\\') { j++; continue; } if (c === q) s = false; continue; }
    if (c === '"' || c === "'") { s = true; q = c; continue; }
    if (c === '[') d++; else if (c === ']') { d--; if (d === 0) { end = j; break; } }
  }
  const raw = h.slice(i, end + 1);
  let rows; try { rows = JSON.parse(raw); } catch (e) { rows = (new Function('return ' + raw))(); }
  const avgStack = ps => {               // pctstack: "{2: 66.05,3: 33.95}" (not JSON) or object -> average stack size
    if (!ps) return 1;
    const pairs = typeof ps === 'string'
      ? [...ps.matchAll(/(\d+)\s*:\s*([\d.]+)/g)].map(m => [m[1], m[2]])
      : Object.entries(ps);
    let n = 0, t = 0;
    for (const [size, share] of pairs) { n += +share; t += +size * +share; }
    return n ? +(t / n).toFixed(2) : 1;
  };
  return {
    item: itemId, name,
    droppers: rows.filter(x => x.outof).map(x => ({
      id: x.id, name: x.name, min: x.minlevel || null, max: x.maxlevel || null, cls: x.classification || 0,
      loc: x.location || [], count: x.count, outof: x.outof, classic: x.classicEra ? 1 : 0,
      stack: avgStack(x.pctstack),
    })).sort((a, b) => b.count / b.outof - a.count / a.outof),
  };
}
