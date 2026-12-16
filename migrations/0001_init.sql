-- Portfolio.Track.App — Cloudflare D1 Schema (Migration 0001)
-- Preserves both existing CSV databases (portfolio_trades.csv & cash_txns.csv)
-- losslessly with indexed query paths and minimal row reads/writes for D1 Free Tier.

-- 1. User accounts (local PBKDF2-SHA256 or Google OAuth)
CREATE TABLE IF NOT EXISTS users (
  key TEXT PRIMARY KEY,
  password_salt TEXT,
  password_hash TEXT,
  name TEXT NOT NULL DEFAULT 'Investor',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 2. Primary trades CSV database (exact portfolio_trades.csv + internal trade_id)
CREATE TABLE IF NOT EXISTS portfolios (
  user_key TEXT PRIMARY KEY,
  csv_text TEXT NOT NULL DEFAULT '',
  base_currency TEXT NOT NULL DEFAULT 'SEK',
  version INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3. Cash ledger CSV database (exact cash_txns.csv + internal txn_id)
CREATE TABLE IF NOT EXISTS cash_ledgers (
  user_key TEXT PRIMARY KEY,
  csv_text TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 4. Bounded revision history / backup snapshots for both CSV files
CREATE TABLE IF NOT EXISTS csv_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_key TEXT NOT NULL,
  file_key TEXT NOT NULL, -- 'portfolio_trades' | 'cash_txns'
  version INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  csv_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_csv_revisions_user_file
  ON csv_revisions (user_key, file_key, version DESC);

-- 5. Shared market data cache (historical daily closes, FX series, NSE EOD close, spot FX, Yahoo crumb)
CREATE TABLE IF NOT EXISTS market_cache (
  cache_key TEXT PRIMARY KEY,
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  csv_text TEXT NOT NULL DEFAULT '{}',
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_market_cache_fetched_at
  ON market_cache (fetched_at ASC);

-- 6. Pre-computed fast-path API JSON snapshots (dashboard + history spans)
-- Invalidated automatically when either CSV checksum or base_currency changes.
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  user_key TEXT NOT NULL,
  snapshot_key TEXT NOT NULL, -- e.g. 'dashboard', 'history:nav:1M', etc.
  csv_checksum TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  computed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_key, snapshot_key)
);
CREATE INDEX IF NOT EXISTS idx_portfolio_snapshots_user
  ON portfolio_snapshots (user_key);
