# Forever AH Farm Tracker

Hourly price, volume and sales tracker for the **WoW Forever US PvP Horde auction house**, with farm sources for each item.

- **Collector** (`collector/collect.py`): every hour, GitHub Actions downloads the auction house snapshot from Blizzard's Game Data API (`dynamic-forever-us`, ruleset auctions, house 113), stores a per-item summary, and estimates sales by comparing it with the previous snapshot.
- **Data** lives on the `data` branch: `hourly/` (last 10 days, one row per item per snapshot) and `daily/` (older days rolled up).
- **Dashboard** (`site/`, built by `build/build_site.py`) is published to GitHub Pages: top gainers and losers (24h / 7d), most sold, most gold moved, highest sale rate, high-priced items, farmable movers, and an item page with price and sales history plus where to farm it.
- **Seeds** (`seed/`): item names, and TSM snapshots from Dec 8–13, 2026 so 7-day changes work before a week of hourly data exists.
- **Sources** (`sources/sources.json`): curated drop sources (Wowhead Forever/Classic drop counts and guides).

## Drop data requests
On any item page, **Request drop data** opens a pre-filled GitHub issue titled `Drop data: <item> (<id>)`.
Ask Claude to "pull the drop requests": it opens each requested item's Wowhead Forever page in the browser
(one page load per item, normal browsing pace), saves the "Dropped by" list to `sources/wowhead/<id>.json`
with `tools/save_pull.py`, and the commit closes the issue. `sources/zones.json` maps zone IDs to names and
dungeon/raid type; `sources/unavailable.json` marks NPCs that aren't spawned (e.g. Ahn'Qiraj war event).

## How sales are estimated
An auction that disappears with 2+ hours left was bought (or cancelled); with under 30 minutes left it expired; 30m–2h counts half. Commodity listings whose quantity drops count the difference as sold. Gaps over 3 hours are skipped. Cancellations can't be told apart from purchases, so treat "sold" as an upper estimate.

## Setup
1. Repository secrets: `BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET` (Settings → Secrets and variables → Actions).
2. Settings → Actions → General → Workflow permissions: **Read and write**.
3. Settings → Pages → Source: **GitHub Actions**.
4. Run the workflow once from the Actions tab (**Collect auction house → Run workflow**).

Auction data comes from the Blizzard Battle.net API and is subject to the Blizzard Developer API Terms of Use.
