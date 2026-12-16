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
HOURLY = ["ts", "item", "n", "qty", "min", "mkt", "med", "sold", "sold_val", "exp", "cxl"]
DAILY = ["day", "item", "n", "qty", "min", "mkt", "sold", "sold_val", "exp", "cxl", "hours"]   # hours = sales-tracked hours
SALES_METHOD = 2      # only hours estimated with the current sales rules count toward sales figures
MIN_SALES_HOURS = 6   # need at least this many tracked hours in a window before showing per-day sales


def num(v):
    if v in ("", None):
        return None
    f = float(v)
    return int(f) if f.is_integer() else f


def read_csv_gz(path):
    with gzip.open(path, "rt") as f:
        return list(csv.DictReader(f))


def rollup(data_dir, sales_ts):
    """Move hourly files older than KEEP_HOURLY_DAYS into data/daily/YYYY-MM.csv.gz."""
    cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=KEEP_HOURLY_DAYS)).strftime("%Y-%m-%d")
    for path in sorted(glob.glob(os.path.join(data_dir, "hourly", "*.csv.gz"))):
        day = os.path.basename(path)[:10]
        if day >= cutoff:
            continue
        agg = defaultdict(lambda: {"n": [], "qty": [], "min": [], "mkt": [], "sold": 0.0, "sold_val": 0.0, "exp": 0.0, "cxl": 0.0, "hours": set()})
        for r in read_csv_gz(path):
            a = agg[int(r["item"])]
            for k in ("n", "qty", "min", "mkt"):
                v = num(r[k])
                if v is not None:
                    a[k].append(v)
            if int(r["ts"]) in sales_ts:
                a["hours"].add(r["ts"])
                for k in ("sold", "sold_val", "exp", "cxl"):
                    a[k] += num(r.get(k)) or 0
        os.makedirs(os.path.join(data_dir, "daily"), exist_ok=True)
        mpath = os.path.join(data_dir, "daily", day[:7] + ".csv.gz")
        rows = [r for r in read_csv_gz(mpath) if r["day"] != day] if os.path.exists(mpath) else []
        for item, a in agg.items():
            avg = lambda l: round(sum(l) / len(l), 2) if l else ""
            rows.append({"day": day, "item": item, "n": avg(a["n"]), "qty": avg(a["qty"]),
                         "min": min(a["min"]) if a["min"] else "", "mkt": avg(a["mkt"]),
                         "sold": round(a["sold"], 2), "sold_val": round(a["sold_val"]), "exp": round(a["exp"], 2),
                         "cxl": round(a["cxl"], 2), "hours": len(a["hours"])})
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
            hourly[int(r["item"])].append([int(r["ts"])] + [num(r.get(k)) for k in HOURLY[2:]])
    daily = defaultdict(list)
    for path in sorted(glob.glob(os.path.join(data_dir, "daily", "*.csv.gz"))):
        for r in read_csv_gz(path):
            daily[int(r["item"])].append([r["day"]] + [num(r.get(k)) for k in DAILY[2:]])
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
    bins = [[] for _ in range(buckets)]
    for ts, v in sorted(points):
        if v is None or ts < start - 12 * 3600:
            continue
        bins[min(buckets - 1, max(0, int((ts - start) / (7 * DAY / buckets))))].append(v)
    vals = [median(b) for b in bins]          # median per 6 hours, so one odd snapshot can't spike the line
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


def median(vals):
    v = sorted(x for x in vals if x is not None)
    if not v:
        return None
    m = len(v) // 2
    return v[m] if len(v) % 2 else (v[m - 1] + v[m]) / 2


def pct(now, then):
    if not now or not then:
        return None
    return round((now - then) / then * 100, 1)


def sales_window(h, d, sales_ts, since, until):
    """Sales totals for (since, until] using only hours tracked with the current rules."""
    rows = [r for r in h if since < r[0] <= until and r[0] in sales_ts]
    t = {"sold": sum(r[6] or 0 for r in rows), "val": sum(r[7] or 0 for r in rows),
         "exp": sum(r[8] or 0 for r in rows), "cxl": sum(r[9] or 0 for r in rows)}
    for r in d:                                   # rolled-up days (older than the hourly files)
        ts = int(dt.datetime.strptime(r[0], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp()) + DAY // 2
        if since < ts <= until:
            t["sold"] += r[5] or 0; t["val"] += r[6] or 0; t["exp"] += r[7] or 0; t["cxl"] += r[8] or 0
    return t


def build(data_dir, seed_dir, sources_path, site_dir, out):
    meta_path = os.path.join(data_dir, "meta.json")
    meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {}
    sales_ts = {s["ts"] for s in meta.get("snapshots", []) if s.get("sales_method") == SALES_METHOD}
    rollup(data_dir, sales_ts)
    hourly, daily, seed, region, names = load(data_dir, seed_dir)
    all_ts = sorted({r[0] for rows in hourly.values() for r in rows})
    latest = all_ts[-1] if all_ts else int(time.time())
    hours_collected = len(all_ts)
    # tracked hours per window (incl. rolled-up days)
    day_hours = defaultdict(int)
    for path in sorted(glob.glob(os.path.join(data_dir, "daily", "*.csv.gz"))):
        for r in read_csv_gz(path):
            day_hours[r["day"]] = max(day_hours[r["day"]], int(num(r["hours"]) or 0))
    def tracked(since):
        n = sum(1 for t in sales_ts if since < t <= latest and t in set(all_ts))
        n += sum(hrs for day, hrs in day_hours.items()
                 if since < dt.datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp() + DAY // 2 <= latest)
        return n
    hours24, hours7 = tracked(latest - DAY), tracked(latest - 7 * DAY)
    sales_since = min(sales_ts) if sales_ts else None

    def per_day(t, hours):
        if hours < MIN_SALES_HOURS:
            return None, None, None, None
        k = 24 / hours
        asp = t["val"] / t["sold"] if t["sold"] else None
        rate = round(t["sold"] / (t["sold"] + t["exp"]) * 100, 1) if t["sold"] + t["exp"] >= 3 else None
        return round(t["sold"] * k, 2), round(t["val"] * k), asp and round(asp), rate

    items = sorted(set(hourly) | set(seed) | set(region))
    summary = []
    shards = defaultdict(dict)
    for item in items:
        h = sorted(hourly.get(item, []))
        d = daily.get(item, [])
        s = sorted(seed.get(item, []))
        cur = h[-1] if h and h[-1][0] == latest else None
        if cur:
            recent = [r for r in h if r[0] > latest - 4 * 3600][-3:]          # last 3 hourly snapshots
            mkt = median(r[4] for r in recent)
            n = round(sum(r[1] or 0 for r in recent) / len(recent), 1)
            snap, mn, qty = cur[4], cur[3], cur[2]
            src = "live"
        else:
            mkt = snap = mn = n = qty = None
            src = "none"
        # "was" prices: medians around 24h / 7d ago, so a single odd snapshot can't fake a big move
        was24 = median(r[4] for r in h if abs(r[0] - (latest - DAY)) <= 3 * 3600)
        tgt7 = latest - 7 * DAY
        was7 = median(r[4] for r in h if abs(r[0] - tgt7) <= 12 * 3600)
        if was7 is None:
            was7 = median(r[4] for r in d if abs(int(dt.datetime.strptime(r[0], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp()) + DAY // 2 - tgt7) <= DAY)
        if was7 is None:
            was7 = median(r[1] for r in s if abs(r[0] - tgt7) <= 2 * DAY)
        n24 = len([r for r in h if abs(r[0] - (latest - DAY)) <= 3 * 3600])
        w24 = sales_window(h, d, sales_ts, latest - DAY, latest)
        w7 = sales_window(h, d, sales_ts, latest - 7 * DAY, latest)
        spd24, gpd24, asp24, rate24 = per_day(w24, hours24)
        spd7, gpd7, asp7, rate7 = per_day(w7, hours7)
        reg = region.get(item, [None, None, None, None])
        nm = names.get(item, [None, 1, "goods", 0])
        if mkt is None and not w7["sold"]:
            continue
        summary.append([item, nm[0] or f"Item {item}", nm[1], nm[2], nm[3],
                        mkt and round(mkt), snap and round(snap), mn, n, qty,
                        was24 and round(was24) if n24 >= 2 else None, was7 and round(was7),
                        pct(mkt, was24) if n24 >= 2 else None, pct(mkt, was7),
                        spd24, spd7, gpd24, gpd7, asp24, asp7, rate24, rate7,
                        round(w24["sold"], 1), round(w7["sold"], 1), round(w7["cxl"], 1),
                        reg[0], reg[1], reg[2], src,
                        spark([(r[0], r[1]) for r in s] + [(r[0], r[4]) for r in h], latest) if mkt else None])
        shards[item % SHARDS][item] = {
            "h": [[r[0], r[4] and round(r[4]), r[3], r[2], r[1], r[6] if r[0] in sales_ts else None]
                  for r in h if r[0] > latest - 8 * DAY],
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
    fields = ["id", "name", "quality", "cat", "ilvl", "mkt", "snap", "min", "listings", "qty", "was24", "was7", "ch24", "ch7",
              "spd24", "spd7", "gpd24", "gpd7", "asp24", "asp7", "rate24", "rate7", "units24", "units7", "cxl7",
              "tsm_spd", "tsm_rate", "tsm_sale", "src", "spark"]
    with open(os.path.join(out, "data", "summary.json"), "w") as f:
        json.dump({"generated": int(time.time()), "latest": latest, "hours_collected": hours_collected,
                   "sales_hours_24": hours24, "sales_hours_7d": hours7, "sales_since": sales_since,
                   "min_sales_hours": MIN_SALES_HOURS,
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
