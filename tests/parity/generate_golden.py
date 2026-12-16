#!/usr/bin/env python3
"""Record deterministic Golden Outputs from the UNMODIFIED original Python backend.

Creates:
  - tests/parity/fixtures/market_data.json  (deterministic historical prices, FX, NSE close, spot FX)
  - tests/parity/golden/*.json & *.csv      (exact outputs from unmodified app.py / portfolio.py / cash.py / market.py)
"""
from __future__ import annotations

import json
import math
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
GOLDEN_DIR = Path(__file__).resolve().parent / "golden"
GOLDEN_DIR.mkdir(parents=True, exist_ok=True)

# Use an isolated temporary SQLite DB so we never pollute the repo.
TMP_DIR = Path(tempfile.mkdtemp(prefix="track_parity_"))
os.environ["DATABASE_URL"] = f"sqlite:///{TMP_DIR / 'parity.db'}"
os.environ["SESSION_SECRET"] = "parity-test-secret-do-not-use-in-prod"
os.environ["QUOTE_PREFETCH_ACTIVE_SECONDS"] = "0"
os.environ["NSE_OFFICIAL_CLOSE"] = "1"

sys.path.insert(0, str(ROOT))

import market  # noqa: E402
import portfolio as engine  # noqa: E402
import cash as cash_engine  # noqa: E402
import storage  # noqa: E402
import app as fastapi_app  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

REF_DATE = date.today()
START_DATE = date(2022, 2, 1)


def gen_daily_series(
    start: date,
    end: date,
    base_val: float,
    drift_per_day: float,
    amp: float,
    phase: float,
    skip_weekends: bool = True,
) -> dict[str, float]:
    out: dict[str, float] = {}
    cur = start
    idx = 0
    while cur <= end:
        if (not skip_weekends) or cur.weekday() < 5:
            val = base_val + drift_per_day * idx + amp * math.sin(idx * 0.09 + phase)
            out[cur.isoformat()] = round(max(0.01, val), 6)
        cur += timedelta(days=1)
        idx += 1
    return out


def build_deterministic_market_data() -> dict:
    prices = {
        "ACME": gen_daily_series(START_DATE, REF_DATE, 118.0, 0.032, 8.5, 0.2),
        "EUTE.DE": gen_daily_series(START_DATE, REF_DATE, 84.0, 0.019, 5.2, 1.1),
        "INDSOFT.NS": gen_daily_series(START_DATE, REF_DATE, 1390.0, 0.21, 55.0, 2.0),
        "NORD-B.ST": gen_daily_series(START_DATE, REF_DATE, 198.0, 0.03, 9.0, 0.7),
        "0P0000TEST.BO": gen_daily_series(START_DATE, REF_DATE, 39.5, 0.008, 1.8, 1.5),
        "UKET.L": gen_daily_series(START_DATE, REF_DATE, 790.0, 0.075, 22.0, 2.7),
        "SAMETS": gen_daily_series(START_DATE, REF_DATE, 48.0, 0.01, 3.0, 0.4),
        "CLOSED.PA": gen_daily_series(START_DATE, REF_DATE, 28.0, 0.007, 2.0, 1.9),
        "OVRS": gen_daily_series(START_DATE, REF_DATE, 38.0, 0.005, 2.5, 2.3),
        "BTC-USD": gen_daily_series(START_DATE, REF_DATE, 45000.0, 15.0, 4200.0, 0.9, skip_weekends=False),
    }

    # Historical FX series (ccy -> SEK)
    fx_series = {
        "USD": gen_daily_series(START_DATE, REF_DATE, 9.60, 0.00012, 0.35, 0.3),
        "EUR": gen_daily_series(START_DATE, REF_DATE, 11.10, -0.00008, 0.28, 1.2),
        "INR": gen_daily_series(START_DATE, REF_DATE, 0.123, -0.00001, 0.005, 2.1),
        "GBX": gen_daily_series(START_DATE, REF_DATE, 0.132, -0.000004, 0.004, 0.8),
    }

    # Pick latest valid weekday <= REF_DATE - 1 for NSE official close overlay
    nse_day = REF_DATE - timedelta(days=1)
    while nse_day.weekday() >= 5:
        nse_day -= timedelta(days=1)

    nse_close = {
        "day": nse_day.isoformat(),
        "key": "nse:close:" + nse_day.strftime("%Y%m%d"),
        "values": {
            "INDSOFT": 1732.45,
        },
    }

    spot_fx = {
        "SEK": 1.0,
        "USD": 9.8125,
        "EUR": 10.945,
        "INR": 0.1052,
        "GBX": 0.1281,
    }

    return {
        "reference_date": REF_DATE.isoformat(),
        "start_date": START_DATE.isoformat(),
        "base_currency": "SEK",
        "fetched_at": datetime(REF_DATE.year, REF_DATE.month, REF_DATE.day, 6, 0, 0, tzinfo=timezone.utc).isoformat(),
        "prices": prices,
        "fx_series": fx_series,
        "nse_close": nse_close,
        "spot_fx": spot_fx,
    }


def strip_ids(rows: list[dict], id_key: str) -> list[dict]:
    return [{k: v for k, v in row.items() if k != id_key} for row in rows]


def main() -> None:
    storage.init_db()
    mdata = build_deterministic_market_data()
    (FIXTURES_DIR / "market_data.json").write_text(json.dumps(mdata, indent=2) + "\n", encoding="utf-8")

    fetched_dt = datetime.fromisoformat(mdata["fetched_at"])
    cache_rows = {}
    for ticker, series in mdata["prices"].items():
        cache_rows["price:" + ticker] = market._CacheRecord(START_DATE, REF_DATE, fetched_dt, series)
    for ccy, series in mdata["fx_series"].items():
        cache_rows[f"fx:{ccy}:SEK"] = market._CacheRecord(START_DATE, REF_DATE, fetched_dt, series)
    nse_day = date.fromisoformat(mdata["nse_close"]["day"])
    cache_rows[mdata["nse_close"]["key"]] = market._CacheRecord(
        nse_day, nse_day, fetched_dt, mdata["nse_close"]["values"]
    )
    market._write_cached(cache_rows)

    # Hard-block any accidental outbound HTTP calls during golden generation.
    def _no_network(*args, **kwargs):
        raise RuntimeError(f"Unexpected network call during deterministic golden capture: {args} {kwargs}")

    market._fetch_chart = _no_network
    market._fetch_fx_series = _no_network
    market._download_nse_bhavcopy = _no_network
    market._fetch_live_fx_rates = lambda currencies, base, preloaded_quotes=None: {
        c: mdata["spot_fx"][c] for c in currencies if c in mdata["spot_fx"]
    }

    trades_csv = (FIXTURES_DIR / "portfolio_trades.csv").read_text(encoding="utf-8-sig")
    cash_csv = (FIXTURES_DIR / "cash_txns.csv").read_text(encoding="utf-8-sig")

    # Prevent background warmers from touching network or threads
    fastapi_app.warm_dashboard_quotes = lambda *a, **kw: None
    market.warm_history_cache = lambda *a, **kw: None
    market.keep_providers_warm = lambda *a, **kw: None

    with TestClient(fastapi_app.app, base_url="http://testserver") as client:
        # Register & login
        r = client.post(
            "/api/register",
            json={"username": "parityuser", "password": "paritypassword123"},
            headers={"Origin": "http://testserver"},
        )
        assert r.status_code == 200, r.text

        # Import both CSVs via exact upload endpoints
        r = client.post(
            "/api/import",
            files={"file": ("portfolio_trades.csv", trades_csv.encode("utf-8"), "text/csv")},
            headers={"Origin": "http://testserver"},
        )
        assert r.status_code == 200, r.text

        r = client.post(
            "/api/cash/import",
            files={"file": ("cash_txns.csv", cash_csv.encode("utf-8"), "text/csv")},
            headers={"Origin": "http://testserver"},
        )
        assert r.status_code == 200, r.text

        def save_json(name: str, obj) -> None:
            (GOLDEN_DIR / name).write_text(json.dumps(obj, indent=2, sort_keys=True) + "\n", encoding="utf-8")

        # 1. /api/me?include_dashboard=true
        me_resp = client.get("/api/me?include_dashboard=true")
        assert me_resp.status_code == 200, me_resp.text
        save_json("me_with_dashboard.json", me_resp.json())

        # 2. /api/dashboard
        dash_resp = client.get("/api/dashboard")
        assert dash_resp.status_code == 200, dash_resp.text
        save_json("dashboard.json", dash_resp.json())

        # 3. /api/trades (strip random UUID trade_id for deterministic comparison)
        trades_resp = client.get("/api/trades")
        assert trades_resp.status_code == 200, trades_resp.text
        save_json("trades.json", {"rows": strip_ids(trades_resp.json()["rows"], "trade_id")})

        # 4. /api/cash/transactions (strip random UUID txn_id)
        cash_resp = client.get("/api/cash/transactions")
        assert cash_resp.status_code == 200, cash_resp.text
        save_json("cash_transactions.json", {"rows": strip_ids(cash_resp.json()["rows"], "txn_id")})

        # 5. /api/tax (base & trade, 2026 & full range)
        for label, qs in [
            ("tax_base_2026.json", f"start=2026-01-01&end={REF_DATE.isoformat()}&mode=base"),
            ("tax_trade_2026.json", f"start=2026-01-01&end={REF_DATE.isoformat()}&mode=trade"),
            ("tax_base_all.json", f"start=2022-01-01&end={REF_DATE.isoformat()}&mode=base"),
        ]:
            tr = client.get(f"/api/tax?{qs}")
            assert tr.status_code == 200, tr.text
            save_json(label, tr.json())

        # 5b. INR base-currency tax report (verifies unit_base_no_stt STT exclusion rule)
        df_trades = engine.read_trades(trades_csv)
        inr_tax = engine.realized_report(df_trades, "INR", "base", date(2022, 1, 1), REF_DATE)
        save_json("tax_inr_no_stt.json", inr_tax)

        # 6. /api/history across all 3 modes x 6 spans
        for mode in ("nav", "investments", "cash"):
            for span in ("1M", "3M", "6M", "1Y", "3Y", "MAX"):
                hr = client.get(f"/api/history?span={span}&mode={mode}")
                assert hr.status_code == 200, f"{mode}/{span}: {hr.text}"
                save_json(f"history_{mode}_{span}.json", hr.json())

        # 7. CSV exports
        exp_trades = client.get("/api/export/trades")
        assert exp_trades.status_code == 200
        (GOLDEN_DIR / "export_trades.csv").write_bytes(exp_trades.content)

        exp_cash = client.get("/api/export/cash")
        assert exp_cash.status_code == 200
        (GOLDEN_DIR / "export_cash.csv").write_bytes(exp_cash.content)

        exp_tax = client.get(f"/api/export/tax?start=2026-01-01&end={REF_DATE.isoformat()}&mode=base")
        assert exp_tax.status_code == 200
        (GOLDEN_DIR / "export_tax_base_2026.csv").write_bytes(exp_tax.content)

        # Save metadata
        save_json("meta.json", {
            "reference_date": REF_DATE.isoformat(),
            "base_currency": "SEK",
            "trades_count": len(df_trades),
            "cash_count": len(cash_engine.read_cash_txns(cash_csv)),
        })

    print(f"Golden outputs generated successfully in {GOLDEN_DIR} for reference_date={REF_DATE.isoformat()}")


if __name__ == "__main__":
    main()
