"""Builds the dashboard's JSON files from the collected data.

Reads   data/hourly/*.csv.gz, data/daily/*.csv.gz, data/items_api.json, data/meta.json
        seed/items.json, seed/tsm_history.csv.gz, seed/tsm_region.csv.gz, sources/sources.json
Writes  <out>/ (static site files + data/summary.json + data/items/<shard>.json)
Also rolls hourly files older than KEEP_HOURLY_DAYS into monthly daily files.
"""
import argparse
import csv
import datetime as dt
import glob
import gzip
import json
import os
import shutil
import time
from collections import defaultdict

KEEP_HOURLY_DAYS = 10
SHARDS = 64
DAY = 86400
HOURLY = ["ts", "item", "n", "qty", "min", "mkt", "med", "sold", "sold_val", "exp"]
DAILY = ["day", "item", "n", "qty", "min", "mkt", "sold", "sold_val", "exp", "hours"]


def num(v):
    if v in ("", None):
        return None
    f = float(v)
    return int(f) if f.is_integer() else f


def read_csv_gz(path):
    with gzip.open(path, "rt") as f:
        return list(csv.DictReader(f))


def rollup(data_dir):
    """Move hourly files older than KEEP_HOURLY_DAYS into data/daily/YYYY-MM.csv.gz."""
    cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=KEEP_HOURLY_DAYS)).strftime("%Y-%m-%d")
    for path in sorted(glob.glob(os.path.join(data_dir, "hourly", "*.csv.gz"))):
        day = os.path.basename(path)[:10]
        if day >= cutoff:
            continue
        agg = defaultdict(lambda: {"n": [], "qty": [], "min": [], "mkt": [], "sold": 0.0, "sold_val": 0.0, "exp": 0.0, "hours": set()})
        for r in read_csv_gz(path):
            a = agg[int(r["item"])]
            a["hours"].add(r["ts"])
            for k in ("n", "qty", "min", "mkt"):
                v = num(r[k])
                if v is not None:
                    a[k].append(v)
            for k in ("sold", "sold_val", "exp"):
                a[k] += num(r[k]) or 0
        os.makedirs(os.path.join(data_dir, "daily"), exist_ok=True)
        mpath = os.path.join(data_dir, "daily", day[:7] + ".csv.gz")
        rows = [r for r in read_csv_gz(mpath) if r["day"] != day] if os.path.exists(mpath) else []
        for item, a in agg.items():
            avg = lambda l: round(sum(l) / len(l), 2) if l else ""
            rows.append({"day": day, "item": item, "n": avg(a["n"]), "qty": avg(a["qty"]),
                         "min": min(a["min"]) if a["min"] else "", "mkt": avg(a["mkt"]),
                         "sold": round(a["sold"], 2), "sold_val": round(a["sold_val"]), "exp": round(a["exp"], 2),
                         "hours": len(a["hours"])})
        with gzip.open(mpath, "wt") as f:
            w = csv.DictWriter(f, DAILY)
            w.writeheader()
            w.writerows(rows)
        os.remove(path)
        print("rolled up", day)


def load(data_dir, seed_dir):
    hourly = defaultdict(list)
    for path in sorted(glob.glob(os.path.join(data_dir, "hourly", "*.csv.gz"))):
        for r in read_csv_gz(path):
            hourly[int(r["item"])].append([int(r["ts"])] + [num(r[k]) for k in HOURLY[2:]])
    daily = defaultdict(list)
    for path in sorted(glob.glob(os.path.join(data_dir, "daily", "*.csv.gz"))):
        for r in read_csv_gz(path):
            daily[int(r["item"])].append([r["day"]] + [num(r[k]) for k in DAILY[2:]])
    seed = defaultdict(list)
    p = os.path.join(seed_dir, "tsm_history.csv.gz")
    if os.path.exists(p):
        for r in read_csv_gz(p):
            seed[int(r["item"])].append([int(r["ts"]), num(r["mkt"]), num(r["min"]), num(r["n"])])
    region = {}
    p = os.path.join(seed_dir, "tsm_region.csv.gz")
    if os.path.exists(p):
        for r in read_csv_gz(p):
            region[int(r["item"])] = [num(r["region_sold_per_day"]), num(r["region_sale_pct"]),
                                      num(r["region_avg_sale"]), num(r["region_market"])]
    names = {int(k): v[:4] for k, v in json.load(open(os.path.join(seed_dir, "items.json"))).items()}
    p = os.path.join(data_dir, "items_api.json")
    if os.path.exists(p):
        for k, v in json.load(open(p)).items():
            if v[0] and int(k) not in names:
                names[int(k)] = v[:4]
    return hourly, daily, seed, region, names


def nearest(series, target, window, idx=1):
    """Value at index idx of the row whose ts is closest to target (within window seconds)."""
    best, bd = None, window + 1
    for row in series:
        d = abs(row[0] - target)
        if d < bd and row[idx] is not None:
            best, bd = row[idx], d
    return best


def spark(points, latest, buckets=28):
    """Price over the last 7 days in 6-hour buckets, scaled 0-99 (None when too little data)."""
    start = latest - 7 * DAY
    vals = [None] * buckets
    for ts, v in sorted(points):
        if v is None or ts < start - 12 * 3600:
            continue
        b = min(buckets - 1, max(0, int((ts - start) / (7 * DAY / buckets))))
        vals[b] = v
    last = None
    for i in range(buckets):                     # carry the last known price forward
        if vals[i] is None:
            vals[i] = last
        last = vals[i]
    vals = [v for v in vals if v is not None]
    if len(vals) < 2:
        return None
    lo, hi = min(vals), max(vals)
    if hi == lo:
        return [50] * len(vals)
    return [round((v - lo) / (hi - lo) * 99) for v in vals]


def pct(now, then):
    if not now or not then:
        return None
    return round((now - then) / then * 100, 1)


def build(data_dir, seed_dir, sources_path, site_dir, out):
    rollup(data_dir)
    hourly, daily, seed, region, names = load(data_dir, seed_dir)
    all_ts = sorted({r[0] for rows in hourly.values() for r in rows})
    latest = all_ts[-1] if all_ts else int(time.time())
    hours_collected = len(all_ts)
    diffed_ts = set()
    meta_path = os.path.join(data_dir, "meta.json")
    meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {}
    for s in meta.get("snapshots", []):
        if s.get("sales_estimated"):
            diffed_ts.add(s["ts"])
    sales_hours_24 = sum(1 for t in diffed_ts if t > latest - DAY)
    sales_hours_7d = sum(1 for t in diffed_ts if t > latest - 7 * DAY)

    items = sorted(set(hourly) | set(seed) | set(region))
    summary = []
    shards = defaultdict(dict)
    for item in items:
        h = sorted(hourly.get(item, []))
        d = daily.get(item, [])
        s = sorted(seed.get(item, []))
        cur = h[-1] if h and h[-1][0] == latest else None
        if cur:
            mkt, mn, n, qty = cur[4], cur[3], cur[1], cur[2]
            src = "live"
        elif not all_ts and s:
            mkt, mn, n, qty = s[-1][1], s[-1][2], s[-1][3], None
            src = "tsm"
        else:
            mkt = mn = n = qty = None
            src = "none"
        # price history used for change calculations: hourly, then daily midpoints, then TSM seed
        series = [[r[0], r[4]] for r in h]
        series += [[int(dt.datetime.strptime(r[0], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp()) + DAY // 2, r[4]] for r in d]
        series += [[r[0], r[1]] for r in s]
        p24 = nearest(series, latest - DAY, 4 * 3600)
        p7 = nearest(series, latest - 7 * DAY, 48 * 3600)
        recent = [r for r in h if r[0] > latest - DAY]
        week = [r for r in h if r[0] > latest - 7 * DAY]
        sold24 = sum(r[6] or 0 for r in recent)
        gold24 = sum(r[7] or 0 for r in recent)
        sold7 = sum(r[6] or 0 for r in week)
        gold7 = sum(r[7] or 0 for r in week)
        exp7 = sum(r[8] or 0 for r in week)
        rate7 = round(sold7 / (sold7 + exp7) * 100, 1) if (sold7 + exp7) > 0 else None
        reg = region.get(item, [None, None, None, None])
        nm = names.get(item, [None, 1, "goods", 0])
        if mkt is None and not sold7 and not reg[0]:
            continue
        summary.append([item, nm[0] or f"Item {item}", nm[1], nm[2], nm[3],
                        round(mkt) if mkt else None, mn, n, qty,
                        pct(mkt, p24), pct(mkt, p7),
                        round(sold24, 1), round(sold7, 1), round(gold24), round(gold7), rate7,
                        reg[0], reg[1], reg[2], src,
                        spark([(r[0], r[1]) for r in s] + [(r[0], r[4]) for r in h], latest) if mkt else None])
        shards[item % SHARDS][item] = {
            "h": [[r[0], r[4] and round(r[4]), r[3], r[2], r[1], r[6]] for r in h if r[0] > latest - 8 * DAY],
            "d": [[r[0], r[4] and round(r[4]), r[3], r[2], r[1], r[5]] for r in d],
            "s": [[r[0], r[1], r[2], r[3]] for r in s],
        }

    shutil.rmtree(out, ignore_errors=True)
    shutil.copytree(site_dir, out)
    stamp = str(int(time.time()))           # cache-buster so browsers never mix old and new app.js/style.css
    ip = os.path.join(out, "index.html")
    with open(ip) as f: html = f.read()
    with open(ip, "w") as f: f.write(html.replace("__V__", stamp))
    os.makedirs(os.path.join(out, "data", "items"), exist_ok=True)
    fields = ["id", "name", "quality", "cat", "ilvl", "mkt", "min", "listings", "qty", "ch24", "ch7",
              "sold24", "sold7", "gold24", "gold7", "rate7", "tsm_spd", "tsm_rate", "tsm_sale", "src", "spark"]
    with open(os.path.join(out, "data", "summary.json"), "w") as f:
        json.dump({"generated": int(time.time()), "latest": latest, "hours_collected": hours_collected,
                   "sales_hours_24": sales_hours_24, "sales_hours_7d": sales_hours_7d,
                   "house": meta.get("house", 113), "region": meta.get("region", "us"),
                   "tsm_region_asof": 1797190196, "fields": fields, "items": summary}, f, separators=(",", ":"))
    for k, v in shards.items():
        with open(os.path.join(out, "data", "items", f"{k}.json"), "w") as f:
            json.dump(v, f, separators=(",", ":"))
    src_dir = os.path.dirname(sources_path)
    curated = json.load(open(sources_path)).get("items", {}) if os.path.exists(sources_path) else {}
    pulled = {}
    for path in glob.glob(os.path.join(src_dir, "wowhead", "*.json")):
        d = json.load(open(path))
        pulled[str(d["item"])] = d
    zones_path = os.path.join(src_dir, "zones.json")
    zones = json.load(open(zones_path)) if os.path.exists(zones_path) else {}
    unav_path = os.path.join(src_dir, "unavailable.json")
    unavailable = json.load(open(unav_path)) if os.path.exists(unav_path) else {}
    with open(os.path.join(out, "data", "sources.json"), "w") as f:
        json.dump({"items": curated, "wowhead": pulled, "zones": zones, "unavailable": unavailable}, f, separators=(",", ":"))
    print(f"built {len(summary)} items; {hours_collected} hourly snapshots; latest "
          f"{dt.datetime.fromtimestamp(latest, dt.timezone.utc):%Y-%m-%d %H:%M} UTC")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    root = os.path.join(os.path.dirname(__file__), "..")
    ap.add_argument("--data", default="data")
    ap.add_argument("--seed", default=os.path.join(root, "seed"))
    ap.add_argument("--sources", default=os.path.join(root, "sources", "sources.json"))
    ap.add_argument("--site", default=os.path.join(root, "site"))
    ap.add_argument("--out", default="_site")
    a = ap.parse_args()
    build(a.data, a.seed, a.sources, a.site, a.out)
