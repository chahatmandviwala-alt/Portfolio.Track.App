#!/usr/bin/env node
/**
 * Seeds local Wrangler D1 `market_cache` with deterministic fixture data
 * from tests/parity/fixtures/market_data.json so parity tests are 100% hermetic.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mdata = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'market_data.json'), 'utf8'),
);

function sqlLit(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

const rows = [];
for (const [ticker, series] of Object.entries(mdata.prices)) {
  rows.push([`price:${ticker}`, mdata.start_date, mdata.reference_date, JSON.stringify(series), mdata.fetched_at]);
}
for (const [ccy, series] of Object.entries(mdata.fx_series)) {
  rows.push([`fx:${ccy}:${mdata.base_currency}`, mdata.start_date, mdata.reference_date, JSON.stringify(series), mdata.fetched_at]);
}
rows.push([
  mdata.nse_close.key,
  mdata.nse_close.day,
  mdata.nse_close.day,
  JSON.stringify(mdata.nse_close.values),
  mdata.fetched_at,
]);
rows.push([
  `spot:fx:${mdata.base_currency}`,
  mdata.reference_date,
  mdata.reference_date,
  JSON.stringify(mdata.spot_fx),
  mdata.fetched_at,
]);

const sql = rows
  .map(
    ([k, s, e, json, fetched]) =>
      `INSERT INTO market_cache (cache_key, start_date, end_date, csv_text, fetched_at) ` +
      `VALUES (${sqlLit(k)}, ${sqlLit(s)}, ${sqlLit(e)}, ${sqlLit(json)}, ${sqlLit(fetched)}) ` +
      `ON CONFLICT(cache_key) DO UPDATE SET start_date=excluded.start_date, end_date=excluded.end_date, csv_text=excluded.csv_text, fetched_at=excluded.fetched_at;`,
  )
  .join('\n') + '\n';

const tmpFile = path.join(os.tmpdir(), `parity-market-seed-${Date.now()}.sql`);
fs.writeFileSync(tmpFile, sql, 'utf8');
try {
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'portfolio-track-db', '--local', '--file', tmpFile], {
    stdio: 'inherit',
  });
  console.log(`Seeded ${rows.length} deterministic market_cache rows into local D1.`);
} finally {
  try { fs.unlinkSync(tmpFile); } catch (_) {}
}
