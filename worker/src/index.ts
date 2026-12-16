/**
 * Portfolio.Track.App — Cloudflare Workers Free + D1 Entry Point.
 *
 * Implements the exact HTTP API contract of app.py plus:
 * - Fast-path D1 portfolio_snapshots (invalidated immediately on CSV edits/imports)
 * - Free-Tier-safe subrequest & concurrency budgeting (<= 38 fetches, <= 5 concurrent)
 * - Scheduled Cron pre-warming of live quotes, FX, stale history, and dashboard snapshots
 * - Seamless /static/* asset rewriting to Cloudflare Workers Static Assets (./static)
 */

import {
  buildOAuthStateCookie,
  buildSessionCookie,
  checkOrigin,
  getSessionUser,
  hashPassword,
  HttpError,
  verifyOAuthStateCookie,
  verifyPassword,
} from './auth';
import {
  formatDateTimeMinute,
  isoToOrdinal,
  msToDayOrdinal,
  pyRound,
  serializeCsv,
  todayIsoUtc,
  uniqueStrings,
  uuidHex,
  withUtf8Bom,
} from './csv';
import {
  buildSummaryState,
  ensureValidTrade,
  INPUT_COLS,
  readTrades,
  realizedReport,
  refreshSummaryStatePrices,
  summarizeFromState,
  toCsv,
  type SummaryState,
  type TradeRow,
} from './portfolio';
import {
  buildCashSummaryState,
  ensureValidCashTxn,
  readCashTxns,
  realizedCashReport,
  recomputeAverageCost,
  summarizeCashFromState,
  toCashCsv,
  type CashSummaryState,
  type CashTxnRow,
  type ComputedCashRow,
} from './cash';
import {
  calculateHistory,
  cashFxRates,
  computeCashHashInput,
  computeInvHashInput,
  createMarketContext,
  getFxSeries,
  getRefreshQuotesAndFx,
  historyRevision,
  nseRevisionToken,
  spotRates,
  tradeFxRates,
  type MarketContext,
} from './market';
import {
  casUpdatePortfolioCsv,
  combinedCsvChecksum,
  createUser,
  getOrCreateCashLedger,
  getOrCreatePortfolio,
  getSnapshot,
  getUser,
  listActiveUserKeys,
  loadUserBundle,
  putSnapshot,
  saveBothOnBaseChange,
  saveCashLedgerCsv,
  savePortfolioCsv,
  type CashLedgerRecord,
  type Env,
  type PortfolioRecord,
} from './storage';

const MAX_CSV_BYTES = 6_000_000;
const DASHBOARD_SNAPSHOT_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Tiny bounded isolate cache (max 2 entries) keyed by immutable CSV checksum + length
// to avoid re-parsing thousands of CSV rows on consecutive warm requests within 10 ms CPU cap.
interface ParsedTradeCacheEntry {
  key: string;
  trades: TradeRow[];
  summaryState?: SummaryState;
}
interface ParsedCashCacheEntry {
  key: string;
  rows: CashTxnRow[];
  computed?: ComputedCashRow[];
  summaryState?: CashSummaryState;
}
const _tradeParseCache: ParsedTradeCacheEntry[] = [];
const _cashParseCache: ParsedCashCacheEntry[] = [];

function getParsedTrades(p: PortfolioRecord): ParsedTradeCacheEntry {
  const key = `${p.user_key}:${p.version}:${p.checksum}:${p.csv_text.length}`;
  const hit = _tradeParseCache.find((e) => e.key === key);
  if (hit) return hit;
  const entry: ParsedTradeCacheEntry = { key, trades: readTrades(p.csv_text) };
  _tradeParseCache.unshift(entry);
  if (_tradeParseCache.length > 2) _tradeParseCache.pop();
  return entry;
}

function getParsedCash(c: CashLedgerRecord): ParsedCashCacheEntry {
  const key = `${c.user_key}:${c.version}:${c.checksum}:${c.csv_text.length}`;
  const hit = _cashParseCache.find((e) => e.key === key);
  if (hit) return hit;
  const entry: ParsedCashCacheEntry = { key, rows: readCashTxns(c.csv_text) };
  _cashParseCache.unshift(entry);
  if (_cashParseCache.length > 2) _cashParseCache.pop();
  return entry;
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(status: number, detail: string): Response {
  return jsonResponse({ detail }, status);
}

function resolveTodayIso(request: Request, env: Env): string {
  if (env.TEST_MODE === '1') {
    const hdr = request.headers.get('x-test-today')?.trim();
    if (hdr && /^\d{4}-\d{2}-\d{2}$/.test(hdr)) return hdr;
  }
  return todayIsoUtc();
}

async function requireUser(request: Request, env: Env): Promise<string> {
  const user = await getSessionUser(request, env);
  if (!user) throw new HttpError(401, 'Sign in to access your portfolio');
  return user;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = await request.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(422, 'Expected JSON object');
    }
    return data as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, 'Invalid JSON body');
  }
}

function openCurrencies(invState: SummaryState, cashState: CashSummaryState): string[] {
  return uniqueStrings([...invState.open_currencies, ...cashState.open_currencies].filter(Boolean));
}

async function fxOnDate(
  ctx: MarketContext,
  ccy: string,
  base: string,
  dateIso: string,
): Promise<number> {
  const ccyU = ccy.toUpperCase();
  const baseU = base.toUpperCase();
  if (ccyU === baseU) return 1.0;
  const dayOrd = isoToOrdinal(dateIso);
  const { series } = await getFxSeries(ctx, [ccyU], baseU, dayOrd - 8, dayOrd + 1);
  const rates = series[ccyU] ?? {};
  const valid = Object.entries(rates)
    .filter(([d]) => d <= dateIso)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (valid.length === 0) {
    throw new HttpError(
      503,
      `FX unavailable for ${ccyU} → ${baseU} on ${dateIso}; supply manual FX`,
    );
  }
  return Number(valid[valid.length - 1][1]);
}

function validateOversell(trades: TradeRow[], asset: string, qty: number): void {
  let available = 0;
  for (const r of trades) {
    if (r.asset === asset) {
      available += r.side === 'BUY' ? r.quantity : -r.quantity;
    }
  }
  if (qty > available + 1e-5) {
    throw new HttpError(422, `Insufficient ${asset} units; available ${available.toPrecision(6)}`);
  }
}

interface DashboardDeps {
  portfolio: PortfolioRecord;
  cash: CashLedgerRecord;
  trades: TradeRow[];
  cashRows: CashTxnRow[];
  invState?: SummaryState;
  cashComputed?: ComputedCashRow[];
  cashState?: CashSummaryState;
  preloadedFx?: { rates: Record<string, number>; warnings: string[] } | null;
}

async function buildDashboardPayload(
  ctx: MarketContext,
  deps: DashboardDeps,
): Promise<Record<string, unknown>> {
  const { portfolio: p, cash: c, trades, cashRows } = deps;
  const invState = deps.invState ?? buildSummaryState(trades);
  const cashComp = deps.cashComputed ?? (cashRows.length ? recomputeAverageCost(cashRows) : []);
  const cashState = deps.cashState ?? buildCashSummaryState(cashRows, cashComp);
  const ccys = openCurrencies(invState, cashState);

  let fx: Record<string, number>;
  let fxwarns: string[];
  if (deps.preloadedFx) {
    fx = { ...deps.preloadedFx.rates };
    fxwarns = [...deps.preloadedFx.warnings];
  } else if (ccys.length > 0) {
    const res = await spotRates(ctx, ccys, p.base_currency);
    fx = res.rates;
    fxwarns = res.warnings;
  } else {
    fx = {};
    fxwarns = [];
  }

  for (const ccy of ccys) {
    if (Object.hasOwn(fx, ccy)) continue;
    if (trades.length > 0) {
      let latestMs = -Infinity;
      let latestFx: number | null = null;
      for (const r of trades) {
        if (r.trade_ccy === ccy && r.fx_to_base > 0 && r.trade_date_ms >= latestMs) {
          latestMs = r.trade_date_ms;
          latestFx = r.fx_to_base;
        }
      }
      if (latestFx !== null) {
        fx[ccy] = latestFx;
        fxwarns.push(
          `Current FX unavailable for ${ccy} → ${p.base_currency}; using last recorded trade FX as an estimate.`,
        );
        continue;
      }
    }
    if (cashRows.length > 0) {
      let latestMs = -Infinity;
      let latestFx: number | null = null;
      for (const r of cashRows) {
        if (r.foreign_ccy === ccy && r.fx_rate > 0 && r.date_ms >= latestMs) {
          latestMs = r.date_ms;
          latestFx = r.fx_rate;
        }
      }
      if (latestFx !== null) {
        fx[ccy] = latestFx;
        fxwarns.push(
          `Current FX unavailable for ${ccy} → ${p.base_currency}; using last recorded cash FX as an estimate.`,
        );
      }
    }
  }

  const out: Record<string, unknown> = {
    ...summarizeFromState(invState, p.base_currency, fx),
    realized_total: invState.realized_total,
  };
  const cashSummary = summarizeCashFromState(cashState, p.base_currency, fx);

  const totals = out.totals as { value: number; invested: number; pnl: number; pnl_pct: number; assets: number };
  const invVal = Number(totals.value || 0);
  const invCost = Number(totals.invested || 0);
  const invPnl = Number(totals.pnl || 0);
  const invRealized = Number(invState.realized_total || 0);

  const cashVal = Number(cashSummary.totals.value || 0);
  const cashCost = Number(cashSummary.totals.invested || 0);
  const cashPnl = Number(cashSummary.totals.pnl || 0);
  const cashRealized = Number(cashSummary.totals.realized_total || 0);

  const navVal = invVal + cashVal;
  const navCost = invCost + cashCost;
  const navPnl = invPnl + cashPnl;
  const navPnlPct = Math.abs(navCost) > 1e-9 ? (100 * navPnl) / navCost : 0;
  const posSum = Math.max(0, invVal) + Math.max(0, cashVal);
  const invShare = posSum > 1e-9 ? (100 * Math.max(0, invVal)) / posSum : 0;
  const cashShare = posSum > 1e-9 ? (100 * Math.max(0, cashVal)) / posSum : 0;

  const { hashStr: invHash, hasNse } = computeInvHashInput(trades);
  const cashHash = computeCashHashInput(cashRows);
  const nseTok = hasNse ? await nseRevisionToken(ctx) : '';
  const [invRev, cashRev, navRev] = await Promise.all([
    historyRevision(ctx, p.base_currency, 'investments', invHash, '', hasNse, nseTok),
    historyRevision(ctx, p.base_currency, 'cash', '', cashHash, false, ''),
    historyRevision(ctx, p.base_currency, 'nav', invHash, cashHash, hasNse, nseTok),
  ]);

  out.warnings = uniqueStrings([
    ...fxwarns,
    ...((out.warnings as string[]) ?? []),
    ...cashSummary.warnings,
  ]);
  out.base_currency = p.base_currency;
  out.trades_count = trades.length;
  out.cash_count = cashRows.length;
  out.version = p.version;
  out.cash_version = c.version;
  out.cash = cashSummary;
  out.nav = {
    value: navVal,
    invested: navCost,
    pnl: navPnl,
    pnl_pct: navPnlPct,
    realized_total: pyRound(invRealized + cashRealized, 2),
    investments_value: invVal,
    cash_value: cashVal,
    investments_share: invShare,
    cash_share: cashShare,
  };
  out.history_revision = invRev;
  out.history_revisions = {
    investments: invRev,
    cash: cashRev,
    nav: navRev,
  };
  return out;
}

function combinedTaxReport(
  trades: TradeRow[],
  cashRows: CashTxnRow[],
  baseCurrency: string,
  mode: string,
  startIso: string,
  endIso: string,
) {
  const report = realizedReport(trades, baseCurrency, mode, startIso, endIso);
  if (report.rows.length > 0 && trades.length > 0) {
    const chrono = trades.map((r, i) => ({ r, i })).sort((a, b) => a.r.trade_date_ms - b.r.trade_date_ms || a.i - b.i);
    const latestType = new Map<string, string>();
    const latestTicker = new Map<string, string>();
    for (const { r } of chrono) {
      latestType.set(r.asset, r.asset_type);
      if (r.ticker) latestTicker.set(r.asset, r.ticker);
    }
    for (const row of report.rows) {
      row.ticker = latestTicker.get(row.asset) ?? '';
      row.type = latestType.get(row.asset) || 'Stock';
    }
  }
  const cashRowsRealized = realizedCashReport(cashRows, baseCurrency, startIso, endIso);
  if (cashRowsRealized.length > 0) {
    report.rows = [...report.rows, ...cashRowsRealized].sort((a, b) => b.realized - a.realized);
    if (mode === 'base') {
      report.total = report.rows.reduce((acc, x) => acc + x.realized, 0);
    }
  }
  return report;
}

function isValidIsoDate(s: string | null): s is string {
  return Boolean(s && /^\d{4}-\d{2}-\d{2}$/.test(s));
}

async function handleRequest(
  request: Request,
  env: Env,
  execCtx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // ── Static asset rewrite: /static/* -> ASSETS /*, plus no-cache for /sw.js ──
  if (path === '/sw.js' && env.ASSETS) {
    const resp = await env.ASSETS.fetch(request);
    const headers = new Headers(resp.headers);
    headers.set('Cache-Control', 'no-cache, must-revalidate');
    headers.set('Service-Worker-Allowed', '/');
    return new Response(resp.body, { status: resp.status, headers });
  }
  if (path.startsWith('/static/') && env.ASSETS) {
    const stripped = path.slice('/static'.length) || '/';
    const rewrittenUrl = new URL(stripped + url.search, url.origin);
    const assetReq = new Request(rewrittenUrl.toString(), {
      method: request.method,
      headers: request.headers,
    });
    const resp = await env.ASSETS.fetch(assetReq);
    if (resp.status === 200) {
      const headers = new Headers(resp.headers);
      if (!headers.has('cache-control')) {
        headers.set('Cache-Control', 'public, max-age=86400');
      }
      return new Response(resp.body, { status: resp.status, headers });
    }
    return resp;
  }

  // ── Health check ──
  if (path === '/health' && (method === 'GET' || method === 'HEAD')) {
    return method === 'HEAD'
      ? new Response(null, { status: 200 })
      : jsonResponse({ ok: true }, 200);
  }

  const googleEnabled = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  const todayIso = resolveTodayIso(request, env);

  // ── Auth endpoints ──
  if (path === '/api/me' && method === 'GET') {
    const user = await getSessionUser(request, env);
    if (!user) {
      return jsonResponse({ authenticated: false, google_enabled: googleEnabled });
    }
    const includeDashboard = url.searchParams.get('include_dashboard') === 'true';
    const { user: userRec, portfolio, cash } = await loadUserBundle(env.DB, user);
    const displayName = userRec?.name || user.split(':').pop() || 'Investor';

    if (includeDashboard) {
      const checksum = await combinedCsvChecksum(portfolio, cash);
      const snapKey = `dashboard:${todayIso}`;
      let dash: unknown = null;
      if (env.TEST_MODE !== '1') {
        dash = await getSnapshot(env.DB, user, snapKey, checksum, DASHBOARD_SNAPSHOT_TTL_MS);
      }
      if (!dash) {
        const ctx = createMarketContext(env, todayIso);
        const tEntry = getParsedTrades(portfolio);
        const cEntry = getParsedCash(cash);
        const invState = (tEntry.summaryState ??= buildSummaryState(tEntry.trades));
        const cashComp = (cEntry.computed ??= cEntry.rows.length ? recomputeAverageCost(cEntry.rows) : []);
        const cashState = (cEntry.summaryState ??= buildCashSummaryState(cEntry.rows, cashComp));
        dash = await buildDashboardPayload(ctx, {
          portfolio,
          cash,
          trades: tEntry.trades,
          cashRows: cEntry.rows,
          invState,
          cashComputed: cashComp,
          cashState,
        });
        if (env.TEST_MODE !== '1') {
          execCtx.waitUntil(putSnapshot(env.DB, user, snapKey, checksum, dash));
        }
      }
      return jsonResponse({
        authenticated: true,
        name: displayName,
        google: user.startsWith('google:'),
        base_currency: portfolio.base_currency,
        google_enabled: googleEnabled,
        dashboard: dash,
      });
    }

    return jsonResponse({
      authenticated: true,
      name: displayName,
      google: user.startsWith('google:'),
      base_currency: portfolio.base_currency,
      google_enabled: googleEnabled,
    });
  }

  if (path === '/api/register' && method === 'POST') {
    checkOrigin(request);
    const body = await readJsonBody(request);
    const username = String(body.username ?? '').toLowerCase().trim();
    const password = String(body.password ?? '');
    if (username.length < 2 || username.length > 55 || !/^[a-z0-9_-]{2,55}$/.test(username)) {
      throw new HttpError(400, 'Username may contain only letters, numbers, - and _.');
    }
    if (password.length < 8 || password.length > 256) {
      throw new HttpError(422, 'Password must be between 8 and 256 characters.');
    }
    const key = `local:${username}`;
    const existing = await getUser(env.DB, key);
    if (existing) throw new HttpError(409, 'This username is already taken');
    const { saltB64, hashEncoded } = await hashPassword(password);
    await createUser(env.DB, key, username, saltB64, hashEncoded);
    const cookie = await buildSessionCookie(request, env, key);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': cookie });
  }

  if (path === '/api/login' && method === 'POST') {
    checkOrigin(request);
    const body = await readJsonBody(request);
    const username = String(body.username ?? '').toLowerCase().trim();
    const password = String(body.password ?? '');
    const rec = await getUser(env.DB, `local:${username}`);
    if (!rec || !rec.password_salt || !rec.password_hash) {
      throw new HttpError(401, 'Invalid username or password');
    }
    const ok = await verifyPassword(password, rec.password_salt, rec.password_hash);
    if (!ok) throw new HttpError(401, 'Invalid username or password');
    const cookie = await buildSessionCookie(request, env, rec.key);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': cookie });
  }

  if (path === '/api/logout' && method === 'POST') {
    checkOrigin(request);
    const cookie = await buildSessionCookie(request, env, null);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': cookie });
  }

  if (path === '/auth/google' && method === 'GET') {
    if (!googleEnabled) throw new HttpError(503, 'Google sign-in not configured');
    const state = uuidHex();
    const baseUrl = (env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, '');
    const callback = `${baseUrl}/auth/google/callback`;
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID!);
    authUrl.searchParams.set('redirect_uri', callback);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    const stateCookie = await buildOAuthStateCookie(request, env, state);
    return new Response(null, {
      status: 302,
      headers: {
        Location: authUrl.toString(),
        'Set-Cookie': stateCookie,
      },
    });
  }

  if (path === '/auth/google/callback' && method === 'GET') {
    if (!googleEnabled) throw new HttpError(503, 'Google sign-in not configured');
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (!code || !state || !(await verifyOAuthStateCookie(request, env, state))) {
      throw new HttpError(401, 'Google authentication failed');
    }
    const baseUrl = (env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, '');
    const callback = `${baseUrl}/auth/google/callback`;
    const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID!,
        client_secret: env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: callback,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenResp.ok) throw new HttpError(401, 'Google authentication failed');
    const tokenData = (await tokenResp.json()) as { access_token?: string };
    if (!tokenData.access_token) throw new HttpError(401, 'Google authentication failed');
    const userInfoResp = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userInfoResp.ok) throw new HttpError(401, 'Google authentication failed');
    const info = (await userInfoResp.json()) as {
      sub?: string;
      email_verified?: boolean;
      given_name?: string;
      name?: string;
    };
    if (!info.sub || !info.email_verified) {
      throw new HttpError(401, 'Google authentication failed');
    }
    const key = `google:${info.sub}`;
    const name = String(info.given_name || info.name || 'Investor').slice(0, 150);
    const existing = await getUser(env.DB, key);
    if (!existing) await createUser(env.DB, key, name, null, null);
    const sessionCookie = await buildSessionCookie(request, env, key);
    const clearOAuthCookie = await buildOAuthStateCookie(request, env, null);
    const headers = new Headers({ Location: '/' });
    headers.append('Set-Cookie', sessionCookie);
    headers.append('Set-Cookie', clearOAuthCookie);
    return new Response(null, { status: 303, headers });
  }

  // ── Authenticated API Routes ──
  if (path === '/api/dashboard' && method === 'GET') {
    const user = await requireUser(request, env);
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    const checksum = await combinedCsvChecksum(portfolio, cash);
    const snapKey = `dashboard:${todayIso}`;
    if (env.TEST_MODE !== '1') {
      const cached = await getSnapshot(env.DB, user, snapKey, checksum, DASHBOARD_SNAPSHOT_TTL_MS);
      if (cached) return jsonResponse(cached);
    }
    const ctx = createMarketContext(env, todayIso);
    const tEntry = getParsedTrades(portfolio);
    const cEntry = getParsedCash(cash);
    const invState = (tEntry.summaryState ??= buildSummaryState(tEntry.trades));
    const cashComp = (cEntry.computed ??= cEntry.rows.length ? recomputeAverageCost(cEntry.rows) : []);
    const cashState = (cEntry.summaryState ??= buildCashSummaryState(cEntry.rows, cashComp));
    const payload = await buildDashboardPayload(ctx, {
      portfolio,
      cash,
      trades: tEntry.trades,
      cashRows: cEntry.rows,
      invState,
      cashComputed: cashComp,
      cashState,
    });
    if (env.TEST_MODE !== '1') {
      execCtx.waitUntil(putSnapshot(env.DB, user, snapKey, checksum, payload));
    }
    return jsonResponse(payload);
  }

  if (path === '/api/history' && method === 'GET') {
    const user = await requireUser(request, env);
    const span = url.searchParams.get('span') || '1M';
    const mode = url.searchParams.get('mode') || 'investments';
    if (mode !== 'investments' && mode !== 'cash' && mode !== 'nav') {
      throw new HttpError(400, 'Unsupported history mode');
    }
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    const tEntry = getParsedTrades(portfolio);
    const cEntry = getParsedCash(cash);
    const trades = tEntry.trades;
    const cashRows = cEntry.rows;
    const cashComp = (cEntry.computed ??= cashRows.length ? recomputeAverageCost(cashRows) : []);
    const ctx = createMarketContext(env, todayIso);
    const { hashStr: invHash, hasNse } = computeInvHashInput(trades);
    const cashHash = computeCashHashInput(cashRows);
    const nseTok = hasNse ? await nseRevisionToken(ctx) : '';
    const rev = await historyRevision(ctx, portfolio.base_currency, mode, invHash, cashHash, hasNse, nseTok);
    const checksum = await combinedCsvChecksum(portfolio, cash);
    const snapKey = `history:${mode}:${span}:${rev}`;

    if (env.TEST_MODE !== '1') {
      const cached = await getSnapshot(env.DB, user, snapKey, checksum);
      if (cached) return jsonResponse(cached);
    }

    let result;
    try {
      result = await calculateHistory(ctx, trades, cashRows, portfolio.base_currency, span, mode, cashComp);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    const reply = { ...result, history_revision: rev, mode };
    if (env.TEST_MODE !== '1' && ctx.budget.remaining() > 2) {
      execCtx.waitUntil(putSnapshot(env.DB, user, snapKey, checksum, reply));
    }
    return jsonResponse(reply);
  }

  if (path === '/api/trades' && method === 'GET') {
    const user = await requireUser(request, env);
    const portfolio = await getOrCreatePortfolio(env.DB, user);
    const trades = getParsedTrades(portfolio).trades;
    if (trades.length === 0) return jsonResponse({ rows: [] });
    const sorted = trades
      .map((r, i) => ({ r, i }))
      .sort((a, b) => b.r.trade_date_ms - a.r.trade_date_ms || b.i - a.i)
      .map(({ r }) => ({
        trade_date: formatDateTimeMinute(r.trade_date_ms),
        asset: r.asset,
        asset_type: r.asset_type,
        side: r.side,
        quantity: r.quantity,
        price_trade_ccy: r.price_trade_ccy,
        trade_ccy: r.trade_ccy,
        charges_trade_ccy: r.charges_trade_ccy,
        stt_trade_ccy: r.stt_trade_ccy,
        fx_to_base: r.fx_to_base,
        ticker: r.ticker,
        last_price_trade_ccy: r.last_price_trade_ccy,
        last_price_base: r.last_price_base,
        trade_id: r.trade_id,
      }));
    return jsonResponse({ rows: sorted });
  }

  if (path === '/api/trades' && method === 'POST') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const body = await readJsonBody(request);
    const autoFx = Boolean(body.auto_fx);
    const portfolio = await getOrCreatePortfolio(env.DB, user);
    const trades = readTrades(portfolio.csv_text);
    let val: TradeRow;
    try {
      val = ensureValidTrade(body);
    } catch (err) {
      throw new HttpError(422, err instanceof Error ? err.message : String(err));
    }
    const tradeDayOrd = msToDayOrdinal(val.trade_date_ms);
    if (tradeDayOrd > isoToOrdinal(todayIso)) {
      throw new HttpError(422, 'Trade date cannot be in the future');
    }
    if (autoFx) {
      const ctx = createMarketContext(env, todayIso);
      val.fx_to_base = await fxOnDate(
        ctx,
        val.trade_ccy,
        portfolio.base_currency,
        formatDateTimeMinute(val.trade_date_ms).slice(0, 10),
      );
    }
    if (val.side === 'SELL') {
      validateOversell(trades, val.asset, val.quantity);
    }
    if (!val.ticker && trades.length > 0) {
      let bestMs = -Infinity;
      let bestTk = '';
      for (const r of trades) {
        if (r.asset === val.asset && r.ticker && r.trade_date_ms >= bestMs) {
          bestMs = r.trade_date_ms;
          bestTk = r.ticker;
        }
      }
      if (bestTk) val.ticker = bestTk;
    }
    val.trade_id = uuidHex();
    const combined = [...trades, val];
    await savePortfolioCsv(env.DB, user, toCsv(readTrades(toCsv(combined, true)), true));

    const gross = val.quantity * val.price_trade_ccy;
    const fees = val.charges_trade_ccy + val.stt_trade_ccy;
    const isBuy = val.side === 'BUY';
    const cashAmount = isBuy ? pyRound(gross + fees, 8) : pyRound(Math.max(0, gross - fees), 8);
    const suggested_cash = {
      date: formatDateTimeMinute(val.trade_date_ms),
      foreign_ccy: val.trade_ccy,
      txn_type: isBuy ? 'Debit' : 'Credit',
      foreign_amount: cashAmount,
      fx_rate: val.fx_to_base,
      fee_foreign: 0.0,
      memo: `${isBuy ? 'Buy' : 'Sell'} ${val.asset}`.slice(0, 200),
    };
    return jsonResponse({ ok: true, suggested_cash });
  }

  const tradeIdMatch = /^\/api\/trades\/([^/]+)$/.exec(path);
  if (tradeIdMatch) {
    const tradeId = decodeURIComponent(tradeIdMatch[1]);
    if (method === 'PUT') {
      checkOrigin(request);
      const user = await requireUser(request, env);
      const body = await readJsonBody(request);
      const autoFx = Boolean(body.auto_fx);
      const portfolio = await getOrCreatePortfolio(env.DB, user);
      const trades = readTrades(portfolio.csv_text);
      const idx = trades.findIndex((t) => t.trade_id === tradeId);
      if (idx < 0) throw new HttpError(404, 'Trade not found');
      let val: TradeRow;
      try {
        val = ensureValidTrade(body);
      } catch (err) {
        throw new HttpError(422, err instanceof Error ? err.message : String(err));
      }
      if (autoFx) {
        const ctx = createMarketContext(env, todayIso);
        val.fx_to_base = await fxOnDate(
          ctx,
          val.trade_ccy,
          portfolio.base_currency,
          formatDateTimeMinute(val.trade_date_ms).slice(0, 10),
        );
      }
      val.trade_id = tradeId;
      trades[idx] = val;
      await savePortfolioCsv(env.DB, user, toCsv(readTrades(toCsv(trades, true)), true));
      return jsonResponse({ ok: true });
    }
    if (method === 'DELETE') {
      checkOrigin(request);
      const user = await requireUser(request, env);
      const portfolio = await getOrCreatePortfolio(env.DB, user);
      const trades = readTrades(portfolio.csv_text);
      const next = trades.filter((t) => t.trade_id !== tradeId);
      if (next.length === trades.length) throw new HttpError(404, 'Trade not found');
      await savePortfolioCsv(env.DB, user, toCsv(next, true));
      return jsonResponse({ ok: true });
    }
  }

  // ── Cash Transaction CRUD ──
  if (path === '/api/cash/transactions' && method === 'GET') {
    const user = await requireUser(request, env);
    const cash = await getOrCreateCashLedger(env.DB, user);
    const cashRows = readCashTxns(cash.csv_text);
    if (cashRows.length === 0) return jsonResponse({ rows: [] });
    const computed = recomputeAverageCost(cashRows).reverse();
    const out = computed.map((r) => ({
      txn_id: r.txn_id,
      date: formatDateTimeMinute(r.date_ms),
      foreign_ccy: r.foreign_ccy,
      txn_type: r.txn_type,
      foreign_amount: r.foreign_amount,
      amount: Math.abs(r.foreign_amount),
      fx_rate: r.fx_rate,
      fee_foreign: r.fee_foreign,
      memo: r.memo || '',
      base_amount: Math.abs(r.base_amount),
      realized_pl_base: r.realized_pl_base,
    }));
    return jsonResponse({ rows: out });
  }

  if (path === '/api/cash/transactions' && method === 'POST') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const body = await readJsonBody(request);
    const autoFx = Boolean(body.auto_fx);
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    const cashRows = readCashTxns(cash.csv_text);
    let val: CashTxnRow;
    try {
      val = ensureValidCashTxn(body);
    } catch (err) {
      throw new HttpError(422, err instanceof Error ? err.message : String(err));
    }
    if (msToDayOrdinal(val.date_ms) > isoToOrdinal(todayIso)) {
      throw new HttpError(422, 'Transaction date cannot be in the future');
    }
    if (autoFx) {
      const ctx = createMarketContext(env, todayIso);
      val.fx_rate = await fxOnDate(
        ctx,
        val.foreign_ccy,
        portfolio.base_currency,
        formatDateTimeMinute(val.date_ms).slice(0, 10),
      );
    }
    val.txn_id = uuidHex();
    const combined = [...cashRows, val];
    await saveCashLedgerCsv(env.DB, user, toCashCsv(readCashTxns(toCashCsv(combined, true)), true));
    return jsonResponse({ ok: true });
  }

  const cashIdMatch = /^\/api\/cash\/transactions\/([^/]+)$/.exec(path);
  if (cashIdMatch) {
    const txnId = decodeURIComponent(cashIdMatch[1]);
    if (method === 'PUT') {
      checkOrigin(request);
      const user = await requireUser(request, env);
      const body = await readJsonBody(request);
      const autoFx = Boolean(body.auto_fx);
      const { portfolio, cash } = await loadUserBundle(env.DB, user);
      const cashRows = readCashTxns(cash.csv_text);
      const idx = cashRows.findIndex((r) => r.txn_id === txnId);
      if (idx < 0) throw new HttpError(404, 'Cash transaction not found');
      let val: CashTxnRow;
      try {
        val = ensureValidCashTxn(body);
      } catch (err) {
        throw new HttpError(422, err instanceof Error ? err.message : String(err));
      }
      if (msToDayOrdinal(val.date_ms) > isoToOrdinal(todayIso)) {
        throw new HttpError(422, 'Transaction date cannot be in the future');
      }
      if (autoFx) {
        const ctx = createMarketContext(env, todayIso);
        val.fx_rate = await fxOnDate(
          ctx,
          val.foreign_ccy,
          portfolio.base_currency,
          formatDateTimeMinute(val.date_ms).slice(0, 10),
        );
      }
      val.txn_id = txnId;
      cashRows[idx] = val;
      await saveCashLedgerCsv(env.DB, user, toCashCsv(readCashTxns(toCashCsv(cashRows, true)), true));
      return jsonResponse({ ok: true });
    }
    if (method === 'DELETE') {
      checkOrigin(request);
      const user = await requireUser(request, env);
      const cash = await getOrCreateCashLedger(env.DB, user);
      const cashRows = readCashTxns(cash.csv_text);
      const next = cashRows.filter((r) => r.txn_id !== txnId);
      if (next.length === cashRows.length) throw new HttpError(404, 'Cash transaction not found');
      await saveCashLedgerCsv(env.DB, user, toCashCsv(next, true));
      return jsonResponse({ ok: true });
    }
  }

  // ── CSV Import & Export (100% lossless two-CSV contract) ──
  if (path === '/api/import' && method === 'POST') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file || typeof file === 'string') throw new HttpError(422, 'Missing CSV file');
    const buf = await (file as Blob).arrayBuffer();
    if (buf.byteLength > MAX_CSV_BYTES) throw new HttpError(413, 'CSV limit is 6 MB');
    let trades: TradeRow[];
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf);
      trades = readTrades(text);
    } catch (err) {
      throw new HttpError(422, err instanceof Error ? err.message : 'Invalid CSV file');
    }
    await savePortfolioCsv(env.DB, user, toCsv(trades, true));
    return jsonResponse({ ok: true, count: trades.length });
  }

  if (path === '/api/cash/import' && method === 'POST') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file || typeof file === 'string') throw new HttpError(422, 'Missing CSV file');
    const buf = await (file as Blob).arrayBuffer();
    if (buf.byteLength > MAX_CSV_BYTES) throw new HttpError(413, 'CSV limit is 6 MB');
    let rows: CashTxnRow[];
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf);
      rows = readCashTxns(text);
    } catch (err) {
      throw new HttpError(422, err instanceof Error ? err.message : 'Invalid CSV file');
    }
    await saveCashLedgerCsv(env.DB, user, toCashCsv(rows, true));
    return jsonResponse({ ok: true, count: rows.length });
  }

  if (path === '/api/export/trades' && method === 'GET') {
    const user = await requireUser(request, env);
    const portfolio = await getOrCreatePortfolio(env.DB, user);
    const trades = readTrades(portfolio.csv_text);
    const body = withUtf8Bom(toCsv(trades, false));
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="portfolio_trades.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path === '/api/export/cash' && method === 'GET') {
    const user = await requireUser(request, env);
    const cash = await getOrCreateCashLedger(env.DB, user);
    const rows = readCashTxns(cash.csv_text);
    const body = withUtf8Bom(toCashCsv(rows, false));
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="cash_txns.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }

  // ── Tax Report & Export ──
  if (path === '/api/tax' && method === 'GET') {
    const user = await requireUser(request, env);
    const defaultStart = `${todayIso.slice(0, 4)}-01-01`;
    const start = url.searchParams.get('start') || defaultStart;
    const end = url.searchParams.get('end') || todayIso;
    const mode = url.searchParams.get('mode') || 'base';
    if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
      throw new HttpError(400, 'Invalid date format');
    }
    if (start > end) throw new HttpError(400, 'Start must precede end');
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    const trades = readTrades(portfolio.csv_text);
    const cashRows = readCashTxns(cash.csv_text);
    try {
      const report = combinedTaxReport(trades, cashRows, portfolio.base_currency, mode, start, end);
      return jsonResponse(report);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  }

  if (path === '/api/export/tax' && method === 'GET') {
    const user = await requireUser(request, env);
    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');
    const mode = url.searchParams.get('mode') || 'base';
    if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
      throw new HttpError(400, 'Start and end dates are required');
    }
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    const trades = readTrades(portfolio.csv_text);
    const cashRows = readCashTxns(cash.csv_text);
    const report = combinedTaxReport(trades, cashRows, portfolio.base_currency, mode, start, end);
    const fieldnames = ['asset', 'quantity_sold', 'buy_value', 'sell_value', 'realized', 'currency'];
    const csvRows = report.rows.map((r) => [
      String(r.asset ?? ''),
      String(r.quantity_sold ?? ''),
      String(r.buy_value ?? ''),
      String(r.sell_value ?? ''),
      String(r.realized ?? ''),
      mode === 'base' ? portfolio.base_currency : String(r.currency ?? ''),
    ]);
    const csvText = serializeCsv(fieldnames, csvRows, ',', '\r\n');
    return new Response(withUtf8Bom(csvText), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="realized_pl_${start}_${end}_${mode}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  }

  // ── Base Currency Switch ──
  if (path === '/api/settings' && method === 'PUT') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const body = await readJsonBody(request);
    const newBase = String(body.base_currency ?? '').toUpperCase().trim();
    if (!/^[A-Z]{3}$/.test(newBase)) {
      throw new HttpError(400, 'Enter a three-letter currency code');
    }
    const { portfolio, cash } = await loadUserBundle(env.DB, user);
    if (portfolio.base_currency === newBase) {
      return jsonResponse({ ok: true, base_currency: newBase });
    }
    const trades = readTrades(portfolio.csv_text);
    const cashRows = readCashTxns(cash.csv_text);
    const ctx = createMarketContext(env, todayIso);

    let nextTradesCsv: string | null = null;
    let nextCashCsv: string | null = null;

    if (trades.length > 0) {
      const { rates, warnings } = await tradeFxRates(ctx, trades, newBase);
      if (warnings.length > 0 || rates.some((r) => !Number.isFinite(r))) {
        throw new HttpError(
          503,
          'Cannot switch base currency: ' + (warnings.join('; ') || 'FX missing'),
        );
      }
      for (let i = 0; i < trades.length; i++) trades[i].fx_to_base = rates[i];
      nextTradesCsv = toCsv(trades, true);
    }
    if (cashRows.length > 0) {
      const { rates, warnings } = await cashFxRates(ctx, cashRows, newBase);
      if (warnings.length > 0 || rates.some((r) => !Number.isFinite(r))) {
        throw new HttpError(
          503,
          'Cannot switch base currency for cash: ' + (warnings.join('; ') || 'FX missing'),
        );
      }
      for (let i = 0; i < cashRows.length; i++) cashRows[i].fx_rate = rates[i];
      nextCashCsv = toCashCsv(cashRows, true);
    }

    await saveBothOnBaseChange(env.DB, user, newBase, nextTradesCsv, nextCashCsv);
    return jsonResponse({ ok: true, base_currency: newBase });
  }

  // ── Live Market Refresh ──
  if (path === '/api/refresh' && method === 'POST') {
    checkOrigin(request);
    const user = await requireUser(request, env);
    const includeDashboard = url.searchParams.get('include_dashboard') === 'true';
    const includeHistory = url.searchParams.get('include_history') === 'true';
    const span = url.searchParams.get('span') || '1M';
    let mode = url.searchParams.get('mode') || 'investments';
    if (mode !== 'investments' && mode !== 'cash' && mode !== 'nav') mode = 'investments';
    const knownHistRev = url.searchParams.get('known_history_revision') || '';

    const t0 = Date.now();
    const { portfolio: origPortfolio, cash } = await loadUserBundle(env.DB, user);
    const trades = readTrades(origPortfolio.csv_text);
    const cashRows = readCashTxns(cash.csv_text);
    const invState = buildSummaryState(trades);
    const cashComp = cashRows.length ? recomputeAverageCost(cashRows) : [];
    const cashState = buildCashSummaryState(cashRows, cashComp);
    const tickers = invState.open_tickers;
    const ccys = includeDashboard ? openCurrencies(invState, cashState) : [];
    const tDb = Date.now();

    const ctx = createMarketContext(env, todayIso);
    const { quotes, errors, fx: preloadedFx } =
      tickers.length > 0 || ccys.length > 0
        ? await getRefreshQuotesAndFx(ctx, tickers, ccys, origPortfolio.base_currency)
        : { quotes: {}, errors: {}, fx: null };
    const tQuotes = Date.now();

    let activePortfolio = origPortfolio;
    let activeInvState = invState;

    if (Object.keys(quotes).length > 0 && trades.length > 0) {
      let changed = false;
      for (const r of trades) {
        const q = quotes[r.ticker];
        if (q && q.price !== r.last_price_trade_ccy) {
          r.last_price_trade_ccy = q.price;
          changed = true;
        }
      }
      if (changed) {
        const newCsv = toCsv(trades, true);
        const updated = await casUpdatePortfolioCsv(env.DB, user, origPortfolio.version, newCsv);
        if (!updated) {
          throw new HttpError(
            409,
            'Portfolio changed during refresh. Refresh again for current prices.',
          );
        }
        activePortfolio = {
          ...origPortfolio,
          csv_text: newCsv,
          version: updated.version,
          checksum: updated.checksum,
          updated_at: updated.updated_at,
        };
        activeInvState = refreshSummaryStatePrices(invState, trades);
      }
    }
    const tSave = Date.now();

    const reply: Record<string, unknown> = {
      updated: Object.keys(quotes).length,
      requested: tickers.length,
      errors,
      quotes: Object.fromEntries(
        Object.entries(quotes).map(([t, q]) => [t, { source: q.source, as_of: q.as_of }]),
      ),
    };

    if (includeDashboard) {
      const dash = await buildDashboardPayload(ctx, {
        portfolio: activePortfolio,
        cash,
        trades,
        cashRows,
        invState: activeInvState,
        cashComputed: cashComp,
        cashState,
        preloadedFx,
      });
      reply.dashboard = dash;
      const checksum = await combinedCsvChecksum(activePortfolio, cash);
      if (env.TEST_MODE !== '1') {
        execCtx.waitUntil(putSnapshot(env.DB, user, `dashboard:${todayIso}`, checksum, dash));
      }
      if (includeHistory) {
        const revs = dash.history_revisions as Record<string, string>;
        const rev = revs?.[mode] ?? (dash.history_revision as string);
        if (knownHistRev && knownHistRev === rev) {
          reply.history_unchanged = true;
        } else {
          const cachedHist = await getSnapshot(env.DB, user, `history:${mode}:${span}:${rev}`, checksum);
          if (cachedHist) reply.history = cachedHist;
        }
      }
    }
    const tEnd = Date.now();
    const serverTiming =
      `db;dur=${tDb - t0}, quotes;dur=${tQuotes - tDb}, save;dur=${tSave - tQuotes}, ` +
      `dash;dur=${tEnd - tSave}, total;dur=${tEnd - t0}, subreq;desc="${ctx.budget.used}"`;
    return jsonResponse(reply, 200, { 'Server-Timing': serverTiming });
  }

  // Fallback to static assets (/, /manifest.json, /icons/*, etc.)
  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }
  return errorResponse(404, 'Not found');
}

/**
 * Scheduled Cloudflare Cron handler:
 * Pre-warms live quotes, spot FX, stale historical series, and D1 portfolio_snapshots
 * strictly within Cloudflare Free Tier limits (<= 35 external subrequests per Cron run).
 */
async function handleScheduled(env: Env): Promise<void> {
  const users = await listActiveUserKeys(env.DB, 5);
  if (users.length === 0) return;

  const todayIso = todayIsoUtc();
  const ctx = createMarketContext(env, todayIso, 35);

  for (const userKey of users) {
    if (!ctx.budget.canSpend(3)) break;
    try {
      const { portfolio, cash } = await loadUserBundle(env.DB, userKey);
      const trades = readTrades(portfolio.csv_text);
      const cashRows = readCashTxns(cash.csv_text);
      if (trades.length === 0 && cashRows.length === 0) continue;

      const invState = buildSummaryState(trades);
      const cashComp = cashRows.length ? recomputeAverageCost(cashRows) : [];
      const cashState = buildCashSummaryState(cashRows, cashComp);
      const ccys = openCurrencies(invState, cashState);

      const { quotes, fx } = await getRefreshQuotesAndFx(
        ctx,
        invState.open_tickers,
        ccys,
        portfolio.base_currency,
      );

      let activePortfolio = portfolio;
      let activeInvState = invState;
      if (Object.keys(quotes).length > 0 && trades.length > 0) {
        let changed = false;
        for (const r of trades) {
          const q = quotes[r.ticker];
          if (q && q.price !== r.last_price_trade_ccy) {
            r.last_price_trade_ccy = q.price;
            changed = true;
          }
        }
        if (changed) {
          const newCsv = toCsv(trades, true);
          const updated = await casUpdatePortfolioCsv(env.DB, userKey, portfolio.version, newCsv);
          if (updated) {
            activePortfolio = {
              ...portfolio,
              csv_text: newCsv,
              version: updated.version,
              checksum: updated.checksum,
              updated_at: updated.updated_at,
            };
            activeInvState = refreshSummaryStatePrices(invState, trades);
          }
        }
      }

      const dash = await buildDashboardPayload(ctx, {
        portfolio: activePortfolio,
        cash,
        trades,
        cashRows,
        invState: activeInvState,
        cashComputed: cashComp,
        cashState,
        preloadedFx: fx,
      });
      const checksum = await combinedCsvChecksum(activePortfolio, cash);
      await putSnapshot(env.DB, userKey, `dashboard:${todayIso}`, checksum, dash);

      // Use remaining subrequest budget to pre-warm default 1M NAV chart snapshot
      if (ctx.budget.canSpend(2)) {
        const navRev = (dash.history_revisions as Record<string, string>)?.nav;
        if (navRev) {
          const hist = await calculateHistory(
            ctx,
            trades,
            cashRows,
            activePortfolio.base_currency,
            '1M',
            'nav',
            cashComp,
          );
          if (ctx.budget.remaining() > 1) {
            await putSnapshot(env.DB, userKey, `history:nav:1M:${navRev}`, checksum, {
              ...hist,
              history_revision: navRev,
              mode: 'nav',
            });
          }
        }
      }
    } catch {
      // Keep Cron resilient per user
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) {
        return errorResponse(err.status, err.message);
      }
      const msg = err instanceof Error ? err.message : 'Internal server error';
      return errorResponse(500, msg);
    }
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleScheduled(env));
  },
};

// Re-export INPUT_COLS for any external callers/tests
export { INPUT_COLS };
