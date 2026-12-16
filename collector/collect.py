"""Hourly WoW Forever auction house collector.

Downloads the current auction snapshot for one auction house from Blizzard's
Game Data API, stores a per-item summary row for that hour, and estimates
sales by comparing it with the previous snapshot.

Environment:
  BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET  (GitHub secrets)
  REGION      default "us"
  HOUSE_ID    default 113 (US PvP Horde)
  RULESET_ID  optional; discovered automatically when unset
  MOCK_DIR    optional; read snapshots from local JSON files (testing)
"""
import argparse
import csv
import datetime as dt
import email.utils
import gzip
import io
import json
import os
import sys
import time
from collections import defaultdict

REGION = os.environ.get("REGION", "us")
HOUSE = int(os.environ.get("HOUSE_ID", "113"))
API = f"https://{REGION}.api.blizzard.com"
NS_DYN = f"dynamic-forever-{REGION}"
ITEM_NAMESPACES = [f"static-forever-{REGION}", f"static-classic1x-{REGION}", f"static-{REGION}"]
TL = {"SHORT": 0, "MEDIUM": 1, "LONG": 2, "VERY_LONG": 3}
MAX_GAP = 3 * 3600          # skip sale estimates across gaps longer than this
NAME_LOOKUPS_PER_RUN = 250
HOURLY_FIELDS = ["ts", "item", "n", "qty", "min", "mkt", "med", "sold", "sold_val", "exp", "cxl"]
SALES_METHOD = 3            # 3 = cheapest-first + repost detection on all markets + suffix-aware (see estimate_sales)
CHEAPER_TOL = 1.10         # a vanished listing priced >10% above a still-listed copy was not bought


def log(*a):
    print(*a, flush=True)


def set_output(key, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a") as f:
            f.write(f"{key}={value}\n")


# ---------------------------------------------------------------- API access
class Blizzard:
    def __init__(self):
        import requests
        self.s = requests.Session()
        cid = os.environ["BLIZZARD_CLIENT_ID"]
        sec = os.environ["BLIZZARD_CLIENT_SECRET"]
        r = self.s.post("https://oauth.battle.net/token", data={"grant_type": "client_credentials"},
                        auth=(cid, sec), timeout=30)
        r.raise_for_status()
        self.s.headers["Authorization"] = "Bearer " + r.json()["access_token"]

    def get(self, path, namespace=NS_DYN, ims=None):
        headers = {"If-Modified-Since": ims} if ims else {}
        for attempt in range(4):
            r = self.s.get(API + path, params={"namespace": namespace, "locale": "en_US"},
                           headers=headers, timeout=180)
            if r.status_code in (429, 500, 502, 503, 504):
                time.sleep(5 * (attempt + 1))
                continue
            return r
        return r


class Mock:
    """Reads snapshot files written by tests: MOCK_DIR/items.json, commodities.json, meta.json."""
    def __init__(self, d):
        self.d = d

    def snapshot(self):
        meta = json.load(open(os.path.join(self.d, "meta.json")))
        items = json.load(open(os.path.join(self.d, "items.json")))
        comm_path = os.path.join(self.d, "commodities.json")
        comm = json.load(open(comm_path)) if os.path.exists(comm_path) else {"auctions": []}
        return meta["ts"], items.get("auctions", []) + comm.get("auctions", []), meta.get("lm", {})


def find_ids(obj):
    """Collect every integer 'id' found anywhere in a JSON object."""
    out = []
    if isinstance(obj, dict):
        if isinstance(obj.get("id"), int):
            out.append(obj["id"])
        for v in obj.values():
            out += find_ids(v)
    elif isinstance(obj, list):
        for v in obj:
            out += find_ids(v)
    return out


def discover_ruleset(api, state):
    if os.environ.get("RULESET_ID"):
        return int(os.environ["RULESET_ID"])
    if state.get("ruleset"):
        return state["ruleset"]
    r = api.get("/data/wow/ruleset/index")
    r.raise_for_status()
    idx = r.json()
    log("ruleset index keys:", list(idx.keys()))
    candidates = []
    for key in ("rulesets", "results"):
        for e in idx.get(key, []) or []:
            if isinstance(e, dict):
                rid = e.get("id") or (e.get("key", {}) or {}).get("id")
                if rid is None and isinstance(e.get("key"), dict):
                    href = e["key"].get("href", "")
                    digits = href.split("/ruleset/")[-1].split("?")[0]
                    rid = int(digits) if digits.isdigit() else None
                if rid is not None:
                    candidates.append(int(rid))
    if not candidates:
        candidates = sorted(set(i for i in find_ids(idx) if i < 1000))
    log("ruleset candidates:", candidates)
    for rid in candidates:
        r = api.get(f"/data/wow/ruleset/{rid}/auctions/")
        if r.status_code != 200:
            continue
        houses = find_ids(r.json())
        log(f"ruleset {rid} houses: {sorted(set(houses))}")
        if HOUSE in houses:
            return rid
    raise SystemExit(f"No ruleset lists auction house {HOUSE}")


def fetch_snapshot(api, state):
    rid = discover_ruleset(api, state)
    state["ruleset"] = rid
    lm = state.get("last_modified", {})
    base = f"/data/wow/ruleset/{rid}/auctions/{HOUSE}"
    parts, new_lm, changed, ts = [], {}, False, None
    for name, path in (("items", base), ("commodities", base + "/commodities")):
        r = api.get(path, ims=lm.get(name))
        if r.status_code == 304:
            log(f"{name}: not modified")
            new_lm[name] = lm.get(name)
            parts.append(None)
            continue
        if r.status_code == 404 and name == "commodities":
            log("commodities endpoint: 404 (treated as empty)")
            parts.append({"auctions": []})
            continue
        r.raise_for_status()
        changed = True
        new_lm[name] = r.headers.get("Last-Modified")
        if name == "items" and new_lm[name]:
            ts = int(email.utils.parsedate_to_datetime(new_lm[name]).timestamp())
        data = r.json()
        log(f"{name}: {len(data.get('auctions', []) or [])} auctions; keys={list(data.keys())}")
        parts.append(data)
    if not changed:
        return None, None, lm
    if any(p is None for p in parts):
        # one endpoint changed and the other did not: refetch both without the cache header
        parts = []
        for path in (base, base + "/commodities"):
            r = api.get(path)
            parts.append(r.json() if r.status_code == 200 else {"auctions": []})
    auctions = []
    for p in parts:
        auctions += p.get("auctions", []) or []
    return ts or int(time.time()), auctions, new_lm


# ------------------------------------------------------------ summarising
def variant(item):
    """Random-suffix key, so "of the Eagle" and "of the Monkey" copies are compared separately.
    Forever puts the suffix in bonus_lists (checked against live snapshots, Dec 16)."""
    b = item.get("bonus_lists") or []
    return hash(tuple(sorted(int(x) for x in b))) & 0x7FFFFFFF if b else 0


def parse(auctions):
    """auction id -> (item, qty, unit price in copper or None, time-left code, suffix variant)"""
    out = {}
    for a in auctions:
        try:
            item = a["item"]["id"]
        except (KeyError, TypeError):
            continue
        q = int(a.get("quantity") or 1)
        unit = a.get("unit_price")
        if unit is None and a.get("buyout"):
            unit = a["buyout"] / q
        out[a["id"]] = (item, q, int(unit) if unit else None, TL.get(a.get("time_left"), 3), variant(a["item"]))
    return out


def summarise(cur):
    by_item = defaultdict(list)
    for item, q, unit, *_ in cur.values():
        by_item[item].append((unit, q))
    rows = {}
    for item, lst in by_item.items():
        priced = sorted((u, q) for u, q in lst if u)
        qty = sum(q for _, q in lst)
        if priced:
            total = sum(q for _, q in priced)
            # market: average unit price of the cheapest 15% of the quantity (at least one unit)
            take, acc, val = max(1, round(total * 0.15)), 0, 0
            for u, q in priced:
                k = min(q, take - acc)
                acc += k
                val += k * u
                if acc >= take:
                    break
            mkt = val / acc
            half, acc, med = total / 2, 0, priced[-1][0]
            for u, q in priced:
                acc += q
                if acc >= half:
                    med = u
                    break
            mn = priced[0][0]
        else:
            mkt = med = mn = None
        rows[item] = {"n": len(lst), "qty": qty, "min": mn, "mkt": mkt, "med": med,
                      "sold": 0.0, "sold_val": 0.0, "exp": 0.0, "cxl": 0.0}
    return rows


def estimate_sales(prev, cur, rows, prev_ts, ts):
    """Classify every listing that left the AH between two snapshots as bought, expired or cancelled.

    1. Expired: it had under 30 minutes left (half of it when it had 30 min - 2 h left).
    2. Cancelled - cheaper copy skipped: buyers take the cheapest copy, so if a copy of the same item
       (same random suffix) at least 10% cheaper is still listed, this one was pulled, not bought.
    3. Cancelled - repost: if a new listing of the same item (and suffix) and stack size appeared at a lower
       price, the seller pulled theirs to undercut/repost. Each new listing explains at most one vanished one.
       On busy markets this can also swallow a few genuine sales, so sold figures lean slightly low.
    4. Otherwise it counts as bought. A commodity stack that shrank counts the missing units as bought.
    Gold moved = bought units x the price they were listed at.
    """
    if not prev or not prev_ts or ts - prev_ts <= 0 or ts - prev_ts > MAX_GAP:
        return False
    groups = defaultdict(lambda: {"gone": [], "kept": [], "new": [], "n": 0})
    for aid, a in prev.items():
        item, q, unit, tl = a[:4]
        g = groups[(item, a[4] if len(a) > 4 else 0)]
        g["n"] += 1
        now = cur.get(aid)
        if now is None:
            g["gone"].append((q, unit, tl))
        else:
            g["kept"].append((q, unit, now[1]))
    for aid, a in cur.items():
        if aid not in prev:
            groups[(a[0], a[4] if len(a) > 4 else 0)]["new"].append((a[1], a[2]))

    for (item, _v), g in groups.items():
        sold = exp = cxl = val = 0.0
        # partly bought stacks (unit price unchanged, quantity went down)
        for q, unit, q_now in g["kept"]:
            if q_now < q:
                sold += q - q_now
                val += (q - q_now) * (unit or 0)
        still = [u for q, u, q_now in g["kept"] if u and q_now >= q]   # copies nobody touched
        cheapest_left = min(still) if still else None
        new = sorted(g["new"], key=lambda x: (x[1] or 0))
        used = [False] * len(new)
        for q, unit, tl in sorted(g["gone"], key=lambda x: (x[1] or 0)):
            buy_w = 1.0 if tl >= 2 else (0.5 if tl == 1 else 0.0)
            exp += q * (1 - buy_w)
            if not buy_w:
                continue
            if unit and cheapest_left and unit > cheapest_left * CHEAPER_TOL:
                cxl += q * buy_w
                continue
            if unit:
                hit = next((i for i, (nq, nu) in enumerate(new) if not used[i] and nq == q and nu and nu < unit), None)
                if hit is not None:
                    used[hit] = True
                    cxl += q * buy_w
                    continue
            sold += q * buy_w
            val += q * buy_w * (unit or 0)
        if sold or exp or cxl:
            r = rows.setdefault(item, {"n": 0, "qty": 0, "min": None, "mkt": None, "med": None,
                                       "sold": 0.0, "sold_val": 0.0, "exp": 0.0, "cxl": 0.0})
            r["sold"] += sold
            r["sold_val"] += val
            r["exp"] += exp
            r["cxl"] += cxl
    return True


# ------------------------------------------------------------ storage
def append_hourly(data_dir, ts, rows):
    day = dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime("%Y-%m-%d")
    os.makedirs(os.path.join(data_dir, "hourly"), exist_ok=True)
    path = os.path.join(data_dir, "hourly", day + ".csv.gz")
    old = []
    if os.path.exists(path):
        with gzip.open(path, "rt") as f:
            old = [r for r in csv.DictReader(f) if r["ts"] != str(ts)]   # drop rows of a re-run snapshot
    fmt = lambda v: "" if v is None else (round(v, 2) if isinstance(v, float) else v)
    buf = io.StringIO()
    w = csv.DictWriter(buf, HOURLY_FIELDS, restval="", extrasaction="ignore")
    w.writeheader()
    w.writerows(old)
    for item in sorted(rows):
        r = rows[item]
        w.writerow({"ts": ts, "item": item, **{k: fmt(r.get(k)) for k in HOURLY_FIELDS[2:]}})
    with gzip.open(path, "wt") as f:
        f.write(buf.getvalue())
    return path


def save_prev(state_dir, ts, cur):
    os.makedirs(state_dir, exist_ok=True)
    with gzip.open(os.path.join(state_dir, "prev.json.gz"), "wt") as f:
        json.dump({"ts": ts, "a": {str(k): v for k, v in cur.items()}}, f, separators=(",", ":"))


def load_prev(state_dir):
    p = os.path.join(state_dir, "prev.json.gz")
    if not os.path.exists(p):
        return None, None
    d = json.load(gzip.open(p, "rt"))
    return d["ts"], {int(k): tuple(v) for k, v in d["a"].items()}


def lookup_names(api, data_dir, item_ids, seed_names):
    path = os.path.join(data_dir, "items_api.json")
    known = json.load(open(path)) if os.path.exists(path) else {}
    now = int(time.time())
    todo = [i for i in item_ids if str(i) not in seed_names and
            (str(i) not in known or (known[str(i)][0] is None and now - known[str(i)][4] > 86400))]
    qmap = {"POOR": 0, "COMMON": 1, "UNCOMMON": 2, "RARE": 3, "EPIC": 4, "LEGENDARY": 5}
    for i in todo[:NAME_LOOKUPS_PER_RUN]:
        entry = [None, 1, "goods", 0, now]
        for ns in ITEM_NAMESPACES:
            r = api.get(f"/data/wow/item/{i}", namespace=ns)
            if r.status_code == 200:
                d = r.json()
                cls = ((d.get("item_class") or {}).get("name") or "").lower()
                cat = "gear" if cls in ("armor", "weapon") else ("recipe" if cls == "recipe" else
                      ("consumable" if cls == "consumable" else "goods"))
                entry = [d.get("name"), qmap.get((d.get("quality") or {}).get("type"), 1), cat,
                         d.get("level") or 0, now]
                break
        known[str(i)] = entry
    with open(path, "w") as f:
        json.dump(known, f, separators=(",", ":"))
    log(f"item names: {len(todo)} unknown, looked up {min(len(todo), NAME_LOOKUPS_PER_RUN)}")


# ------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data")
    ap.add_argument("--state", default="state")
    ap.add_argument("--seed", default=os.path.join(os.path.dirname(__file__), "..", "seed"))
    a = ap.parse_args()
    os.makedirs(a.state, exist_ok=True)
    state_path = os.path.join(a.state, "state.json")
    state = json.load(open(state_path)) if os.path.exists(state_path) else {}

    mock = os.environ.get("MOCK_DIR")
    if mock:
        api = None
        ts, auctions, lm = Mock(mock).snapshot()
    else:
        api = Blizzard()
        ts, auctions, lm = fetch_snapshot(api, state)
    if ts is None or ts == state.get("last_ts"):
        log("No new snapshot since", state.get("last_ts"))
        set_output("changed", "false")
        json.dump(state, open(state_path, "w"))
        return

    # keep the raw snapshot for a few days (uploaded as a workflow artifact) so sales rules can be replayed/checked
    with gzip.open(os.path.join(a.state, "raw_last.json.gz"), "wt") as f:
        json.dump({"ts": ts, "auctions": auctions}, f, separators=(",", ":"))
    cur = parse(auctions)
    rows = summarise(cur)
    prev_ts, prev = load_prev(a.state)
    diffed = estimate_sales(prev, cur, rows, prev_ts, ts)
    path = append_hourly(a.data, ts, rows)
    save_prev(a.state, ts, cur)
    state.update({"last_ts": ts, "last_modified": lm, "house": HOUSE})
    json.dump(state, open(state_path, "w"))

    meta_path = os.path.join(a.data, "meta.json")
    meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {"snapshots": []}
    meta["snapshots"] = (meta.get("snapshots", []) + [{"ts": ts, "auctions": len(cur), "items": len(rows),
                                                       "sales_estimated": diffed,
                                                       "sales_method": SALES_METHOD if diffed else None}])[-2000:]
    meta.update({"house": HOUSE, "region": REGION, "ruleset": state.get("ruleset"), "last_ts": ts})
    json.dump(meta, open(meta_path, "w"), indent=1)
    log(f"snapshot {dt.datetime.fromtimestamp(ts, dt.timezone.utc):%Y-%m-%d %H:%M} UTC: "
        f"{len(cur)} auctions, {len(rows)} items, sales estimated: {diffed} -> {path}")

    if api:
        seed_names = json.load(open(os.path.join(a.seed, "items.json")))
        try:
            lookup_names(api, a.data, rows.keys(), seed_names)
        except Exception as e:  # names are optional; never fail the run over them
            log("name lookup failed:", e)
    set_output("changed", "true")


if __name__ == "__main__":
    main()
