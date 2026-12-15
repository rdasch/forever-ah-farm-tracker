"""Save a Wowhead drop pull (compact rows from the browser) as sources/wowhead/<item>.json.
Usage: python3 tools/save_pull.py <item_id> <rows.json>   rows: [[id,name,min,max,cls,[zones],count,outof,classic,stack],...]"""
import datetime as dt, json, os, sys
root = os.path.join(os.path.dirname(__file__), "..")
item, rows_path = int(sys.argv[1]), sys.argv[2]
rows = json.load(open(rows_path))
zones = json.load(open(os.path.join(root, "sources", "zones.json")))
def zone(zid):
    n = zones.get(str(zid))
    return {"id": zid, "name": n[0] if n else f"Zone {zid}", "kind": n[1] if n else "?"}
out = {"item": item, "pulled": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
       "url": f"https://www.wowhead.com/forever/item={item}",
       "droppers": [{"id": r[0], "name": r[1], "min": r[2] if r[2] and r[2] < 9000 else None,
                     "max": r[3] if r[3] and r[3] < 9000 else None, "cls": r[4], "zones": [zone(x) for x in r[5]],
                     "count": r[6], "outof": r[7], "classic": r[8], "stack": r[9]} for r in rows]}
path = os.path.join(root, "sources", "wowhead", f"{item}.json")
json.dump(out, open(path, "w"), separators=(",", ":"))
unknown = sorted({z["id"] for d in out["droppers"] for z in d["zones"] if z["kind"] == "?"})
print(f"saved {path}: {len(rows)} droppers; unknown zones: {unknown}")
