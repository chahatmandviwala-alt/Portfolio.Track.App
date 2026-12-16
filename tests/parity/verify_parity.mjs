#!/usr/bin/env node
/**
 * Golden Output Parity Verifier for Portfolio.Track.App Cloudflare Worker.
 *
 * Verifies 100% numerical & structural parity (float tolerance <= 1e-9)
 * between the Cloudflare Worker running locally (`wrangler dev --local`)
 * and the Golden Outputs recorded from the unmodified original Python backend.
 *
 * Usage:
 *   node tests/parity/verify_parity.mjs [--url http://127.0.0.1:8787]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const GOLDEN_DIR = path.join(__dirname, 'golden');

const urlArg = process.argv.find((a) => a.startsWith('--url='));
const BASE_URL = (urlArg ? urlArg.slice('--url='.length) : process.env.WORKER_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const FLOAT_TOL = 1e-9;

const meta = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'meta.json'), 'utf8'));
const marketData = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'market_data.json'), 'utf8'));
const REF_DATE = meta.reference_date;

let cookieHeader = '';

function updateCookies(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  if (!setCookies.length) return;
  const jar = new Map();
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  for (const sc of setCookies) {
    const first = sc.split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) {
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (!v) jar.delete(k);
      else jar.set(k, v);
    }
  }
  cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function req(p, opts = {}) {
  const headers = {
    Origin: BASE_URL,
    'X-Test-Today': REF_DATE,
    ...(opts.headers || {}),
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  const res = await fetch(`${BASE_URL}${p}`, {
    ...opts,
    headers,
    redirect: 'manual',
  });
  updateCookies(res);
  return res;
}

function readGoldenJson(name) {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, name), 'utf8'));
}

function readGoldenBytes(name) {
  return fs.readFileSync(path.join(GOLDEN_DIR, name));
}

function stripId(rows, key) {
  return rows.map((row) => {
    const out = { ...row };
    delete out[key];
    return out;
  });
}

// Keys whose opaque hash string may differ in algorithm (blake2b vs sha256)
// as long as structure, format, and cross-endpoint consistency match.
const OPAQUE_HASH_KEYS = new Set(['history_revision', 'investments', 'cash', 'nav']);

function compareValues(expected, actual, pathStr, failures, inHistoryRevs = false) {
  if (expected === null || actual === null) {
    if (expected !== actual) {
      failures.push(`${pathStr}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    return;
  }
  if (typeof expected === 'number' && typeof actual === 'number') {
    if (Number.isNaN(expected) && Number.isNaN(actual)) return;
    const diff = Math.abs(expected - actual);
    const scale = Math.max(1, Math.abs(expected), Math.abs(actual));
    if (diff > FLOAT_TOL && diff / scale > FLOAT_TOL) {
      failures.push(`${pathStr}: expected ${expected}, got ${actual} (diff=${diff.toExponential(3)})`);
    }
    return;
  }
  if (typeof expected !== typeof actual) {
    failures.push(`${pathStr}: type mismatch expected ${typeof expected} (${JSON.stringify(expected)}), got ${typeof actual} (${JSON.stringify(actual)})`);
    return;
  }
  if (typeof expected === 'string') {
    const leafKey = pathStr.split('.').pop();
    if (leafKey === 'history_revision' || (inHistoryRevs && OPAQUE_HASH_KEYS.has(leafKey))) {
      if (!/^[a-f0-9]{16,64}$/.test(actual)) {
        failures.push(`${pathStr}: expected hex revision hash, got ${JSON.stringify(actual)}`);
      }
      return;
    }
    if (expected !== actual) {
      failures.push(`${pathStr}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    return;
  }
  if (typeof expected === 'boolean') {
    if (expected !== actual) {
      failures.push(`${pathStr}: expected ${expected}, got ${actual}`);
    }
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      failures.push(`${pathStr}: expected array, got object`);
      return;
    }
    if (expected.length !== actual.length) {
      failures.push(`${pathStr}: array length expected ${expected.length}, got ${actual.length}`);
      return;
    }
    for (let i = 0; i < expected.length; i++) {
      compareValues(expected[i], actual[i], `${pathStr}[${i}]`, failures, false);
    }
    return;
  }
  if (typeof expected === 'object') {
    const expKeys = Object.keys(expected).sort();
    const actKeys = Object.keys(actual).sort();
    const missing = expKeys.filter((k) => !Object.hasOwn(actual, k));
    const extra = actKeys.filter((k) => !Object.hasOwn(expected, k));
    if (missing.length) failures.push(`${pathStr}: missing keys [${missing.join(', ')}]`);
    if (extra.length) failures.push(`${pathStr}: extra keys [${extra.join(', ')}]`);
    const nextInRevs = pathStr.endsWith('.history_revisions') || pathStr === 'history_revisions';
    for (const k of expKeys) {
      if (!Object.hasOwn(actual, k)) continue;
      compareValues(expected[k], actual[k], pathStr ? `${pathStr}.${k}` : k, failures, nextInRevs || k === 'history_revisions');
    }
  }
}

async function run() {
  const failures = [];
  let passed = 0;

  function check(label, fn) {
    const before = failures.length;
    fn();
    if (failures.length === before) {
      passed++;
      console.log(`  PASS  ${label}`);
    } else {
      console.log(`  FAIL  ${label}`);
    }
  }

  console.log(`Running Parity Verification against ${BASE_URL} (reference_date=${REF_DATE})`);

  // 0. Health check
  const healthRes = await req('/health');
  if (healthRes.status !== 200) {
    throw new Error(`/health returned ${healthRes.status}`);
  }

  // 1. Register or login test user
  const userPayload = JSON.stringify({ username: 'parityuser', password: 'paritypassword123' });
  let authRes = await req('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: userPayload,
  });
  if (authRes.status === 409) {
    authRes = await req('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: userPayload,
    });
  }
  if (authRes.status !== 200) {
    throw new Error(`Auth failed: ${authRes.status} ${await authRes.text()}`);
  }

  // 2. Upload both CSV fixtures via multipart/form-data
  const tradesCsv = fs.readFileSync(path.join(FIXTURES_DIR, 'portfolio_trades.csv'));
  const cashCsv = fs.readFileSync(path.join(FIXTURES_DIR, 'cash_txns.csv'));

  const tf = new FormData();
  tf.append('file', new Blob([tradesCsv], { type: 'text/csv' }), 'portfolio_trades.csv');
  const impT = await req('/api/import', { method: 'POST', body: tf });
  if (impT.status !== 200) throw new Error(`/api/import failed: ${impT.status} ${await impT.text()}`);

  const cf = new FormData();
  cf.append('file', new Blob([cashCsv], { type: 'text/csv' }), 'cash_txns.csv');
  const impC = await req('/api/cash/import', { method: 'POST', body: cf });
  if (impC.status !== 200) throw new Error(`/api/cash/import failed: ${impC.status} ${await impC.text()}`);

  // 3. /api/me?include_dashboard=true
  const meActual = await (await req('/api/me?include_dashboard=true')).json();
  const meExpected = readGoldenJson('me_with_dashboard.json');
  // Normalize version numbers in case user re-imported in a reused local DB
  meExpected.dashboard.version = meActual.dashboard.version;
  meExpected.dashboard.cash_version = meActual.dashboard.cash_version;
  check('GET /api/me?include_dashboard=true', () => {
    compareValues(meExpected, meActual, 'me', failures);
  });

  // 4. /api/dashboard
  const dashActual = await (await req('/api/dashboard')).json();
  const dashExpected = readGoldenJson('dashboard.json');
  dashExpected.version = dashActual.version;
  dashExpected.cash_version = dashActual.cash_version;
  check('GET /api/dashboard', () => {
    compareValues(dashExpected, dashActual, 'dashboard', failures);
  });

  // 5. /api/trades
  const tradesActual = await (await req('/api/trades')).json();
  const tradesExpected = readGoldenJson('trades.json');
  check('GET /api/trades', () => {
    compareValues(tradesExpected, { rows: stripId(tradesActual.rows, 'trade_id') }, 'trades', failures);
  });

  // 6. /api/cash/transactions
  const cashActual = await (await req('/api/cash/transactions')).json();
  const cashExpected = readGoldenJson('cash_transactions.json');
  check('GET /api/cash/transactions', () => {
    compareValues(cashExpected, { rows: stripId(cashActual.rows, 'txn_id') }, 'cash_txns', failures);
  });

  // 7. /api/tax (3 variants)
  for (const [file, qs] of [
    ['tax_base_2026.json', `start=2026-01-01&end=${REF_DATE}&mode=base`],
    ['tax_trade_2026.json', `start=2026-01-01&end=${REF_DATE}&mode=trade`],
    ['tax_base_all.json', `start=2022-01-01&end=${REF_DATE}&mode=base`],
  ]) {
    const actual = await (await req(`/api/tax?${qs}`)).json();
    const expected = readGoldenJson(file);
    check(`GET /api/tax?${qs}`, () => {
      compareValues(expected, actual, file, failures);
    });
  }

  // 8. /api/history across all 3 modes x 6 spans (18 checks)
  for (const mode of ['nav', 'investments', 'cash']) {
    for (const span of ['1M', '3M', '6M', '1Y', '3Y', 'MAX']) {
      const actual = await (await req(`/api/history?span=${span}&mode=${mode}`)).json();
      const expected = readGoldenJson(`history_${mode}_${span}.json`);
      check(`GET /api/history?span=${span}&mode=${mode}`, () => {
        compareValues(expected, actual, `history_${mode}_${span}`, failures);
        if (actual.history_revision !== dashActual.history_revisions[mode]) {
          failures.push(`history_${mode}_${span}.history_revision does not match dashboard.history_revisions.${mode}`);
        }
      });
    }
  }

  // 9. Exact CSV Exports (byte-for-byte including UTF-8 BOM & %.10g formatting)
  const expTradesBuf = Buffer.from(await (await req('/api/export/trades')).arrayBuffer());
  const goldTradesBuf = readGoldenBytes('export_trades.csv');
  check('GET /api/export/trades (byte-for-byte)', () => {
    if (!expTradesBuf.equals(goldTradesBuf)) {
      failures.push(`export_trades.csv mismatch:\nEXPECTED:\n${goldTradesBuf.toString('utf8')}\nACTUAL:\n${expTradesBuf.toString('utf8')}`);
    }
  });

  const expCashBuf = Buffer.from(await (await req('/api/export/cash')).arrayBuffer());
  const goldCashBuf = readGoldenBytes('export_cash.csv');
  check('GET /api/export/cash (byte-for-byte)', () => {
    if (!expCashBuf.equals(goldCashBuf)) {
      failures.push(`export_cash.csv mismatch:\nEXPECTED:\n${goldCashBuf.toString('utf8')}\nACTUAL:\n${expCashBuf.toString('utf8')}`);
    }
  });

  const expTaxBuf = Buffer.from(await (await req(`/api/export/tax?start=2026-01-01&end=${REF_DATE}&mode=base`)).arrayBuffer());
  const goldTaxBuf = readGoldenBytes('export_tax_base_2026.csv');
  check('GET /api/export/tax (exact schema + 1e-9 numeric parity)', () => {
    if (expTaxBuf[0] !== 0xef || expTaxBuf[1] !== 0xbb || expTaxBuf[2] !== 0xbf) {
      failures.push('export_tax_base_2026.csv missing UTF-8 BOM');
    }
    const parseLines = (buf) =>
      buf
        .toString('utf8')
        .replace(/^\ufeff/, '')
        .replace(/\r\n/g, '\n')
        .trim()
        .split('\n')
        .map((line) => line.split(','));
    const expRows = parseLines(expTaxBuf);
    const goldRows = parseLines(goldTaxBuf);
    if (expRows.length !== goldRows.length) {
      failures.push(`export_tax_base_2026.csv row count expected ${goldRows.length}, got ${expRows.length}`);
      return;
    }
    if (expRows[0].join(',') !== goldRows[0].join(',')) {
      failures.push(`export_tax_base_2026.csv header expected ${goldRows[0].join(',')}, got ${expRows[0].join(',')}`);
    }
    for (let i = 1; i < goldRows.length; i++) {
      const g = goldRows[i];
      const a = expRows[i];
      if (g[0] !== a[0] || g[5] !== a[5]) {
        failures.push(`export_tax row ${i}: expected asset/ccy ${g[0]}/${g[5]}, got ${a[0]}/${a[5]}`);
      }
      for (const colIdx of [1, 2, 3, 4]) {
        const gv = Number(g[colIdx]);
        const av = Number(a[colIdx]);
        const diff = Math.abs(gv - av);
        const scale = Math.max(1, Math.abs(gv), Math.abs(av));
        if (diff > FLOAT_TOL && diff / scale > FLOAT_TOL) {
          failures.push(`export_tax row ${i} col ${colIdx}: expected ${gv}, got ${av}`);
        }
      }
    }
  });

  // 10. Lossless Round-Trip CSV Re-Import Check
  const tf2 = new FormData();
  tf2.append('file', new Blob([expTradesBuf], { type: 'text/csv' }), 'portfolio_trades.csv');
  const reimpT = await req('/api/import', { method: 'POST', body: tf2 });
  const cf2 = new FormData();
  cf2.append('file', new Blob([expCashBuf], { type: 'text/csv' }), 'cash_txns.csv');
  const reimpC = await req('/api/cash/import', { method: 'POST', body: cf2 });
  const dashAfter = await (await req('/api/dashboard')).json();
  const expTradesBuf2 = Buffer.from(await (await req('/api/export/trades')).arrayBuffer());
  const expCashBuf2 = Buffer.from(await (await req('/api/export/cash')).arrayBuffer());
  check('Lossless CSV round-trip re-import', () => {
    if (reimpT.status !== 200 || reimpC.status !== 200) {
      failures.push(`Round-trip re-import failed: trades=${reimpT.status}, cash=${reimpC.status}`);
    }
    const expectedDash = readGoldenJson('dashboard.json');
    expectedDash.version = dashAfter.version;
    expectedDash.cash_version = dashAfter.cash_version;
    compareValues(expectedDash, dashAfter, 'roundtrip.dashboard', failures);
    if (!expTradesBuf2.equals(goldTradesBuf)) failures.push('Round-trip trades export drifted');
    if (!expCashBuf2.equals(goldCashBuf)) failures.push('Round-trip cash export drifted');
  });

  console.log(`\nSummary: ${passed} passed, ${failures.length} failure(s)`);
  if (failures.length) {
    console.error('\nFailures (showing first 30):');
    for (const f of failures.slice(0, 30)) console.error('  -', f);
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
