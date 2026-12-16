/**
 * Cloudflare D1 storage adapter preserving both CSV database systems
 * (`portfolio_trades.csv` and `cash_txns.csv`) losslessly, plus indexed
 * `market_cache` and pre-computed `portfolio_snapshots`.
 */

import { sha256Hex } from './csv';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  APP_ENV?: string;
  SESSION_SECRET?: string;
  PUBLIC_BASE_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  PRICE_SOURCE_PRIORITY?: string;
  NSE_OFFICIAL_CLOSE?: string;
  HISTORICAL_REFRESH_HOURS?: string;
  FX_REFRESH_HOURS?: string;
  QUOTE_CACHE_SECONDS?: string;
  SPOT_FX_CACHE_SECONDS?: string;
  TEST_MODE?: string;
}

export interface UserRecord {
  key: string;
  password_salt: string | null;
  password_hash: string | null;
  name: string;
}

export interface PortfolioRecord {
  user_key: string;
  csv_text: string;
  base_currency: string;
  version: number;
  checksum: string;
  updated_at: string;
}

export interface CashLedgerRecord {
  user_key: string;
  csv_text: string;
  version: number;
  checksum: string;
  updated_at: string;
}

export interface MarketCacheRow {
  cache_key: string;
  start_date: string;
  end_date: string;
  csv_text: string;
  fetched_at: string;
}

export interface SnapshotRow {
  user_key: string;
  snapshot_key: string;
  csv_checksum: string;
  payload_json: string;
  computed_at: string;
}

export async function getUser(db: D1Database, key: string): Promise<UserRecord | null> {
  return db
    .prepare('SELECT key, password_salt, password_hash, name FROM users WHERE key = ?')
    .bind(key)
    .first<UserRecord>();
}

export async function createUser(
  db: D1Database,
  key: string,
  name: string,
  passwordSalt: string | null = null,
  passwordHash: string | null = null,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      'INSERT INTO users (key, password_salt, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(key, passwordSalt, passwordHash, name, now)
    .run();
}

export async function getOrCreatePortfolio(
  db: D1Database,
  userKey: string,
): Promise<PortfolioRecord> {
  let row = await db
    .prepare(
      'SELECT user_key, csv_text, base_currency, version, checksum, updated_at FROM portfolios WHERE user_key = ?',
    )
    .bind(userKey)
    .first<PortfolioRecord>();
  if (!row) {
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT OR IGNORE INTO portfolios (user_key, csv_text, base_currency, version, checksum, updated_at) VALUES (?, '', 'SEK', 0, '', ?)",
      )
      .bind(userKey, now)
      .run();
    row = (await db
      .prepare(
        'SELECT user_key, csv_text, base_currency, version, checksum, updated_at FROM portfolios WHERE user_key = ?',
      )
      .bind(userKey)
      .first<PortfolioRecord>())!;
  }
  return row;
}

export async function getOrCreateCashLedger(
  db: D1Database,
  userKey: string,
): Promise<CashLedgerRecord> {
  let row = await db
    .prepare(
      'SELECT user_key, csv_text, version, checksum, updated_at FROM cash_ledgers WHERE user_key = ?',
    )
    .bind(userKey)
    .first<CashLedgerRecord>();
  if (!row) {
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT OR IGNORE INTO cash_ledgers (user_key, csv_text, version, checksum, updated_at) VALUES (?, '', 0, '', ?)",
      )
      .bind(userKey, now)
      .run();
    row = (await db
      .prepare(
        'SELECT user_key, csv_text, version, checksum, updated_at FROM cash_ledgers WHERE user_key = ?',
      )
      .bind(userKey)
      .first<CashLedgerRecord>())!;
  }
  return row;
}

/** Single-round-trip user + portfolio + cash load (3 tiny primary-key lookups in one D1 batch). */
export async function loadUserBundle(
  db: D1Database,
  userKey: string,
): Promise<{ user: UserRecord | null; portfolio: PortfolioRecord; cash: CashLedgerRecord }> {
  const results = await db.batch([
    db.prepare('SELECT key, password_salt, password_hash, name FROM users WHERE key = ?').bind(userKey),
    db
      .prepare(
        'SELECT user_key, csv_text, base_currency, version, checksum, updated_at FROM portfolios WHERE user_key = ?',
      )
      .bind(userKey),
    db
      .prepare(
        'SELECT user_key, csv_text, version, checksum, updated_at FROM cash_ledgers WHERE user_key = ?',
      )
      .bind(userKey),
  ]);

  const user = (results[0].results?.[0] as UserRecord | undefined) ?? null;
  let portfolio = (results[1].results?.[0] as PortfolioRecord | undefined) ?? null;
  let cash = (results[2].results?.[0] as CashLedgerRecord | undefined) ?? null;

  if (!portfolio) portfolio = await getOrCreatePortfolio(db, userKey);
  if (!cash) cash = await getOrCreateCashLedger(db, userKey);
  return { user, portfolio, cash };
}

export async function savePortfolioCsv(
  db: D1Database,
  userKey: string,
  csvText: string,
  baseCurrency?: string,
  keepRevision = true,
): Promise<PortfolioRecord> {
  const current = await getOrCreatePortfolio(db, userKey);
  const nextVersion = current.version + 1;
  const nextBase = baseCurrency ?? current.base_currency;
  const checksum = await sha256Hex(csvText);
  const now = new Date().toISOString();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        'UPDATE portfolios SET csv_text = ?, base_currency = ?, version = ?, checksum = ?, updated_at = ? WHERE user_key = ?',
      )
      .bind(csvText, nextBase, nextVersion, checksum, now, userKey),
    db.prepare('DELETE FROM portfolio_snapshots WHERE user_key = ?').bind(userKey),
  ];

  if (keepRevision && current.csv_text) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO csv_revisions (user_key, file_key, version, checksum, csv_text, created_at) VALUES (?, 'portfolio_trades', ?, ?, ?, ?)",
        )
        .bind(userKey, current.version, current.checksum || (await sha256Hex(current.csv_text)), current.csv_text, now),
    );
    // Keep only the latest 5 backup revisions per file to protect D1 free storage
    stmts.push(
      db
        .prepare(
          "DELETE FROM csv_revisions WHERE user_key = ? AND file_key = 'portfolio_trades' AND id NOT IN (SELECT id FROM csv_revisions WHERE user_key = ? AND file_key = 'portfolio_trades' ORDER BY id DESC LIMIT 5)",
        )
        .bind(userKey, userKey),
    );
  }

  await db.batch(stmts);
  return {
    user_key: userKey,
    csv_text: csvText,
    base_currency: nextBase,
    version: nextVersion,
    checksum,
    updated_at: now,
  };
}

/** Optimistic-lock portfolio CSV update used by /api/refresh (returns null on 409 conflict). */
export async function casUpdatePortfolioCsv(
  db: D1Database,
  userKey: string,
  expectedVersion: number,
  csvText: string,
): Promise<{ version: number; checksum: string; updated_at: string } | null> {
  const checksum = await sha256Hex(csvText);
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      'UPDATE portfolios SET csv_text = ?, version = version + 1, checksum = ?, updated_at = ? WHERE user_key = ? AND version = ?',
    )
    .bind(csvText, checksum, now, userKey, expectedVersion)
    .run();
  if ((res.meta?.changes ?? 0) !== 1) return null;
  await db.prepare('DELETE FROM portfolio_snapshots WHERE user_key = ?').bind(userKey).run();
  return { version: expectedVersion + 1, checksum, updated_at: now };
}

export async function saveCashLedgerCsv(
  db: D1Database,
  userKey: string,
  csvText: string,
  keepRevision = true,
): Promise<CashLedgerRecord> {
  const current = await getOrCreateCashLedger(db, userKey);
  const nextVersion = current.version + 1;
  const checksum = await sha256Hex(csvText);
  const now = new Date().toISOString();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        'UPDATE cash_ledgers SET csv_text = ?, version = ?, checksum = ?, updated_at = ? WHERE user_key = ?',
      )
      .bind(csvText, nextVersion, checksum, now, userKey),
    db.prepare('DELETE FROM portfolio_snapshots WHERE user_key = ?').bind(userKey),
  ];

  if (keepRevision && current.csv_text) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO csv_revisions (user_key, file_key, version, checksum, csv_text, created_at) VALUES (?, 'cash_txns', ?, ?, ?, ?)",
        )
        .bind(userKey, current.version, current.checksum || (await sha256Hex(current.csv_text)), current.csv_text, now),
    );
    stmts.push(
      db
        .prepare(
          "DELETE FROM csv_revisions WHERE user_key = ? AND file_key = 'cash_txns' AND id NOT IN (SELECT id FROM csv_revisions WHERE user_key = ? AND file_key = 'cash_txns' ORDER BY id DESC LIMIT 5)",
        )
        .bind(userKey, userKey),
    );
  }

  await db.batch(stmts);
  return {
    user_key: userKey,
    csv_text: csvText,
    version: nextVersion,
    checksum,
    updated_at: now,
  };
}

export async function saveBothOnBaseChange(
  db: D1Database,
  userKey: string,
  newBase: string,
  tradesCsv: string | null,
  cashCsv: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];
  if (tradesCsv !== null) {
    const pSum = await sha256Hex(tradesCsv);
    stmts.push(
      db
        .prepare(
          'UPDATE portfolios SET csv_text = ?, base_currency = ?, version = version + 1, checksum = ?, updated_at = ? WHERE user_key = ?',
        )
        .bind(tradesCsv, newBase, pSum, now, userKey),
    );
  } else {
    stmts.push(
      db
        .prepare(
          'UPDATE portfolios SET base_currency = ?, version = version + 1, updated_at = ? WHERE user_key = ?',
        )
        .bind(newBase, now, userKey),
    );
  }
  if (cashCsv !== null) {
    const cSum = await sha256Hex(cashCsv);
    stmts.push(
      db
        .prepare(
          'UPDATE cash_ledgers SET csv_text = ?, version = version + 1, checksum = ?, updated_at = ? WHERE user_key = ?',
        )
        .bind(cashCsv, cSum, now, userKey),
    );
  }
  stmts.push(db.prepare('DELETE FROM portfolio_snapshots WHERE user_key = ?').bind(userKey));
  await db.batch(stmts);
}

/** Batch-read market_cache rows cleanly under D1's SQLite bind-parameter limit (<= 80 per IN clause). */
export async function readMarketCacheBatch(
  db: D1Database,
  keys: string[],
): Promise<Map<string, MarketCacheRow>> {
  const unique = [...new Set(keys.filter(Boolean))];
  const out = new Map<string, MarketCacheRow>();
  if (unique.length === 0) return out;

  const CHUNK = 80;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    stmts.push(
      db
        .prepare(
          `SELECT cache_key, start_date, end_date, csv_text, fetched_at FROM market_cache WHERE cache_key IN (${placeholders})`,
        )
        .bind(...slice),
    );
  }

  const batches = await db.batch(stmts);
  for (const res of batches) {
    for (const row of (res.results ?? []) as unknown as MarketCacheRow[]) {
      out.set(row.cache_key, row);
    }
  }
  return out;
}

export async function writeMarketCacheBatch(
  db: D1Database,
  rows: MarketCacheRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    'INSERT INTO market_cache (cache_key, start_date, end_date, csv_text, fetched_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(cache_key) DO UPDATE SET start_date=excluded.start_date, end_date=excluded.end_date, csv_text=excluded.csv_text, fetched_at=excluded.fetched_at',
  );
  const CHUNK = 50;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    await db.batch(
      slice.map((r) => stmt.bind(r.cache_key, r.start_date, r.end_date, r.csv_text, r.fetched_at)),
    );
  }
}

export async function combinedCsvChecksum(
  p: PortfolioRecord,
  c: CashLedgerRecord,
): Promise<string> {
  const pSum = p.checksum || (await sha256Hex(p.csv_text));
  const cSum = c.checksum || (await sha256Hex(c.csv_text));
  return `${p.base_currency}:${p.version}:${pSum.slice(0, 16)}:${c.version}:${cSum.slice(0, 16)}`;
}

export async function getSnapshot(
  db: D1Database,
  userKey: string,
  snapshotKey: string,
  expectedChecksum: string,
  maxAgeMs?: number,
): Promise<unknown | null> {
  const row = await db
    .prepare(
      'SELECT csv_checksum, payload_json, computed_at FROM portfolio_snapshots WHERE user_key = ? AND snapshot_key = ?',
    )
    .bind(userKey, snapshotKey)
    .first<Pick<SnapshotRow, 'csv_checksum' | 'payload_json' | 'computed_at'>>();
  if (!row || row.csv_checksum !== expectedChecksum) return null;
  if (maxAgeMs !== undefined) {
    const age = Date.now() - Date.parse(row.computed_at);
    if (!Number.isFinite(age) || age > maxAgeMs) return null;
  }
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

export async function putSnapshot(
  db: D1Database,
  userKey: string,
  snapshotKey: string,
  csvChecksum: string,
  payload: unknown,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      'INSERT INTO portfolio_snapshots (user_key, snapshot_key, csv_checksum, payload_json, computed_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(user_key, snapshot_key) DO UPDATE SET csv_checksum=excluded.csv_checksum, payload_json=excluded.payload_json, computed_at=excluded.computed_at',
    )
    .bind(userKey, snapshotKey, csvChecksum, JSON.stringify(payload), now)
    .run();
}

export async function listActiveUserKeys(db: D1Database, limit = 10): Promise<string[]> {
  const res = await db
    .prepare(
      "SELECT user_key FROM portfolios WHERE length(csv_text) > 0 UNION SELECT user_key FROM cash_ledgers WHERE length(csv_text) > 0 LIMIT ?",
    )
    .bind(limit)
    .all<{ user_key: string }>();
  return (res.results ?? []).map((r) => r.user_key);
}
