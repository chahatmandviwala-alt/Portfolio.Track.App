#!/usr/bin/env node
/**
 * One-command D1 seeder for importing existing local portfolio_trades.csv and cash_txns.csv
 * directly into Cloudflare D1 (local or remote) without modifying their format.
 *
 * Usage:
 *   node scripts/seed-d1-from-csv.mjs \
 *     --user <username> \
 *     --password <password> \
 *     --trades /path/to/portfolio_trades.csv \
 *     --cash /path/to/cash_txns.csv \
 *     [--base SEK] \
 *     [--db portfolio-track-db] \
 *     [--remote | --local]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function parseArgs(argv) {
  const args = { base: 'SEK', db: 'portfolio-track-db', mode: '--local' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--remote' || a === '--local') {
      args.mode = a;
    } else if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[++i];
      if (!v) throw new Error(`Missing value for ${a}`);
      args[k] = v;
    }
  }
  return args;
}

function sqlLiteral(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function stripBom(str) {
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

function hashPassword(password, saltBuf, iterations = 100000) {
  const derived = crypto.pbkdf2Sync(password, saltBuf, iterations, 32, 'sha256');
  return `pbkdf2_sha256$${iterations}$${derived.toString('base64')}`;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.user) {
    console.error('Error: --user <username> is required');
    process.exit(1);
  }
  const username = args.user.toLowerCase().trim();
  if (!/^[a-z0-9_-]{2,55}$/.test(username)) {
    console.error('Error: username must match ^[a-z0-9_-]{2,55}$');
    process.exit(1);
  }
  if (!args.trades && !args.cash) {
    console.error('Error: provide at least one of --trades <path> or --cash <path>');
    process.exit(1);
  }

  const userKey = `local:${username}`;
  const baseCurrency = String(args.base || 'SEK').trim().toUpperCase();
  const nowIso = new Date().toISOString();
  const statements = [];

  if (args.password) {
    if (args.password.length < 8) {
      console.error('Error: --password must be at least 8 characters');
      process.exit(1);
    }
    const salt = crypto.randomBytes(16);
    const saltB64 = salt.toString('base64');
    const pwHash = hashPassword(args.password, salt);
    statements.push(
      `INSERT INTO users (key, password_salt, password_hash, name, created_at) ` +
      `VALUES (${sqlLiteral(userKey)}, ${sqlLiteral(saltB64)}, ${sqlLiteral(pwHash)}, ${sqlLiteral(username)}, ${sqlLiteral(nowIso)}) ` +
      `ON CONFLICT(key) DO UPDATE SET password_salt=excluded.password_salt, password_hash=excluded.password_hash;`
    );
  } else {
    statements.push(
      `INSERT OR IGNORE INTO users (key, name, created_at) ` +
      `VALUES (${sqlLiteral(userKey)}, ${sqlLiteral(username)}, ${sqlLiteral(nowIso)});`
    );
  }

  if (args.trades) {
    const raw = stripBom(fs.readFileSync(path.resolve(args.trades), 'utf8'));
    const checksum = sha256Hex(raw);
    statements.push(
      `INSERT INTO portfolios (user_key, csv_text, base_currency, version, checksum, updated_at) ` +
      `VALUES (${sqlLiteral(userKey)}, ${sqlLiteral(raw)}, ${sqlLiteral(baseCurrency)}, 1, ${sqlLiteral(checksum)}, ${sqlLiteral(nowIso)}) ` +
      `ON CONFLICT(user_key) DO UPDATE SET csv_text=excluded.csv_text, base_currency=excluded.base_currency, ` +
      `version=portfolios.version + 1, checksum=excluded.checksum, updated_at=excluded.updated_at;`
    );
    console.log(`Prepared trades CSV (${raw.length} bytes, sha256=${checksum.slice(0, 12)}...)`);
  }

  if (args.cash) {
    const raw = stripBom(fs.readFileSync(path.resolve(args.cash), 'utf8'));
    const checksum = sha256Hex(raw);
    statements.push(
      `INSERT INTO cash_ledgers (user_key, csv_text, version, checksum, updated_at) ` +
      `VALUES (${sqlLiteral(userKey)}, ${sqlLiteral(raw)}, 1, ${sqlLiteral(checksum)}, ${sqlLiteral(nowIso)}) ` +
      `ON CONFLICT(user_key) DO UPDATE SET csv_text=excluded.csv_text, ` +
      `version=cash_ledgers.version + 1, checksum=excluded.checksum, updated_at=excluded.updated_at;`
    );
    console.log(`Prepared cash CSV (${raw.length} bytes, sha256=${checksum.slice(0, 12)}...)`);
  }

  // Clear cached snapshots for this user so the first request recomputes freshly
  statements.push(`DELETE FROM portfolio_snapshots WHERE user_key = ${sqlLiteral(userKey)};`);

  const tmpSql = path.join(os.tmpdir(), `seed-portfolio-${Date.now()}.sql`);
  fs.writeFileSync(tmpSql, statements.join('\n') + '\n', 'utf8');
  try {
    console.log(`Executing D1 seed against ${args.db} (${args.mode}) for user ${userKey}...`);
    execFileSync('npx', ['wrangler', 'd1', 'execute', args.db, args.mode, '--file', tmpSql], {
      stdio: 'inherit',
    });
    console.log('D1 seed completed successfully.');
  } finally {
    try { fs.unlinkSync(tmpSql); } catch (_) {}
  }
}

main();
