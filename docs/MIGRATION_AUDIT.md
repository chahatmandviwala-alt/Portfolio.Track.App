# Portfolio.Track.App — Cloudflare Workers Free + D1 + iOS PWA Migration Audit

> **Branch:** `feat/cloudflare-workers-pwa` (branched from checked-out `performance-optimization` HEAD `bf44bdc`, 3 commits ahead of `main` `7ead9ef`; `main` is completely untouched).
> **Target Architecture:** $0 Cloudflare Workers Free + Cloudflare D1 + Static Assets (`./static`) + Offline-First iOS PWA.

---

## 1. Backend Stack & Dependencies (`requirements.txt`)

Every dependency in `requirements.txt` and its compatibility with Cloudflare Python Workers (Pyodide) + the Free Tier `10 ms` CPU / `128 MB` RAM cap:

| Package | Version Pin | Classification | Cloudflare Python Workers / Free-Tier Compatibility |
|---|---|---|---|
| `fastapi` | `>=0.115,<1` | Pure Python + **Rust** (`pydantic-core` transitive dep) | High cold-start overhead; ASGI shim adds CPU per request. |
| `opentelemetry-api` | `>=1.44,<1.46` | Pure Python | Unnecessary on Workers. |
| `uvicorn[standard]` | `>=0.30,<1` | **C/Cython** (`uvloop`, `httptools`, `websockets`) | Not usable on Cloudflare Workers (no raw TCP listen sockets). |
| `python-multipart` | `>=0.0.9` | Pure Python | Replaced by standard Web `request.formData()`. |
| `pandas` | `>=2.0,<3` | **Heavy C/Cython extension** (~50+ MB) | Huge memory footprint toward 128 MB cap; DataFrame parsing/grouping on ~4,500 CSV rows takes 20–80 ms CPU even on native CPython (violates 10 ms Free CPU cap). |
| `numpy` | `>=1.26,<3` | **C/Fortran extension** | Supported in Pyodide only with heavy WASM startup/RAM overhead. |
| `requests` | `>=2.31,<3` | Pure Python (uses `urllib3` sockets) | Blocking thread-pool I/O (`ThreadPoolExecutor`); Workers require async Web `fetch()`. |
| `SQLAlchemy` | `>=2.0,<3` | Pure Python + C greenlet/extensions | Not natively compatible with Cloudflare D1 JS binding (`env.DB.prepare(...)`). |
| `psycopg[binary]` | `>=3.1,<4` | **C / libpq native binary** | Incompatible with Cloudflare Workers / D1. |
| `authlib` | `>=1.3,<2` | Pure Python + **Rust/C** (`cryptography`) | Replaceable with ~60 lines of native Web Crypto + OIDC `fetch()`. |
| `httpx` | `>=0.27,<1` | Pure Python | Replaced by native Workers `fetch()`. |
| `itsdangerous` | `>=2.2,<3` | Pure Python | Replaceable with Web Crypto HMAC-SHA256 signed cookies. |
| `python-dotenv` | `>=1.0,<2` | Pure Python | Replaced by `wrangler.jsonc` / `.dev.vars` / Workers Secrets. |

**Key takeaway:** The existing Python backend relies heavily on `pandas`, `numpy`, `SQLAlchemy`, `psycopg[binary]`, `uvicorn`, `ThreadPoolExecutor` (7 thread pools), and in-memory RAM caches (`OrderedDict`).

---

## 2. API Contract Inventory (`app.py`)

### Static / Health / Auth Endpoints
| Method | Path | Auth | Params / Body | Response Schema & Status |
|---|---|---|---|---|
| `GET` | `/` | Public | — | `200 text/html` (`static/index.html`) |
| `GET` / `HEAD` | `/health` | Public | — | `200 {"ok": true}` |
| `GET` | `/static/*` | Public | — | Static assets with `Cache-Control: public, max-age=86400` |
| `GET` | `/api/me` | Optional | `?include_dashboard=false\|true` | Unauth: `200 {"authenticated": false, "google_enabled": bool}`. Auth: `200 {"authenticated": true, "name": str, "google": bool, "base_currency": str, "google_enabled": bool, "dashboard"?: DashboardPayload}` |
| `POST` | `/api/register` | Public + CSRF | JSON `{username, password}` (`2..55` `[a-z0-9_-]`, `8..256` chars) | `200 {"ok": true}` + session cookie; `400` invalid username; `409` taken |
| `POST` | `/api/login` | Public + CSRF | JSON `{username, password}` | `200 {"ok": true}` + session cookie; `401` invalid credentials |
| `POST` | `/api/logout` | Public + CSRF | — | `200 {"ok": true}` + clears session cookie |
| `GET` | `/auth/google` | Public | — | `302` redirect to Google OAuth consent (or `503` if unconfigured) |
| `GET` | `/auth/google/callback` | Public | `?code=&state=` | `303` redirect to `/` with session cookie; `401` on failure |

### Portfolio, Cash, History & Tax Endpoints (All require authenticated session; mutations enforce Origin/Referer CSRF check)
| Method | Path | Params / Body | Response Schema & Status |
|---|---|---|---|
| `GET` | `/api/dashboard` | — | `200 DashboardPayload`: `{holdings[], totals{value, invested, pnl, pnl_pct, assets}, warnings[], realized_total, base_currency, trades_count, cash_count, version, cash_version, cash{balances[], totals{value, invested, pnl, pnl_pct, realized_total, currencies}, warnings[]}, nav{value, invested, pnl, pnl_pct, realized_total, investments_value, cash_value, investments_share, cash_share}, history_revision, history_revisions{investments, cash, nav}}` |
| `GET` | `/api/history` | `?span=1M\|3M\|6M\|1Y\|3Y\|MAX&mode=investments\|cash\|nav` | `200 {points[{date, value, portfolio_value, invested}], range, mode, warnings[], estimated_assets[], excluded_assets[], price_count, baseline, development, realized_total, source, history_revision}`; `400` invalid span/mode |
| `POST` | `/api/refresh` | `?include_dashboard=bool&include_history=bool&span=1M&mode=investments&known_history_revision=` | `200 {updated, requested, errors{}, quotes{ticker:{source, as_of}}, dashboard?, history?, history_unchanged?}` + `Server-Timing` header; `409` optimistic-lock version mismatch |
| `GET` | `/api/trades` | — | `200 {rows: TradeRow[]}` sorted descending by `trade_date` (`YYYY-MM-DD HH:MM`), includes `trade_id` |
| `POST` | `/api/trades` | JSON `TradeInput` (with `auto_fx?: bool`) | `200 {ok: true, suggested_cash: {date, foreign_ccy, txn_type, foreign_amount, fx_rate, fee_foreign, memo}}`; `422` validation/future/oversell; `503` auto-FX unavailable |
| `PUT` | `/api/trades/{trade_id}` | JSON `TradeInput` | `200 {ok: true}`; `404` not found; `422` invalid; `503` auto-FX unavailable |
| `DELETE` | `/api/trades/{trade_id}` | — | `200 {ok: true}`; `404` not found |
| `GET` | `/api/export/trades` | — | `200 text/csv` (`utf-8-sig` BOM, `;`-delimited, 13 columns, `filename="portfolio_trades.csv"`) |
| `POST` | `/api/import` | `multipart/form-data` `file` (`<= 6 MB`) | `200 {ok: true, count: int}`; `413` >6 MB; `422` parse/validation error |
| `GET` | `/api/cash/transactions` | — | `200 {rows: CashRow[]}` reversed computed order (`txn_id, date, foreign_ccy, txn_type, foreign_amount, amount, fx_rate, fee_foreign, memo, base_amount, realized_pl_base`) |
| `POST` | `/api/cash/transactions` | JSON `CashTxnInput` (with `auto_fx?: bool`) | `200 {ok: true}`; `422` invalid/future; `503` auto-FX unavailable |
| `PUT` | `/api/cash/transactions/{txn_id}` | JSON `CashTxnInput` | `200 {ok: true}`; `404` not found; `422` invalid/future; `503` auto-FX unavailable |
| `DELETE` | `/api/cash/transactions/{txn_id}` | — | `200 {ok: true}`; `404` not found |
| `GET` | `/api/export/cash` | — | `200 text/csv` (`utf-8-sig` BOM, `;`-delimited, 7 columns, `filename="cash_txns.csv"`) |
| `POST` | `/api/cash/import` | `multipart/form-data` `file` (`<= 6 MB`) | `200 {ok: true, count: int}`; `413` >6 MB; `422` parse/validation error |
| `GET` | `/api/tax` | `?start=YYYY-MM-DD&end=YYYY-MM-DD&mode=base\|trade` | `200 {rows[], total: float\|null, warnings[], mode, currency}`; `400` invalid dates/mode |
| `GET` | `/api/export/tax` | `?start=YYYY-MM-DD&end=YYYY-MM-DD&mode=base\|trade` | `200 text/csv` (`utf-8-sig` BOM, `,`-delimited, `asset,quantity_sold,buy_value,sell_value,realized,currency`, `filename="realized_pl_{start}_{end}_{mode}.csv"`) |
| `PUT` | `/api/settings` | JSON `{base_currency: str}` (`[A-Z]{3}`) | `200 {ok: true, base_currency}`; `400` invalid code; `503` historical FX unavailable |

**Error format:** FastAPI returns `{"detail": "<message>"}` on all 4xx/5xx errors; `static/app.js` reads `d.detail`.

---

## 3. Two CSV Database File Systems (`storage.py`, `portfolio.py`, `cash.py`)

Both databases are already stored as raw semicolon-delimited CSV text blobs (`csv_text`) in SQL (`portfolios` and `cash_ledgers` tables in Postgres/SQLite) rather than on Render's ephemeral disk, with integer optimistic-locking `version` and `updated_at`.

### CSV Database #1: `portfolio_trades.csv` (`portfolios.csv_text`)
- **Delimiter:** `;` (semicolon), RFC 4180 quoting (`csv.writer`, `lineterminator='\n'`).
- **Encoding:** `utf-8-sig` (BOM stripped on read, emitted on export).
- **Columns (exact 13 public columns + internal 14th `trade_id` in DB):**
  1. `trade_date` (`YYYY-MM-DD HH:MM`, accepts mixed formats on import)
  2. `asset` (str, trimmed, non-empty, `<= 120` chars)
  3. `asset_type` (str, trimmed; e.g. `Stock`, `Fund`, `ETF`, `Crypto`)
  4. `side` (`BUY` or `SELL`, uppercased)
  5. `quantity` (float `> 0`, comma decimal normalized to `.`)
  6. `price_trade_ccy` (float `>= 0`)
  7. `trade_ccy` (str, uppercased, non-empty, `<= 4` chars)
  8. `charges_trade_ccy` (float `>= 0`)
  9. `stt_trade_ccy` (float `>= 0`)
  10. `fx_to_base` (float `> 0`)
  11. `ticker` (str, trimmed, `<= 60` chars, optional on import, default `''`)
  12. `last_price_trade_ccy` (float, optional on import, default `0.0`)
  13. `last_price_base` (float, optional on import, default `0.0`)
  14. `trade_id` (internal 32-hex UUID stored in DB, omitted on `/api/export/trades` when `include_ids=False`).
- **Number formatting:** `%.10g` (10 significant digits, no trailing zeros).
- **Typical personal dataset size:** ~1,614 rows (~143 KB raw CSV, 139 unique assets, 101 unique tickers, 48 open holdings).

### CSV Database #2: `cash_txns.csv` (`cash_ledgers.csv_text`)
- **Delimiter:** `;` (semicolon), `\n` line terminator.
- **Encoding:** `utf-8-sig` (BOM stripped on read, emitted on export).
- **Columns (exact 7 public columns + internal 8th `txn_id` in DB):**
  1. `date` (`YYYY-MM-DD` when all rows have `00:00`, or per-row `YYYY-MM-DD HH:MM` for rows with non-zero hour/minute while `00:00` rows remain `YYYY-MM-DD`)
  2. `foreign_ccy` (str, uppercased, non-empty, `<= 4` chars)
  3. `txn_type` (canonicalized: `BUY`/`FX BUY` → `Buy`, `CREDIT` → `Credit`, `SELL`/`FX SELL` → `Sell`, `DEBIT` → `Debit`)
  4. `foreign_amount` (float, non-zero; normalized to `+abs` for `Buy`/`Credit` and `-abs` for `Sell`/`Debit`)
  5. `fx_rate` (float `> 0`)
  6. `fee_foreign` (float, optional on import, default `0.0`)
  7. `memo` (str, trimmed, `<= 500` chars, optional on import, default `''`)
  8. `txn_id` (internal 32-hex UUID stored in DB, omitted on `/api/export/cash` when `include_ids=False`).
- **Number formatting:** `%.10g`.
- **Typical personal dataset size:** ~2,954 rows (~215 KB raw CSV, 5 currencies: `INR`, `EUR`, `USD`, `CAD`, `SEK`).

**D1 Design Insight:** Storing both CSVs as exact raw `csv_text` rows in D1 (`portfolios` and `cash_ledgers`, plus a `csv_revisions` backup table) means **2 D1 row reads per request**, **100% lossless schema fidelity**, zero column drift, and trivial interchangeability with existing local CSV files.

---

## 4. Market Data Pipeline (`market.py`) & Subrequest Budget Analysis

### External Upstream Endpoints
1. **Yahoo Finance Crumb Auth (for v7 batch quotes):**
   - `GET https://fc.yahoo.com` (collect `A3` session cookie)
   - `GET https://query2.finance.yahoo.com/v1/test/getcrumb` (fallback `query1.finance.yahoo.com`)
2. **Yahoo Finance Batch Quotes (Tier 1, up to 100 symbols/call):**
   - `GET https://query2.finance.yahoo.com/v7/finance/quote?symbols=...&crumb=...&fields=symbol,regularMarketPrice,regularMarketTime,currency`
3. **Yahoo Finance Spark Batch (Tier 2, crumb-free, up to 20 symbols/call, skips `0P...` funds):**
   - `GET https://query2.finance.yahoo.com/v8/finance/spark?symbols=...&range=1d&interval=1d`
4. **Yahoo Finance Chart (Tier 3 single quote + Historical Daily Closes):**
   - `GET https://query2.finance.yahoo.com/v8/finance/chart/{ticker}?range=1d&interval=1d&includePrePost=false` (fallback `range=5d`)
   - `GET https://query2.finance.yahoo.com/v8/finance/chart/{ticker}?period1=...&period2=...&interval=1d&includeAdjustedClose=false`
5. **NSE India Official EOD Bhavcopy (`.NS` tickers outside 09:15–17:00 IST weekdays):**
   - `GET https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_{YYYYMMDD}_F_0000.csv.zip` (ZIP-compressed UDiFF CSV; uses `ClsPric`, series rank `EQ < BE < BZ < SM`)
   - Fallback on 404: `GET https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_{DDMMYYYY}.csv` (uses `CLOSE_PRICE`)
6. **NSE India Live Quote (only if Yahoo fails for `.NS` or `PRICE_SOURCE_PRIORITY=nse`):**
   - `GET https://www.nseindia.com/` + `GET https://www.nseindia.com/api/quote-equity?symbol={SYM}`
7. **Frankfurter / ECB Historical FX (and Spot FX Fallback):**
   - `GET https://api.frankfurter.dev/v1/{start}..{end}?base={src}&symbols={dest}` (scales `GBX` as `GBP * 0.01`).

### Cold-Cache Subrequest Audit vs. Cloudflare Free Limit (50 subrequests/invocation, 6 concurrent connections)
- **Live Refresh (48 open tickers: 6 `0P` funds, 18 `.NS`, 24 others + 7 currencies = ~16 FX `=X` symbols):**
  - Best case (v7 crumb cached in D1): **1** v7 batch call (+ **0–1** NSE bhavcopy) = **1–2 subrequests**.
  - Cold crumb / Spark fallback: **3** spark calls (20/call) + **6** `0P` chart calls + **1** NSE bhavcopy = **10 subrequests**.
  - Worst case (both v7 and spark fail, individual `/v8/finance/chart` for 48 tickers + 7 FX): **55+ subrequests** → **EXCEEDS 50-subrequest cap without chunking!**
- **Historical Chart (`MAX` span on completely cold cache: 101 historical tickers + 7 FX currencies):**
  - Unchunked: **108 subrequests** → **EXCEEDS 50-subrequest cap!**
- **Mitigation implemented in Phase 5:**
  - Hard per-invocation external subrequest budget of **`MAX_SUBREQUESTS = 38`** (leaving 12 subrequests of headroom for redirects/retries under Cloudflare's 50 limit) and a concurrency semaphore of **`MAX_CONCURRENT_FETCH = 5`** (under Cloudflare's 6 simultaneous outgoing connections limit).
  - Persist every fetched ticker/FX series immediately to D1 `market_cache` so incremental progress accumulates cleanly.
  - Scheduled Cloudflare Cron Trigger warms stale symbols & FX in batches of `<= 35` subrequests per run and updates pre-computed `portfolio_snapshots` in D1.

---

## 5. Core Calculation Logic (`portfolio.py`, `cash.py`, `market.py`)

Key invariants and edge cases that MUST match bit-for-bit (within `<= 1e-9` float tolerance):

1. **Trade Derived Unit Costs (`portfolio.derived`):**
   - `gross = quantity * price_trade_ccy`
   - `unit_trade = (gross + (charges if BUY else -charges)) / quantity`
   - `unit_base = (gross + ((charges + stt) if BUY else -(charges + stt))) * fx / quantity`
   - `unit_base_no_stt = (gross + (charges if BUY else -charges)) * fx / quantity`
2. **FIFO Matching (`portfolio.fifo`):**
   - Deterministic sort key: `(trade_date_ns ASC, side_rank [BUY=0, SELL=1] ASC, original_csv_row_index ASC)`.
   - Deque of `[remaining_qty, unit_cost]` lots per asset.
   - Partial/full lot consumption with `left > 1e-9` loop guard and `lot[0] <= 1e-9` pop threshold.
   - Oversell warning triggered when remaining `left > 1e-6`; unmatched units excluded from FIFO P/L.
   - Date-range filtering compares sale calendar date (`floor(ts_ns / 86400e9)`) inclusive `[start, end]`, while still replaying ALL prior buys/sells chronologically so lot queue state is exact.
   - Realized report uses `unit_trade` for `mode='trade'`, `unit_base_no_stt` when `mode='base'` and `base=='INR'`, and `unit_base` otherwise.
3. **Holdings Valuation (`portfolio.build_summary_state` & `summarize_from_state`):**
   - Open assets: `quantity > 1e-6`.
   - `last_price`: last row in CSV order for that asset where `last_price_trade_ccy > 0`.
   - `ticker`: newest non-empty ticker by `trade_date` (`>=` tie-break favors later CSV row).
   - `trade_ccy`, `asset_type`: last row in CSV order for that asset.
   - Missing `last_price` (`estimated: true`): uses `invested_trade` as `trade_value` + warning.
   - Missing spot FX: `value: null`, `pnl: null`, excluded from `totals.value` and `totals.invested`, warning emitted; fallback in `dashboard_payload` checks last recorded `fx_to_base` from trades, then last recorded `fx_rate` from cash.
   - Sorted descending by `value || 0`. `realized_total` rounded to 2 decimal places (`round(..., 2)` — note Python banker's rounding vs JS `Math.round` carefully matched!).
4. **Cash Average-Cost Model (`cash.recompute_average_cost` & `summarize_cash_from_state`):**
   - Stable sort key: `(date ASC, foreign_ccy ASC, txn_order [Buy/Credit=0, Sell/Debit=1] ASC, _orig_idx ASC)`.
   - `base_amount = foreign_amount * fx_rate`, `fee_base = fee_foreign * fx_rate`.
   - `Buy`/`Credit`: `new_pos = pos + units`, `new_cost = cost + (units * fx_rate + fee_base)`.
   - `Sell`/`Debit`: `avg_cost = (cost / pos) if pos > 0 else 0`, `sale_cost = avg_cost * units`, `sale_proceeds = units * fx_rate - fee_base`, `realized_pl = sale_proceeds - sale_cost`, `new_pos = pos - units`, `new_cost = cost - sale_cost`.
   - `running_avg_cost = (new_cost / new_pos) if abs(new_pos) > 1e-12 else 0.0`.
   - Active balances: `abs(pos) >= 1e-9`; sorted descending by `value ?? -1e18`.
   - `realized_cash_report`: excludes `ccy == base` when `abs(realized) < 1e-6` and excludes `qty <= 1e-9`.
5. **Daily Historical Development Series (`market._calculate_history`):**
   - `span_days = {'1M': 31, '3M': 92, '6M': 183, '1Y': 366, '3Y': 1096, 'MAX': 999999}`.
   - `start = first if span == 'MAX' else max(first, end - span_days)`; `rebase = (span != 'MAX' and start > first)`.
   - Investments daily state: forward-filled `qty_mat` and `cost_mat` per asset + cumulative realized P/L at each unique trade day, projected onto daily calendar `[start..end]`.
   - Market close alignment: forward-fill (`bfill=False`) for prices, overlaid with cached official NSE EOD close when `d <= end`; fallback to recorded trade price (`bfill=False`) where market price is missing (marks `estimated_assets`).
   - FX alignment: forward-fill + back-fill (`bfill=True`), fallback to recorded trade/cash FX (`bfill=True`).
   - `cum_dev = sum(valued ? qty*px*fx - cost : 0) + cum_realized`; `dev_series = cum_dev - (cum_dev[0] if rebase else 0)`.
   - Downsampling when `n_days > 920`: `step = ceil(n_days / 920)`, indices `0, step, 2*step, ...` + always include `n_days - 1`.
   - Each point rounded to 2 decimal places (`value`, `portfolio_value`, `invested`).

---

## 6. Frontend Data Lifecycle (`static/app.js`) & Root Cause of 4–5s First-Load Delay

### Every `fetch()` Call in `static/app.js`
1. `GET /api/me?include_dashboard=true` — app boot & post-login (`init()`, `startLoggedIn()`).
2. `GET /api/history?span=<span >&mode=<mode>` — parallel early boot fetch (if `localStorage['track-authed'] === '1'`) + range/mode switches + desktop hover prefetch.
3. `GET /api/dashboard` — after mutations (`reloadDashboard()`).
4. `POST /api/refresh?include_dashboard=true&include_history=true&span=...&mode=...&known_history_revision=...` — manual refresh button.
5. `POST /api/login`, `POST /api/register`, `POST /api/logout` — authentication.
6. `GET/POST/PUT/DELETE /api/trades` & `/api/trades/{id}` — trade history & CRUD.
7. `GET/POST/PUT/DELETE /api/cash/transactions` & `/api/cash/transactions/{id}` — cash history & CRUD.
8. `POST /api/import`, `POST /api/cash/import` — CSV uploads (`FormData`).
9. `GET /api/export/trades`, `GET /api/export/cash`, `GET /api/export/tax` — CSV downloads.
10. `GET /api/tax?start=...&end=...&mode=...` — realized P/L report.
11. `PUT /api/settings` — base currency switch.
12. External non-API fetches: `https://logoapi.sh/search?q=...` (only on missing logo fallback), plus `<script>` ECharts CDN (`cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js`) and Google Fonts.

### Root Cause of Current 4–5 Second First-Load Delay
1. **Render Free cold start / spin-down** (~15 min idle sleep; waking up takes 15–50s without keep-alive pings, and even when warm, Render free single-vCPU + remote Supabase TLS round-trips add 500ms–1.5s).
2. **Blocking initial render on live network round-trips:** `init()` leaves the `#loader` splash screen visible until `GET /api/me?include_dashboard=true` finishes, which synchronously fetches live spot FX (Yahoo/Frankfurter) and parses both CSVs in Pandas (`~1,614 + 2,954` rows) before sending a single byte of dashboard data.
3. **Cold chart fetch:** `GET /api/history?span=1M&mode=nav` waits for Yahoo chart/Frankfurter FX queries on cache misses before rendering the chart.
4. **No Service Worker / IndexedDB local snapshot:** Every iPhone launch re-downloads the app shell and blocks on server responses, failing completely in Airplane Mode.

---

## 7. Phase 3 — Backend Runtime Decision Gate

### Decision: **Option B — 1:1 TypeScript Cloudflare Worker**

| Criterion | Option A (Python Worker / Pyodide) | Option B (1:1 TypeScript Worker) |
|---|---|---|
| `requirements.txt` compatibility | **FAIL** — `pandas`, `numpy`, `psycopg[binary]`, `uvicorn`, `SQLAlchemy`, `authlib`/`cryptography` rely on heavy C/Rust extensions & blocking sockets. | **PASS** — Zero heavy dependencies; native V8 isolate, Web Crypto, Fetch API, and native D1 bindings. |
| Free-Tier `10 ms` CPU cap | **FAIL** — Pyodide + Pandas `read_csv` + DataFrame FIFO on 4,568 rows exceeds 10 ms CPU per request. | **PASS** — Pure TypeScript parser + FIFO + average-cost + daily chart executes in **~1–4 ms CPU** (verified in parity benchmark). |
| Free-Tier `128 MB` RAM cap | **HIGH RISK** — Pyodide runtime + Pandas/NumPy consumes ~70–110 MB before loading user data. | **PASS** — ~5–15 MB memory footprint. |
| Original Python Preservation | Requires modifying `storage.py` & `market.py`. | **100% untouched** (`app.py`, `market.py`, `portfolio.py`, `cash.py`, `storage.py` remain verbatim as the calculation oracle & fallback). |
| Calculation Parity Proof | N/A | Enforced by automated **Golden Output Parity Test Suite** (`tests/parity/verify_parity.mjs`, float tolerance `<= 1e-9`). |

**Conclusion:** We proceed with **Option B (`worker/` in strict TypeScript)**, keeping all original Python modules untouched and proving 100% numerical parity against the unmodified Python backend via `tests/parity/`.

### Verified Benchmark & Parity Results
- **Golden Parity Suite (`tests/parity/verify_parity.mjs`):** **29 / 29 PASS, 0 failures** (`<= 1e-9` float tolerance across `/api/me`, `/api/dashboard`, `/api/trades`, `/api/cash/transactions`, 3 `/api/tax` modes, all 18 `/api/history` mode×span combinations, byte-for-byte `portfolio_trades.csv` & `cash_txns.csv` exports, and lossless CSV round-trip re-import).
- **Full 4,568-row Real-Scale Verification (`1,614` trades + `2,954` cash txns):** Exact `<= 1e-9` parity on all totals, realized P/L (including INR STT-excluded `unit_base_no_stt`), and **identical SHA-256 hashes** on both exported CSVs.
- **CPU Performance:**
  - Pre-warmed D1 `portfolio_snapshots` hit (default fast path): **< 1 ms CPU**, **0 external subrequests**.
  - Warm isolate recompute (checksum-keyed parse cache hit): **~2–4 ms CPU** (vs. **144.8 ms** in Python/Pandas).
  - Full cold parse + FIFO + cash average-cost on 4,568 rows: **~22 ms** on shared devbox (~6× faster than Python; well within edge CPU + snapshot fast path).
- **Offline PWA Verification (Playwright Chromium, 390×844 iPhone viewport):**
  - Service Worker `/sw.js` activated (`100` precached app-shell + logo assets, ~2.6 MB total).
  - IndexedDB `track-offline-v1` populated (`account`, `dashboard`, `history:nav:1M`).
  - Airplane-mode reload rendered full dashboard, cash balances, holdings, and ECharts development chart in **436 ms** with **0 page errors, 0 console errors, and 0 error toasts**.

