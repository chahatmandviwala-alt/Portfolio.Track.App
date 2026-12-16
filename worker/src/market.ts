/**
 * 1:1 TypeScript port of market.py with Cloudflare Workers Free-Tier safety:
 * - Hard external subrequest budget (<= 38 fetch() calls per invocation, leaving headroom under 50)
 * - Concurrency cap (<= 5 simultaneous outbound fetches, under Cloudflare's 6-connection limit)
 * - Persistent D1 market_cache for quotes, historical daily closes, FX series, NSE EOD close, and Yahoo crumb
 * - Exact numerical parity for FIFO daily replay, cash average-cost daily replay, forward/backfill alignment,
 *   NSE EOD overlay, and 920-point downsampling.
 */

import {
  EPOCH_ORDINAL,
  isoToOrdinal,
  msToDayOrdinal,
  ordinalToIso,
  ordinalWeekday,
  parseCsv,
  pyRound,
  sha256Hex,
  todayIsoUtc,
  uniqueStrings,
} from './csv';
import {
  fifoOrderIndices,
  type TradeRow,
} from './portfolio';
import {
  recomputeAverageCost,
  type CashTxnRow,
  type ComputedCashRow,
} from './cash';
import {
  readMarketCacheBatch,
  writeMarketCacheBatch,
  type Env,
  type MarketCacheRow,
} from './storage';

const HEADERS_JSON = {
  'User-Agent': 'Mozilla/5.0 (compatible; PortfolioTracker/1.0)',
  Accept: 'application/json',
};
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const USD_QUOTE_MAJORS = new Set(['EUR', 'GBP', 'AUD', 'NZD']);
const SPAN_DAYS: Record<string, number> = {
  '1M': 31,
  '3M': 92,
  '6M': 183,
  '1Y': 366,
  '3Y': 1096,
  MAX: 999999,
};

export interface QuoteItem {
  price: number;
  source: string;
  as_of: string;
}

export interface CacheRecord {
  startOrd: number;
  endOrd: number;
  fetchedMs: number;
  values: Record<string, number>;
  ordCache?: [Int32Array, Float64Array];
}

export interface MarketContext {
  env: Env;
  todayIso: string;
  todayOrd: number;
  budget: SubrequestBudget;
  localCache: Map<string, CacheRecord | null>;
}

/** Strict subrequest & concurrency limiter for Cloudflare Workers Free Tier. */
export class SubrequestBudget {
  readonly maxSubrequests: number;
  readonly maxConcurrent: number;
  used = 0;
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(maxSubrequests = 38, maxConcurrent = 5) {
    this.maxSubrequests = maxSubrequests;
    this.maxConcurrent = maxConcurrent;
  }

  remaining(): number {
    return Math.max(0, this.maxSubrequests - this.used);
  }

  canSpend(count = 1): boolean {
    return this.used + count <= this.maxSubrequests;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }

  async fetch(
    url: string,
    init?: RequestInit,
    timeoutMs = 3500,
  ): Promise<Response> {
    if (this.used >= this.maxSubrequests) {
      throw new Error('Subrequest budget reached for this Worker invocation');
    }
    this.used++;
    await this.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      this.release();
    }
  }
}

export function createMarketContext(
  env: Env,
  todayIsoOverride?: string,
  maxSubrequests = 38,
): MarketContext {
  const todayIso = todayIsoOverride || todayIsoUtc();
  return {
    env,
    todayIso,
    todayOrd: isoToOrdinal(todayIso),
    budget: new SubrequestBudget(maxSubrequests, 5),
    localCache: new Map(),
  };
}

function getEnvNumber(env: Env, key: keyof Env, fallback: number, minVal = 0): number {
  const raw = env[key];
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(minVal, n) : fallback;
}

function isNseOfficialCloseEnabled(env: Env): boolean {
  const raw = (env.NSE_OFFICIAL_CLOSE ?? '1').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no';
}

function preferNse(env: Env): boolean {
  return (env.PRICE_SOURCE_PRIORITY ?? 'yahoo').trim().toLowerCase() === 'nse';
}

function positivePrice(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const raw = String(value);
  const cleaned = raw.includes(',') ? raw.replace(/,/g, '') : raw;
  const price = Number(cleaned);
  return Number.isFinite(price) && price > 0 ? pyRound(price, 8) : null;
}

// ─── D1 Market Cache Helpers ─────────────────────────────────────────────────

async function readCached(ctx: MarketContext, keys: string[]): Promise<Map<string, CacheRecord>> {
  const out = new Map<string, CacheRecord>();
  const missing: string[] = [];
  for (const key of uniqueStrings(keys)) {
    if (ctx.localCache.has(key)) {
      const hit = ctx.localCache.get(key);
      if (hit) out.set(key, hit);
    } else {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    const dbRows = await readMarketCacheBatch(ctx.env.DB, missing);
    for (const key of missing) {
      const row = dbRows.get(key);
      if (!row) {
        ctx.localCache.set(key, null);
        continue;
      }
      try {
        const values = JSON.parse(row.csv_text);
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
          ctx.localCache.set(key, null);
          continue;
        }
        const rec: CacheRecord = {
          startOrd: row.start_date ? isoToOrdinal(row.start_date) : ctx.todayOrd,
          endOrd: row.end_date ? isoToOrdinal(row.end_date) : ctx.todayOrd,
          fetchedMs: Date.parse(row.fetched_at) || 0,
          values: values as Record<string, number>,
        };
        ctx.localCache.set(key, rec);
        out.set(key, rec);
      } catch {
        ctx.localCache.set(key, null);
      }
    }
  }
  return out;
}

async function writeCached(
  ctx: MarketContext,
  entries: Map<string, CacheRecord>,
): Promise<void> {
  if (entries.size === 0) return;
  const rows: MarketCacheRow[] = [];
  for (const [key, rec] of entries.entries()) {
    ctx.localCache.set(key, rec);
    rows.push({
      cache_key: key,
      start_date: ordinalToIso(rec.startOrd),
      end_date: ordinalToIso(rec.endOrd),
      csv_text: JSON.stringify(rec.values),
      fetched_at: new Date(rec.fetchedMs).toISOString(),
    });
  }
  await writeMarketCacheBatch(ctx.env.DB, rows);
}

// ─── Binary Search & Alignment ───────────────────────────────────────────────

function searchSortedRight(arr: Int32Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function searchSortedLeft(arr: Int32Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function recordOrdArrays(record: CacheRecord | null | undefined): [Int32Array, Float64Array] {
  if (!record || !record.values) {
    return [new Int32Array(0), new Float64Array(0)];
  }
  if (record.ordCache) return record.ordCache;
  const days = Object.keys(record.values).sort();
  const ords = new Int32Array(days.length);
  const vals = new Float64Array(days.length);
  for (let i = 0; i < days.length; i++) {
    ords[i] = isoToOrdinal(days[i]);
    vals[i] = Number(record.values[days[i]]);
  }
  record.ordCache = [ords, vals];
  return record.ordCache;
}

function alignOrdSeries(
  ordsIn: Int32Array,
  valsIn: Float64Array,
  targetOrds: Int32Array,
  bfill = false,
  override?: [number, number] | null,
): Float64Array {
  let ords = ordsIn;
  let vals = valsIn;
  const n = targetOrds.length;
  if (override) {
    const [ovOrd, ovVal] = override;
    if (ords.length === 0) {
      ords = new Int32Array([ovOrd]);
      vals = new Float64Array([ovVal]);
    } else {
      const ins = searchSortedLeft(ords, ovOrd);
      if (ins < ords.length && ords[ins] === ovOrd) {
        vals = new Float64Array(vals);
        vals[ins] = ovVal;
      } else {
        const nextOrds = new Int32Array(ords.length + 1);
        const nextVals = new Float64Array(vals.length + 1);
        nextOrds.set(ords.subarray(0, ins), 0);
        nextOrds[ins] = ovOrd;
        nextOrds.set(ords.subarray(ins), ins + 1);
        nextVals.set(vals.subarray(0, ins), 0);
        nextVals[ins] = ovVal;
        nextVals.set(vals.subarray(ins), ins + 1);
        ords = nextOrds;
        vals = nextVals;
      }
    }
  }
  const out = new Float64Array(n);
  if (ords.length === 0) {
    out.fill(NaN);
    return out;
  }
  let firstPos = -1;
  for (let i = 0; i < n; i++) {
    const pos = searchSortedRight(ords, targetOrds[i]) - 1;
    if (i === 0) firstPos = pos;
    out[i] = pos >= 0 ? vals[pos] : NaN;
  }
  if (bfill && firstPos < 0 && ords[0] <= targetOrds[n - 1]) {
    const firstVal = vals[0];
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(out[i])) out[i] = firstVal;
      else break;
    }
  }
  return out;
}

// ─── NSE Helpers & Pure-WebCrypto ZIP Inflate ────────────────────────────────

function nowIstParts(nowMs = Date.now()): { ord: number; weekday: number; minutesOfDay: number } {
  // IST is UTC+5:30 = +19800000 ms
  const istMs = nowMs + 19_800_000;
  const ord = msToDayOrdinal(istMs);
  const dt = new Date(istMs);
  const weekday = (dt.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const minutesOfDay = dt.getUTCHours() * 60 + dt.getUTCMinutes();
  return { ord, weekday, minutesOfDay };
}

function nseTradingWindow(ctx: MarketContext): boolean {
  if (ctx.env.TEST_MODE === '1') return false;
  const ist = nowIstParts();
  return ist.weekday < 5 && ist.minutesOfDay >= 9 * 60 + 15 && ist.minutesOfDay < 17 * 60;
}

function nseReportDateOrds(ctx: MarketContext): number[] {
  let targetOrd: number;
  if (ctx.env.TEST_MODE === '1') {
    // In deterministic test mode, treat reference_date as before 17:00 IST so latest weekday < todayOrd is checked first,
    // plus todayOrd if present.
    targetOrd = ctx.todayOrd - 1;
  } else {
    const ist = nowIstParts();
    targetOrd = ist.minutesOfDay < 17 * 60 ? ist.ord - 1 : ist.ord;
  }
  const out: number[] = [];
  for (let offset = 0; offset < 10; offset++) {
    const d = targetOrd - offset;
    if (ordinalWeekday(d) < 5) out.push(d);
    if (out.length === 5) break;
  }
  return out;
}

function ordToYyyymmdd(ord: number): string {
  return ordinalToIso(ord).replace(/-/g, '');
}

function ordToDdmmyyyy(ord: number): string {
  const iso = ordinalToIso(ord);
  return iso.slice(8, 10) + iso.slice(5, 7) + iso.slice(0, 4);
}

const MONTHS_UPPER = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function validNseDayStrings(ord: number): Set<string> {
  const iso = ordinalToIso(ord);
  const yyyy = iso.slice(0, 4);
  const yy = iso.slice(2, 4);
  const mm = iso.slice(5, 7);
  const dd = iso.slice(8, 10);
  const mon = MONTHS_UPPER[Number(mm) - 1];
  return new Set([
    iso,
    `${dd}-${mon}-${yyyy}`,
    `${dd}-${mon}-${yy}`,
    `${dd}/${mm}/${yyyy}`,
    `${yyyy}${mm}${dd}`,
  ]);
}

/** Extract single CSV file from a standard ZIP archive using native Web DecompressionStream. */
async function extractSingleCsvFromZip(buf: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive');
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);

  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  const csvEntries: { method: number; compSize: number; uncompSize: number; localOffset: number }[] = [];

  while (pos + 46 <= cdEnd) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    if (name.toLowerCase().endsWith('.csv') && !name.endsWith('/')) {
      csvEntries.push({ method, compSize, uncompSize, localOffset });
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (csvEntries.length !== 1 || csvEntries[0].uncompSize > 10_000_000) {
    throw new Error('Unexpected NSE report contents');
  }
  const entry = csvEntries[0];
  if (view.getUint32(entry.localOffset, true) !== 0x04034b50) {
    throw new Error('Invalid ZIP local file header');
  }
  const lNameLen = view.getUint16(entry.localOffset + 26, true);
  const lExtraLen = view.getUint16(entry.localOffset + 28, true);
  const dataStart = entry.localOffset + 30 + lNameLen + lExtraLen;
  const compData = bytes.subarray(dataStart, dataStart + entry.compSize);

  if (entry.method === 0) {
    return new TextDecoder().decode(compData);
  }
  if (entry.method === 8) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    await writer.write(compData as BufferSource);
    await writer.close();
    const outBuf = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder().decode(outBuf);
  }
  throw new Error(`Unsupported ZIP compression method ${entry.method}`);
}

function parseNseBhavcopyCsv(text: string, reportOrd: number): Record<string, number> {
  const validDays = validNseDayStrings(reportOrd);
  const ranks: Record<string, number> = { EQ: 0, BE: 1, BZ: 2, SM: 3 };
  const rows = parseCsv(text, ',');
  if (rows.length < 2) throw new Error('NSE report empty');
  const colIdx = new Map<string, number>();
  rows[0].forEach((h, idx) => colIdx.set(h.trim(), idx));
  const iSym = colIdx.get('TckrSymb');
  const iSer = colIdx.get('SctySrs');
  const iCls = colIdx.get('ClsPric');
  const iTrad = colIdx.get('TradDt') ?? -1;
  const iBiz = colIdx.get('BizDt') ?? -1;
  if (iSym === undefined || iSer === undefined || iCls === undefined || (iTrad < 0 && iBiz < 0)) {
    throw new Error('NSE close columns absent from report');
  }
  const minLen = Math.max(iSym, iSer, iCls, iTrad, iBiz) + 1;
  const quotes = new Map<string, [number, number]>();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.length < minLen) continue;
    const symbol = row[iSym].trim().toUpperCase();
    const series = row[iSer].trim().toUpperCase();
    if (!symbol || !series || symbol.length > 40) continue;
    const rawDay = (iTrad >= 0 ? row[iTrad].trim() : '') || (iBiz >= 0 ? row[iBiz].trim() : '');
    if (!rawDay) continue;
    const dU = rawDay.slice(0, 11).toUpperCase();
    if (!validDays.has(dU.slice(0, 10)) && !validDays.has(dU) && !validDays.has(dU.slice(0, 8))) continue;
    const price = positivePrice(row[iCls]);
    if (price === null) continue;
    const rank = ranks[series] ?? 9;
    const prev = quotes.get(symbol);
    if (!prev || rank < prev[0]) quotes.set(symbol, [rank, price]);
  }
  if (quotes.size === 0) throw new Error('NSE report contained no valid official closing prices');
  const out: Record<string, number> = {};
  for (const [sym, [, val]] of quotes.entries()) out[sym] = val;
  return out;
}

function parseNseFullCsv(text: string, reportOrd: number): Record<string, number> {
  const validDays = validNseDayStrings(reportOrd);
  const ranks: Record<string, number> = { EQ: 0, BE: 1, BZ: 2, SM: 3 };
  const rows = parseCsv(text, ',');
  if (rows.length < 2) throw new Error('Full bhavcopy empty');
  const colIdx = new Map<string, number>();
  rows[0].forEach((h, idx) => colIdx.set(h.trim(), idx));
  const iSym = colIdx.get('SYMBOL');
  const iSer = colIdx.get('SERIES');
  const iDay = colIdx.get('DATE1');
  const iCls = colIdx.get('CLOSE_PRICE');
  if (iSym === undefined || iSer === undefined || iDay === undefined || iCls === undefined) {
    throw new Error('Full bhavcopy header is invalid');
  }
  const minLen = Math.max(iSym, iSer, iDay, iCls) + 1;
  const quotes = new Map<string, [number, number]>();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.length < minLen) continue;
    const symbol = row[iSym].trim().toUpperCase();
    if (!symbol) continue;
    if (!validDays.has(row[iDay].trim().toUpperCase())) continue;
    const price = positivePrice(row[iCls]);
    if (price === null) continue;
    const series = row[iSer].trim().toUpperCase();
    const rank = ranks[series] ?? 9;
    const prev = quotes.get(symbol);
    if (!prev || rank < prev[0]) quotes.set(symbol, [rank, price]);
  }
  if (quotes.size === 0) throw new Error('No official NSE close prices in full bhavcopy');
  const out: Record<string, number> = {};
  for (const [sym, [, val]] of quotes.entries()) out[sym] = val;
  return out;
}

async function downloadNseBhavcopy(ctx: MarketContext, dayOrd: number): Promise<Record<string, number>> {
  const name = `BhavCopy_NSE_CM_0_0_0_${ordToYyyymmdd(dayOrd)}_F_0000.csv.zip`;
  const url = `https://nsearchives.nseindia.com/content/cm/${name}`;
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/zip,text/csv,*/*',
    Referer: 'https://www.nseindia.com/',
  };
  const resp = await ctx.budget.fetch(url, { headers }, 2500);
  if (resp.status === 404) {
    const alt = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${ordToDdmmyyyy(dayOrd)}.csv`;
    const fb = await ctx.budget.fetch(alt, { headers }, 2500);
    if (!fb.ok) throw new Error(`NSE full CSV HTTP ${fb.status}`);
    return parseNseFullCsv(await fb.text(), dayOrd);
  }
  if (!resp.ok) throw new Error(`NSE bhavcopy HTTP ${resp.status}`);
  const csvText = await extractSingleCsvFromZip(await resp.arrayBuffer());
  return parseNseBhavcopyCsv(csvText, dayOrd);
}

async function cachedNseEod(ctx: MarketContext): Promise<[number | null, Record<string, number>]> {
  const days = nseReportDateOrds(ctx);
  const keys = days.map((d) => 'nse:close:' + ordToYyyymmdd(d));
  const cached = await readCached(ctx, keys);
  for (let i = 0; i < days.length; i++) {
    const rec = cached.get(keys[i]);
    if (rec && Object.keys(rec.values).length > 0) {
      return [days[i], rec.values];
    }
  }
  return [null, {}];
}

async function loadLatestNseEod(ctx: MarketContext): Promise<[number | null, Record<string, number>]> {
  const [cDay, cVals] = await cachedNseEod(ctx);
  if (cDay !== null) return [cDay, cVals];
  if (!ctx.budget.canSpend(2)) return [null, {}];

  const days = nseReportDateOrds(ctx);
  let attempts = 0;
  for (const day of days) {
    if (attempts >= 2 || !ctx.budget.canSpend(1)) break;
    attempts++;
    try {
      const prices = await downloadNseBhavcopy(ctx, day);
      const key = 'nse:close:' + ordToYyyymmdd(day);
      await writeCached(
        ctx,
        new Map([[key, { startOrd: day, endOrd: day, fetchedMs: Date.now(), values: prices }]]),
      );
      return [day, prices];
    } catch {
      continue;
    }
  }
  return [null, {}];
}

async function latestNseOverlay(
  ctx: MarketContext,
  endOrd: number,
): Promise<[number, Record<string, number>] | null> {
  if (!isNseOfficialCloseEnabled(ctx.env)) return null;
  const days = nseReportDateOrds(ctx);
  const keys = days.map((d) => 'nse:close:' + ordToYyyymmdd(d));
  const cached = await readCached(ctx, keys);
  for (let i = 0; i < days.length; i++) {
    const rec = cached.get(keys[i]);
    if (rec && Object.keys(rec.values).length > 0 && days[i] <= endOrd) {
      return [days[i], rec.values];
    }
  }
  return null;
}

// ─── Yahoo Finance Quotes & Historical Charts ────────────────────────────────

async function getYahooCrumb(ctx: MarketContext): Promise<{ crumb: string; cookie: string } | null> {
  const cacheKey = 'sys:yahoo:crumb';
  const cached = await readCached(ctx, [cacheKey]);
  const hit = cached.get(cacheKey);
  if (hit && Date.now() - hit.fetchedMs < 3_300_000) {
    const raw = hit.values as unknown as { crumb?: string; cookie?: string };
    if (raw.crumb && raw.cookie) return { crumb: raw.crumb, cookie: raw.cookie };
  }
  if (!ctx.budget.canSpend(2)) return null;
  try {
    const fcResp = await ctx.budget.fetch(
      'https://fc.yahoo.com',
      { headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' }, redirect: 'manual' },
      2000,
    );
    const setCookies =
      typeof (fcResp.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
        ? (fcResp.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
        : fcResp.headers.get('set-cookie')
          ? [fcResp.headers.get('set-cookie')!]
          : [];
    const cookiePairs = setCookies
      .map((sc) => sc.split(';')[0].trim())
      .filter((p) => p.includes('='));
    if (cookiePairs.length === 0) return null;
    const cookie = cookiePairs.join('; ');
    const crumbResp = await ctx.budget.fetch(
      'https://query2.finance.yahoo.com/v1/test/getcrumb',
      { headers: { 'User-Agent': BROWSER_UA, Accept: '*/*', Cookie: cookie } },
      2000,
    );
    if (!crumbResp.ok) return null;
    const crumb = (await crumbResp.text()).trim();
    if (!crumb || crumb.length >= 64 || crumb.includes('<')) return null;
    await writeCached(
      ctx,
      new Map([
        [
          cacheKey,
          {
            startOrd: ctx.todayOrd,
            endOrd: ctx.todayOrd,
            fetchedMs: Date.now(),
            values: { crumb, cookie } as unknown as Record<string, number>,
          },
        ],
      ]),
    );
    return { crumb, cookie };
  } catch {
    return null;
  }
}

async function fetchYahooBatchV7(
  ctx: MarketContext,
  tickers: string[],
): Promise<Record<string, QuoteItem>> {
  if (tickers.length < 2 || !ctx.budget.canSpend(1)) return {};
  const auth = await getYahooCrumb(ctx);
  if (!auth) return {};
  const canonical = new Map(tickers.map((t) => [t.toUpperCase(), t]));
  const results: Record<string, QuoteItem> = {};
  const CHUNK = 100;

  for (let i = 0; i < tickers.length; i += CHUNK) {
    if (!ctx.budget.canSpend(1)) break;
    const batch = tickers.slice(i, i + CHUNK);
    const qs = new URLSearchParams({
      symbols: batch.join(','),
      crumb: auth.crumb,
      fields: 'symbol,regularMarketPrice,regularMarketTime,currency',
    });
    try {
      const resp = await ctx.budget.fetch(
        `https://query2.finance.yahoo.com/v7/finance/quote?${qs.toString()}`,
        {
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'application/json',
            Cookie: auth.cookie,
          },
        },
        2600,
      );
      if (!resp.ok) continue;
      const body = (await resp.json()) as {
        quoteResponse?: { result?: Array<Record<string, unknown>> };
      };
      const items = body?.quoteResponse?.result ?? [];
      for (const item of items) {
        const sym = String(item.symbol ?? '').trim().toUpperCase();
        const ticker = canonical.get(sym);
        if (!ticker) continue;
        if (ticker.toUpperCase().endsWith('.NS') && String(item.currency ?? '').toUpperCase() !== 'INR') {
          continue;
        }
        const price = positivePrice(item.regularMarketPrice);
        if (price === null) continue;
        const stamp = Number(item.regularMarketTime);
        const as_of =
          Number.isFinite(stamp) && stamp > 0 ? new Date(stamp * 1000).toISOString() : '';
        results[ticker] = {
          price,
          source:
            'Yahoo Finance intraday' +
            (ticker.toUpperCase().endsWith('.NS') ? ' (not NSE official close)' : ''),
          as_of,
        };
      }
    } catch {
      continue;
    }
  }
  return results;
}

async function fetchYahooSparkBatch(
  ctx: MarketContext,
  tickers: string[],
): Promise<Record<string, QuoteItem>> {
  const eligible = tickers.filter((t) => t && !t.toUpperCase().startsWith('0P'));
  if (eligible.length < 2 || !ctx.budget.canSpend(1)) return {};
  const canonical = new Map(eligible.map((t) => [t.toUpperCase(), t]));
  const chunks: string[][] = [];
  for (let i = 0; i < eligible.length; i += 20) chunks.push(eligible.slice(i, i + 20));

  const results: Record<string, QuoteItem> = {};
  await Promise.all(
    chunks.map(async (batch) => {
      if (!ctx.budget.canSpend(1)) return;
      const qs = new URLSearchParams({
        symbols: batch.join(','),
        range: '1d',
        interval: '1d',
      });
      try {
        const resp = await ctx.budget.fetch(
          `https://query2.finance.yahoo.com/v8/finance/spark?${qs.toString()}`,
          { headers: HEADERS_JSON },
          2400,
        );
        if (!resp.ok) return;
        const payload = (await resp.json()) as Record<string, unknown>;
        const envelope = payload.spark as { result?: Array<Record<string, unknown>> } | undefined;
        const pairs: Array<[string, { close?: unknown[]; timestamp?: unknown[] }]> = [];
        if (envelope && Array.isArray(envelope.result)) {
          for (const item of envelope.result) {
            const sym = String(item.symbol ?? '');
            const responses = (item.response as Array<Record<string, unknown>>) ?? [];
            for (const series of responses) {
              const meta = (series.meta as Record<string, unknown>) ?? {};
              if (sym.toUpperCase().endsWith('.NS') && String(meta.currency ?? '').toUpperCase() !== 'INR') {
                continue;
              }
              const quoteArr = ((series.indicators as Record<string, unknown>)?.quote as Array<Record<string, unknown>>) ?? [];
              if (quoteArr[0]) {
                pairs.push([
                  sym,
                  {
                    close: quoteArr[0].close as unknown[],
                    timestamp: series.timestamp as unknown[],
                  },
                ]);
              }
            }
          }
        } else {
          for (const [k, v] of Object.entries(payload)) {
            if (v && typeof v === 'object') {
              pairs.push([k, v as { close?: unknown[]; timestamp?: unknown[] }]);
            }
          }
        }

        for (const [symRaw, item] of pairs) {
          const ticker = canonical.get(symRaw.trim().toUpperCase());
          if (!ticker) continue;
          const closes = Array.isArray(item.close) ? item.close : [];
          let price: number | null = null;
          for (let j = closes.length - 1; j >= 0; j--) {
            price = positivePrice(closes[j]);
            if (price !== null) break;
          }
          if (price === null) continue;
          const timestamps = Array.isArray(item.timestamp) ? item.timestamp : [];
          const lastTs = timestamps.length ? Number(timestamps[timestamps.length - 1]) : 0;
          const as_of =
            Number.isFinite(lastTs) && lastTs > 0 ? new Date(lastTs * 1000).toISOString() : '';
          results[ticker] = {
            price,
            source:
              'Yahoo Finance intraday' +
              (ticker.toUpperCase().endsWith('.NS') ? ' (not NSE official close)' : ''),
            as_of,
          };
        }
      } catch {
        // ignore chunk error; fallback handles missed symbols
      }
    }),
  );
  return results;
}

async function yahooChart(
  ctx: MarketContext,
  ticker: string,
  params: Record<string, string>,
  timeoutMs = 3500,
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams(params).toString();
  const hosts = ['query2.finance.yahoo.com', 'query1.finance.yahoo.com'];
  let lastError: Error | null = null;
  for (const host of hosts) {
    if (!ctx.budget.canSpend(1)) break;
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?${qs}`;
    try {
      const resp = await ctx.budget.fetch(url, { headers: HEADERS_JSON }, timeoutMs);
      if (resp.status === 429) throw new Error('Yahoo Finance rate limited requests (HTTP 429)');
      if (resp.status === 400 || resp.status === 404 || resp.status === 422) {
        throw new Error(`Yahoo ticker not found (HTTP ${resp.status})`);
      }
      if (!resp.ok) {
        lastError = new Error(`Yahoo HTTP ${resp.status}`);
        continue;
      }
      const data = (await resp.json()) as { chart?: { result?: Array<Record<string, unknown>> } };
      const res = data?.chart?.result?.[0];
      if (res) return res;
      lastError = new Error('No chart data returned');
      break;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const msg = lastError.message.toLowerCase();
      if (msg.includes('rate limited') || msg.includes('not found') || msg.includes('budget')) {
        break;
      }
    }
  }
  throw new Error(`Yahoo quote unavailable: ${lastError?.message ?? 'unknown'}`);
}

async function fetchYahooLatest(ctx: MarketContext, ticker: string): Promise<QuoteItem> {
  const extract = (info: Record<string, unknown>): { price: number | null; as_of: string } => {
    const meta = (info.meta as Record<string, unknown>) ?? {};
    if (ticker.toUpperCase().endsWith('.NS') && String(meta.currency ?? '').toUpperCase() !== 'INR') {
      throw new Error('Yahoo returned a non-INR quote for an NSE stock');
    }
    let price = positivePrice(meta.regularMarketPrice);
    if (price === null) {
      const quotes = ((info.indicators as Record<string, unknown>)?.quote as Array<Record<string, unknown>>) ?? [];
      const closes = (quotes[0]?.close as unknown[]) ?? [];
      for (let i = closes.length - 1; i >= 0; i--) {
        price = positivePrice(closes[i]);
        if (price !== null) break;
      }
    }
    const stamp = Number(meta.regularMarketTime);
    let as_of = '';
    if (Number.isFinite(stamp) && stamp > 0) {
      as_of = new Date(stamp * 1000).toISOString();
    } else {
      const ts = (info.timestamp as number[]) ?? [];
      if (ts.length) as_of = new Date(ts[ts.length - 1] * 1000).toISOString();
    }
    return { price, as_of };
  };

  let info = await yahooChart(
    ctx,
    ticker,
    { range: '1d', interval: '1d', includePrePost: 'false' },
    2400,
  );
  let { price, as_of } = extract(info);
  if (price === null && ctx.budget.canSpend(1)) {
    info = await yahooChart(
      ctx,
      ticker,
      { range: '5d', interval: '1d', includePrePost: 'false' },
      2400,
    );
    ({ price, as_of } = extract(info));
  }
  if (price === null) throw new Error('Yahoo returned no valid recent quote');
  return {
    price,
    source:
      'Yahoo Finance intraday' +
      (ticker.toUpperCase().endsWith('.NS') ? ' (not NSE official close)' : ''),
    as_of,
  };
}

async function fetchChartSeries(
  ctx: MarketContext,
  ticker: string,
  startOrd: number,
  endOrd: number,
): Promise<Record<string, number>> {
  const startEpoch = (startOrd - EPOCH_ORDINAL) * 86400;
  const endEpoch = (endOrd + 2 - EPOCH_ORDINAL) * 86400;
  const info = await yahooChart(
    ctx,
    ticker,
    {
      period1: String(startEpoch),
      period2: String(endEpoch),
      interval: '1d',
      includeAdjustedClose: 'false',
    },
    3800,
  );
  const ts = (info.timestamp as number[]) ?? [];
  const quotes = ((info.indicators as Record<string, unknown>)?.quote as Array<Record<string, unknown>>) ?? [];
  const closes = (quotes[0]?.close as (number | null)[]) ?? [];
  const utcOffset = Number((info.meta as Record<string, unknown>)?.gmtoffset ?? 0) || 0;
  const out: Record<string, number> = {};
  const len = Math.min(ts.length, closes.length);
  for (let i = 0; i < len; i++) {
    const v = closes[i];
    if (v === null || v === undefined) continue;
    const x = Number(v);
    if (Number.isFinite(x) && x > 0) {
      const dayOrd = msToDayOrdinal((Math.trunc(ts[i]) + utcOffset) * 1000);
      out[ordinalToIso(dayOrd)] = pyRound(x, 8);
    }
  }
  return out;
}

// ─── FX Rates (Yahoo Live + Frankfurter Historical) ──────────────────────────

function normFxCcy(ccy: string): [string, number] {
  const code = (ccy || '').trim().toUpperCase();
  return code === 'GBX' ? ['GBP', 0.01] : [code, 1.0];
}

export function fxCandidateSymbols(currencies: string[], base: string): string[] {
  const [dest] = normFxCcy(base);
  if (!dest) return [];
  const syms: string[] = [];
  let needDestUsd = false;
  for (const ccy of uniqueStrings(currencies)) {
    const [src] = normFxCcy(ccy);
    if (!src || src === dest) continue;
    syms.push(`${src}${dest}=X`, `${dest}${src}=X`);
    if (src !== 'USD' && dest !== 'USD') {
      needDestUsd = true;
      if (USD_QUOTE_MAJORS.has(src)) syms.push(`${src}USD=X`, `USD${src}=X`);
      else syms.push(`USD${src}=X`, `${src}USD=X`);
    }
  }
  if (needDestUsd) {
    if (USD_QUOTE_MAJORS.has(dest)) syms.push(`${dest}USD=X`, `USD${dest}=X`);
    else syms.push(`USD${dest}=X`, `${dest}USD=X`);
  }
  return uniqueStrings(syms);
}

function usdRateToCcy(code: string, quotes: Record<string, QuoteItem>): number | null {
  if (code === 'USD') return 1.0;
  if (USD_QUOTE_MAJORS.has(code)) {
    const qMaj = quotes[`${code}USD=X`];
    if (qMaj?.price) return 1.0 / qMaj.price;
    const qDir = quotes[`USD${code}=X`];
    if (qDir?.price) return qDir.price;
    return null;
  }
  const qDir = quotes[`USD${code}=X`];
  if (qDir?.price) return qDir.price;
  const qMaj = quotes[`${code}USD=X`];
  if (qMaj?.price) return 1.0 / qMaj.price;
  return null;
}

function resolveYahooFxRates(
  currencies: string[],
  base: string,
  quotes: Record<string, QuoteItem>,
): Record<string, number> {
  const [dest, destFactor] = normFxCcy(base);
  const out: Record<string, number> = {};
  if (!dest || Object.keys(quotes).length === 0) return out;
  const destPerUsd = dest !== 'USD' ? usdRateToCcy(dest, quotes) : 1.0;
  for (const ccy of currencies) {
    const [src, srcFactor] = normFxCcy(ccy);
    if (!src) continue;
    const scale = srcFactor / destFactor;
    if (src === dest) {
      out[ccy] = scale;
      continue;
    }
    let rate: number | null = null;
    const direct = quotes[`${src}${dest}=X`];
    if (direct?.price) {
      rate = direct.price * scale;
    } else if (src !== 'USD' && dest !== 'USD' && destPerUsd) {
      const srcPerUsd = usdRateToCcy(src, quotes);
      if (srcPerUsd) rate = (destPerUsd / srcPerUsd) * scale;
    }
    if (rate === null) {
      const inv = quotes[`${dest}${src}=X`];
      if (inv?.price) rate = (1.0 / inv.price) * scale;
    }
    if (rate !== null && Number.isFinite(rate) && rate > 0) {
      out[ccy] = pyRound(rate, 8);
    }
  }
  return out;
}

async function fetchFxSeriesRemote(
  ctx: MarketContext,
  ccy: string,
  base: string,
  startOrd: number,
  endOrd: number,
): Promise<Record<string, number>> {
  if (ccy === base) return {};
  const [src, srcFactor] = normFxCcy(ccy);
  const [dest, destFactor] = normFxCcy(base);
  const factor = srcFactor / destFactor;
  if (src === dest) {
    const out: Record<string, number> = {};
    for (let d = startOrd; d <= endOrd; d++) out[ordinalToIso(d)] = factor;
    return out;
  }
  const url =
    `https://api.frankfurter.dev/v1/${ordinalToIso(startOrd)}..${ordinalToIso(endOrd)}` +
    `?base=${encodeURIComponent(src)}&symbols=${encodeURIComponent(dest)}`;
  const resp = await ctx.budget.fetch(url, { headers: HEADERS_JSON }, 3500);
  if (!resp.ok) throw new Error(`Frankfurter HTTP ${resp.status}`);
  const data = (await resp.json()) as { rates?: Record<string, Record<string, number>> };
  const raw = data.rates ?? {};
  const out: Record<string, number> = {};
  for (const [day, vals] of Object.entries(raw)) {
    if (vals && Object.hasOwn(vals, dest)) {
      out[day] = Number(vals[dest]) * factor;
    }
  }
  return out;
}

function hasBusinessDay(startOrd: number, endOrd: number): boolean {
  if (startOrd > endOrd) return false;
  if (endOrd - startOrd >= 2) return true;
  for (let d = startOrd; d <= endOrd; d++) {
    if (ordinalWeekday(d) < 5) return true;
  }
  return false;
}

function computeFetchWindows(
  entry: CacheRecord | undefined,
  startOrd: number,
  endOrd: number,
  freshHours: number,
  force: boolean,
  todayOrd: number,
): Array<[number, number]> {
  if (force || !entry) return [[startOrd, endOrd]];
  const nowMs = Date.now();
  if (Object.keys(entry.values).length === 0) {
    const ageSec = (nowMs - entry.fetchedMs) / 1000;
    return ageSec > 180 ? [[startOrd, endOrd]] : [];
  }
  const windows: Array<[number, number]> = [];
  if (startOrd < entry.startOrd) {
    windows.push([startOrd, Math.min(endOrd, entry.startOrd - 1)]);
  }
  if (endOrd > entry.endOrd) {
    windows.push([Math.max(startOrd, entry.endOrd + 1), endOrd]);
  }
  const ageHours = (nowMs - entry.fetchedMs) / 3_600_000;
  if (ageHours >= freshHours && endOrd >= todayOrd - 14) {
    windows.push([Math.max(startOrd, endOrd - 10), endOrd]);
  }
  const valid = windows.filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0]);
  const combined: Array<[number, number]> = [];
  for (const [a, b] of valid) {
    if (combined.length && a <= combined[combined.length - 1][1] + 1) {
      combined[combined.length - 1][1] = Math.max(b, combined[combined.length - 1][1]);
    } else {
      combined.push([a, b]);
    }
  }
  return combined;
}

function mergeCacheRecord(
  entryIn: CacheRecord | undefined,
  windows: Array<[number, number]>,
  results: Array<Record<string, number>>,
  stampMs: number,
): CacheRecord {
  let entry = entryIn;
  if (entry && windows.length > 0) {
    const maxB = Math.max(...windows.map((w) => w[1]));
    const minA = Math.min(...windows.map((w) => w[0]));
    if (maxB < entry.startOrd - 1 || minA > entry.endOrd + 1) {
      entry = undefined;
    }
  }
  const values: Record<string, number> = entry ? { ...entry.values } : {};
  for (const chunk of results) {
    Object.assign(values, chunk);
  }
  const starts = windows.map((w) => w[0]);
  const ends = windows.map((w) => w[1]);
  if (entry) {
    starts.push(entry.startOrd);
    ends.push(entry.endOrd);
  }
  return {
    startOrd: Math.min(...starts),
    endOrd: Math.max(...ends),
    fetchedMs: stampMs,
    values,
  };
}

async function seriesRecordsWithWindows(
  ctx: MarketContext,
  keys: Record<string, string>,
  bounds: Record<string, [number, number, number | null]>,
  force: boolean,
  refreshHours: number,
  provider: (symbol: string, a: number, b: number) => Promise<Record<string, number>>,
): Promise<{ records: Record<string, CacheRecord>; errors: Record<string, string> }> {
  const result: Record<string, CacheRecord> = {};
  const errors: Record<string, string> = {};
  const symbols = Object.keys(keys);
  if (symbols.length === 0) return { records: result, errors };

  const lookup = await readCached(ctx, Object.values(keys));
  interface Job {
    symbol: string;
    key: string;
    entry: CacheRecord | undefined;
    windows: Array<[number, number]>;
    reqStart: number;
    reqEnd: number;
  }
  const jobs: Job[] = [];

  for (const symbol of symbols) {
    const key = keys[symbol];
    const [reqStart, reqEnd, expandStart] = bounds[symbol];
    const item = lookup.get(key);
    let windows =
      ctx.env.TEST_MODE === '1' && item && Object.keys(item.values).length > 0
        ? []
        : computeFetchWindows(item, reqStart, reqEnd, refreshHours, force, ctx.todayOrd);

    if (windows.length > 0 && expandStart !== null && expandStart < reqStart) {
      if (!item) {
        windows = [[expandStart, reqEnd]];
      } else if (!force) {
        windows = windows.map(([a, b]) =>
          a === reqStart && reqStart < item.startOrd ? [expandStart, b] : [a, b],
        );
      }
    }

    if (item) {
      if (Object.keys(item.values).length > 0) result[symbol] = item;
      else errors[symbol] = 'No historical data available (cached provider failure)';
    }
    if (windows.length > 0) {
      jobs.push({ symbol, key, entry: item, windows, reqStart, reqEnd });
    } else if (!item) {
      const fetchStart = expandStart !== null && expandStart < reqStart ? expandStart : reqStart;
      jobs.push({ symbol, key, entry: undefined, windows: [[fetchStart, reqEnd]], reqStart, reqEnd });
    }
  }

  if (jobs.length === 0) return { records: result, errors };

  // Prioritize uncached symbols first so partial runs converge quickly under the 38-subrequest cap
  jobs.sort((a, b) => {
    const aHas = a.entry && Object.keys(a.entry.values).length > 0 ? 1 : 0;
    const bHas = b.entry && Object.keys(b.entry.values).length > 0 ? 1 : 0;
    if (aHas !== bHas) return aHas - bHas;
    return (a.entry?.fetchedMs ?? 0) - (b.entry?.fetchedMs ?? 0);
  });

  const toSave = new Map<string, CacheRecord>();
  const stampMs = Date.now();

  await Promise.all(
    jobs.map(async (job) => {
      if (!ctx.budget.canSpend(job.windows.length)) {
        if (!result[job.symbol]) {
          errors[job.symbol] = 'Deferred to background cache refresh (subrequest budget)';
        }
        return;
      }
      const parts: Array<[[number, number], Record<string, number>]> = [];
      let failed = false;
      for (const [a, b] of job.windows) {
        try {
          const chunk = await provider(job.symbol, a, b);
          const isContiguousPre = job.entry !== undefined && b === job.entry.startOrd - 1;
          if (
            Object.keys(chunk).length === 0 &&
            job.entry &&
            Object.keys(job.entry.values).length > 0 &&
            !isContiguousPre &&
            hasBusinessDay(a, b)
          ) {
            throw new Error('No refreshed business-day data; retaining prior prices');
          }
          parts.push([[a, b], chunk]);
        } catch (err) {
          failed = true;
          errors[job.symbol] = `Market data unavailable (${err instanceof Error ? err.name : 'Error'})`;
        }
      }
      if (failed || parts.length !== job.windows.length) {
        if (!job.entry) {
          toSave.set(job.key, {
            startOrd: job.reqStart,
            endOrd: job.reqEnd,
            fetchedMs: stampMs,
            values: {},
          });
        }
        return;
      }
      parts.sort((x, y) => x[0][0] - y[0][0]);
      const updated = mergeCacheRecord(
        job.entry,
        parts.map((p) => p[0]),
        parts.map((p) => p[1]),
        stampMs,
      );
      toSave.set(job.key, updated);
      if (Object.keys(updated.values).length > 0) {
        result[job.symbol] = updated;
        delete errors[job.symbol];
      } else {
        errors[job.symbol] = 'No historical quotes available';
      }
    }),
  );

  if (toSave.size > 0) {
    await writeCached(ctx, toSave);
  }
  return { records: result, errors };
}

export async function getFxRecords(
  ctx: MarketContext,
  currencies: string[],
  base: string,
  startOrd: number,
  endOrd: number,
  force = false,
  expandStart: number | null = null,
): Promise<{ records: Record<string, CacheRecord>; errors: Record<string, string> }> {
  const names = uniqueStrings(currencies);
  const keys: Record<string, string> = {};
  const bounds: Record<string, [number, number, number | null]> = {};
  for (const ccy of names) {
    if (ccy !== base) {
      keys[ccy] = `fx:${ccy}:${base}`;
      bounds[ccy] = [startOrd, endOrd, expandStart];
    }
  }
  const fxHours = getEnvNumber(ctx.env, 'FX_REFRESH_HOURS', 12, 1);
  return seriesRecordsWithWindows(ctx, keys, bounds, force, fxHours, (ccy, a, b) =>
    fetchFxSeriesRemote(ctx, ccy, base, a, b),
  );
}

export async function getFxSeries(
  ctx: MarketContext,
  currencies: string[],
  base: string,
  startOrd: number,
  endOrd: number,
  force = false,
): Promise<{ series: Record<string, Record<string, number>>; errors: Record<string, string> }> {
  const names = uniqueStrings(currencies);
  const { records, errors } = await getFxRecords(ctx, names, base, startOrd, endOrd, force);
  const series: Record<string, Record<string, number>> = {};
  for (const [ccy, rec] of Object.entries(records)) {
    series[ccy] = { ...rec.values };
  }
  if (names.includes(base)) {
    series[base] = { [ordinalToIso(startOrd)]: 1.0 };
  }
  return { series, errors };
}

async function fetchLiveFxRates(
  ctx: MarketContext,
  currencies: string[],
  base: string,
  preloadedQuotes?: Record<string, QuoteItem>,
): Promise<Record<string, number>> {
  if (currencies.length === 0) return {};
  let quotes: Record<string, QuoteItem>;
  let resolved: Record<string, number>;
  let missing: string[];

  if (preloadedQuotes) {
    resolved = resolveYahooFxRates(currencies, base, preloadedQuotes);
    missing = currencies.filter((c) => !Object.hasOwn(resolved, c));
    if (missing.length === 0) return resolved;
    quotes = { ...preloadedQuotes };
  } else {
    const syms = fxCandidateSymbols(currencies, base);
    quotes = syms.length ? await fetchYahooSparkBatch(ctx, syms) : {};
    if (Object.keys(quotes).length === 0 && syms.length) {
      quotes = await fetchYahooBatchV7(ctx, syms);
    }
    resolved = resolveYahooFxRates(currencies, base, quotes);
    missing = currencies.filter((c) => !Object.hasOwn(resolved, c));
    if (missing.length === 0) return resolved;
  }

  if (Object.keys(quotes).length === 0 && missing.length > 0 && ctx.budget.canSpend(1)) {
    const [dest] = normFxCcy(base);
    const fallbackSyms: string[] = [];
    let needDestUsd = false;
    for (const ccy of missing) {
      const [src] = normFxCcy(ccy);
      if (!src || src === dest) continue;
      if (src !== 'USD' && dest !== 'USD') {
        needDestUsd = true;
        fallbackSyms.push(USD_QUOTE_MAJORS.has(src) ? `${src}USD=X` : `USD${src}=X`);
      } else {
        fallbackSyms.push(
          src === 'USD' || USD_QUOTE_MAJORS.has(src) ? `${src}${dest}=X` : `${dest}${src}=X`,
        );
      }
    }
    if (needDestUsd && dest !== 'USD') {
      fallbackSyms.push(USD_QUOTE_MAJORS.has(dest) ? `${dest}USD=X` : `USD${dest}=X`);
    }
    await Promise.all(
      uniqueStrings(fallbackSyms).map(async (sym) => {
        try {
          quotes[sym] = await fetchYahooLatest(ctx, sym);
        } catch {
          // ignore
        }
      }),
    );
    Object.assign(resolved, resolveYahooFxRates(missing, base, quotes));
  }
  return resolved;
}

export async function spotRates(
  ctx: MarketContext,
  currencies: string[],
  base: string,
  force = false,
  preloadedQuotes?: Record<string, QuoteItem>,
): Promise<{ rates: Record<string, number>; warnings: string[] }> {
  const [dest, destFactor] = normFxCcy(base);
  const baseU = (base || '').trim().toUpperCase();
  const rates: Record<string, number> = {};
  const warnings: string[] = [];
  const uniqueCcys = uniqueStrings(currencies);
  const spotTtlMs = getEnvNumber(ctx.env, 'SPOT_FX_CACHE_SECONDS', 300, 0) * 1000;
  const spotCacheKey = `spot:fx:${baseU}`;

  let cachedSpot: Record<string, number> | null = null;
  if (!force && !preloadedQuotes && (spotTtlMs > 0 || ctx.env.TEST_MODE === '1')) {
    const lookup = await readCached(ctx, [spotCacheKey]);
    const rec = lookup.get(spotCacheKey);
    if (rec && (ctx.env.TEST_MODE === '1' || Date.now() - rec.fetchedMs < spotTtlMs)) {
      cachedSpot = rec.values;
    }
  }

  const needLive: string[] = [];
  for (const ccy of uniqueCcys) {
    const [src, srcFactor] = normFxCcy(ccy);
    if (ccy === base || (src && src === dest)) {
      rates[ccy] = src ? srcFactor / destFactor : 1.0;
      continue;
    }
    if (cachedSpot && Object.hasOwn(cachedSpot, ccy.toUpperCase())) {
      rates[ccy] = Number(cachedSpot[ccy.toUpperCase()]);
      continue;
    }
    needLive.push(ccy);
  }

  if (needLive.length > 0 && ctx.env.TEST_MODE !== '1') {
    const live = await fetchLiveFxRates(ctx, needLive, base, preloadedQuotes);
    if (Object.keys(live).length > 0) {
      Object.assign(rates, live);
      if (spotTtlMs > 0) {
        const mergedSpot: Record<string, number> = { ...(cachedSpot ?? {}) };
        for (const [k, v] of Object.entries(live)) mergedSpot[k.toUpperCase()] = v;
        await writeCached(
          ctx,
          new Map([
            [
              spotCacheKey,
              {
                startOrd: ctx.todayOrd,
                endOrd: ctx.todayOrd,
                fetchedMs: Date.now(),
                values: mergedSpot,
              },
            ],
          ]),
        );
      }
    }
  }

  const stillMissing = uniqueCcys.filter((c) => !Object.hasOwn(rates, c));
  if (stillMissing.length > 0) {
    const { records } = await getFxRecords(
      ctx,
      stillMissing,
      base,
      ctx.todayOrd - 8,
      ctx.todayOrd,
      force,
    );
    for (const ccy of stillMissing) {
      const rec = records[ccy];
      if (rec && Object.keys(rec.values).length > 0) {
        const [ords, vals] = recordOrdArrays(rec);
        const idxR = searchSortedRight(ords, ctx.todayOrd) - 1;
        if (idxR >= 0) {
          rates[ccy] = vals[idxR];
        } else {
          warnings.push(`Latest FX unavailable: ${ccy} → ${base} (not converted).`);
        }
      } else {
        warnings.push(`Latest FX unavailable: ${ccy} → ${base} (not converted).`);
      }
    }
  }

  return { rates, warnings };
}

export async function getRefreshQuotesAndFx(
  ctx: MarketContext,
  tickers: string[],
  currencies: string[],
  base: string,
): Promise<{
  quotes: Record<string, QuoteItem>;
  errors: Record<string, string>;
  fx: { rates: Record<string, number>; warnings: string[] } | null;
}> {
  const names = uniqueStrings(tickers.map((t) => t.trim()).filter(Boolean));
  const extraSyms = currencies.length ? fxCandidateSymbols(currencies, base) : [];
  const extraSet = new Set(extraSyms);
  const quotes: Record<string, QuoteItem> = {};
  const errors: Record<string, string> = {};
  const extraHits: Record<string, QuoteItem> = {};
  const mode = nseTradingWindow(ctx) ? 'live' : 'eod';

  // 1. Check cached NSE EOD close for .NS tickers after market close
  const indian = names.filter((t) => t.toUpperCase().endsWith('.NS'));
  const checkClose = indian.length > 0 && isNseOfficialCloseEnabled(ctx.env) && mode === 'eod';
  let nsePromise: Promise<[number | null, Record<string, number>]> | null = null;
  if (checkClose) {
    const [cDay, cCloses] = await cachedNseEod(ctx);
    if (cDay !== null) {
      const asOf = ordinalToIso(cDay);
      for (const tk of indian) {
        const sym = tk.slice(0, -3).toUpperCase();
        if (Object.hasOwn(cCloses, sym)) {
          quotes[tk] = {
            price: cCloses[sym],
            source: 'NSE official closing price (EOD)',
            as_of: asOf,
          };
        }
      }
    } else if (ctx.budget.canSpend(2)) {
      nsePromise = loadLatestNseEod(ctx);
    }
  }

  let toFetch = names.filter((t) => !Object.hasOwn(quotes, t));
  const prefNse = preferNse(ctx.env);

  // 2. Tier 1: Yahoo v7 batch (100 symbols / 1 subrequest) if crumb is available
  const batchReq = uniqueStrings([
    ...(prefNse ? [] : toFetch),
    ...extraSyms,
  ]);
  if (batchReq.length >= 2 && ctx.budget.canSpend(1)) {
    const v7Hits = await fetchYahooBatchV7(ctx, batchReq);
    const stockSet = new Set(toFetch);
    for (const [sym, val] of Object.entries(v7Hits)) {
      if (stockSet.has(sym)) quotes[sym] = val;
      if (extraSet.has(sym)) extraHits[sym] = val;
    }
    toFetch = toFetch.filter((t) => !Object.hasOwn(quotes, t));
  }

  // 3. Tier 2: Crumb-free Yahoo Spark batch (20 symbols / call)
  const remExtra = extraSyms.length > 0 && Object.keys(extraHits).length === 0 ? extraSyms : [];
  const sparkStocks = toFetch.filter((t) => !prefNse && !t.toUpperCase().startsWith('0P'));
  const sparkReq = uniqueStrings([...sparkStocks, ...remExtra]);
  if (sparkReq.length >= 2 && ctx.budget.canSpend(1)) {
    const sparkHits = await fetchYahooSparkBatch(ctx, sparkReq);
    const stockSet = new Set(toFetch);
    for (const [sym, val] of Object.entries(sparkHits)) {
      if (stockSet.has(sym)) quotes[sym] = val;
      if (extraSet.has(sym)) extraHits[sym] = val;
    }
    toFetch = toFetch.filter((t) => !Object.hasOwn(quotes, t));
  }

  // 4. Tier 3: Individual /v8/finance/chart fallback for remaining symbols (e.g. 0P... funds)
  if (toFetch.length > 0) {
    await Promise.all(
      toFetch.map(async (tk) => {
        if (!ctx.budget.canSpend(1)) {
          errors[tk] = 'Deferred to next refresh (subrequest budget)';
          return;
        }
        try {
          quotes[tk] = await fetchYahooLatest(ctx, tk);
        } catch (err) {
          errors[tk] = err instanceof Error ? err.message : String(err);
        }
      }),
    );
  }

  // 5. Apply NSE EOD close if downloaded in parallel
  if (nsePromise) {
    const [day, closes] = await nsePromise;
    if (day !== null) {
      const asOf = ordinalToIso(day);
      for (const tk of indian) {
        const sym = tk.slice(0, -3).toUpperCase();
        if (Object.hasOwn(closes, sym)) {
          quotes[tk] = {
            price: closes[sym],
            source: 'NSE official closing price (EOD)',
            as_of: asOf,
          };
          delete errors[tk];
        }
      }
    }
  }

  const fx = currencies.length
    ? await spotRates(ctx, currencies, base, true, extraHits)
    : null;

  return { quotes, errors, fx };
}

// ─── Base-Currency Switch Historical FX Rates ────────────────────────────────

export async function tradeFxRates(
  ctx: MarketContext,
  rows: TradeRow[],
  base: string,
): Promise<{ rates: number[]; warnings: string[] }> {
  if (rows.length === 0) return { rates: [], warnings: [] };
  let minOrd = Infinity;
  let maxOrd = -Infinity;
  const ccys: string[] = [];
  for (const r of rows) {
    const o = msToDayOrdinal(r.trade_date_ms);
    if (o < minOrd) minOrd = o;
    if (o > maxOrd) maxOrd = o;
    ccys.push(r.trade_ccy);
  }
  const startOrd = minOrd - 6;
  const endOrd = Math.min(ctx.todayOrd, maxOrd + 1);
  const uniqueCcys = uniqueStrings(ccys);
  const { series } = await getFxSeries(ctx, uniqueCcys, base, startOrd, endOrd);

  const nDays = endOrd - startOrd + 1;
  const calOrds = new Int32Array(nDays);
  for (let i = 0; i < nDays; i++) calOrds[i] = startOrd + i;

  const byCcy = new Map<string, Float64Array>();
  const warnings: string[] = [];
  for (const ccy of uniqueCcys) {
    if (ccy === base) {
      const ones = new Float64Array(nDays);
      ones.fill(1.0);
      byCcy.set(ccy, ones);
    } else if (series[ccy] && Object.keys(series[ccy]).length > 0) {
      const days = Object.keys(series[ccy]).sort();
      const ords = new Int32Array(days.length);
      const vals = new Float64Array(days.length);
      for (let i = 0; i < days.length; i++) {
        ords[i] = isoToOrdinal(days[i]);
        vals[i] = Number(series[ccy][days[i]]);
      }
      byCcy.set(ccy, alignOrdSeries(ords, vals, calOrds, true));
    } else {
      warnings.push(`Cannot calculate historical ${ccy} → ${base} FX; base-cost calculations unavailable.`);
    }
  }

  const output = new Array<number>(rows.length).fill(NaN);
  for (let i = 0; i < rows.length; i++) {
    const arr = byCcy.get(rows[i].trade_ccy);
    if (!arr) continue;
    const idx = msToDayOrdinal(rows[i].trade_date_ms) - startOrd;
    if (idx >= 0 && idx < nDays) output[i] = arr[idx];
  }
  return { rates: output, warnings };
}

export async function cashFxRates(
  ctx: MarketContext,
  rows: CashTxnRow[],
  base: string,
): Promise<{ rates: number[]; warnings: string[] }> {
  if (rows.length === 0) return { rates: [], warnings: [] };
  const baseU = base.toUpperCase();
  let minOrd = Infinity;
  let maxOrd = -Infinity;
  const ccys: string[] = [];
  for (const r of rows) {
    const o = msToDayOrdinal(r.date_ms);
    if (o < minOrd) minOrd = o;
    if (o > maxOrd) maxOrd = o;
    ccys.push(r.foreign_ccy.toUpperCase());
  }
  const startOrd = minOrd - 6;
  const endOrd = Math.min(ctx.todayOrd, maxOrd + 1);
  const uniqueCcys = uniqueStrings(ccys);
  const { series } = await getFxSeries(ctx, uniqueCcys, baseU, startOrd, endOrd);

  const nDays = endOrd - startOrd + 1;
  const calOrds = new Int32Array(nDays);
  for (let i = 0; i < nDays; i++) calOrds[i] = startOrd + i;

  const byCcy = new Map<string, Float64Array>();
  const warnings: string[] = [];
  for (const ccy of uniqueCcys) {
    if (ccy === baseU) {
      const ones = new Float64Array(nDays);
      ones.fill(1.0);
      byCcy.set(ccy, ones);
    } else if (series[ccy] && Object.keys(series[ccy]).length > 0) {
      const days = Object.keys(series[ccy]).sort();
      const ords = new Int32Array(days.length);
      const vals = new Float64Array(days.length);
      for (let i = 0; i < days.length; i++) {
        ords[i] = isoToOrdinal(days[i]);
        vals[i] = Number(series[ccy][days[i]]);
      }
      byCcy.set(ccy, alignOrdSeries(ords, vals, calOrds, true));
    } else {
      warnings.push(`Cannot calculate historical ${ccy} → ${baseU} FX for cash transactions.`);
    }
  }

  const output = new Array<number>(rows.length).fill(NaN);
  for (let i = 0; i < rows.length; i++) {
    const arr = byCcy.get(rows[i].foreign_ccy.toUpperCase());
    if (!arr) continue;
    const idx = msToDayOrdinal(rows[i].date_ms) - startOrd;
    if (idx >= 0 && idx < nDays) output[i] = arr[idx];
  }
  return { rates: output, warnings };
}

// ─── History Revision Hashing ────────────────────────────────────────────────

export function computeInvHashInput(rows: TradeRow[]): { hashStr: string; hasNse: boolean } {
  if (rows.length === 0) return { hashStr: '', hasNse: false };
  let hasNse = false;
  const parts: string[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.ticker && r.ticker.toUpperCase().endsWith('.NS')) hasNse = true;
    parts[i] =
      `${r.trade_date_ms}|${r.asset}|${r.side}|${r.quantity}|${r.ticker}|${r.trade_ccy}|` +
      `${r.price_trade_ccy}|${r.charges_trade_ccy}|${r.stt_trade_ccy}|${r.fx_to_base}`;
  }
  return { hashStr: parts.join('\n'), hasNse };
}

export function computeCashHashInput(rows: CashTxnRow[]): string {
  if (rows.length === 0) return '';
  return rows
    .map(
      (r) =>
        `${r.date_ms}|${r.foreign_ccy}|${r.txn_type}|${r.foreign_amount}|${r.fx_rate}|${r.fee_foreign}`,
    )
    .join('\n');
}

export async function nseRevisionToken(ctx: MarketContext): Promise<string> {
  if (!isNseOfficialCloseEnabled(ctx.env)) return '';
  const days = nseReportDateOrds(ctx).filter((d) => d <= ctx.todayOrd);
  const keys = days.map((d) => 'nse:close:' + ordToYyyymmdd(d));
  const cached = await readCached(ctx, keys);
  for (const key of keys) {
    const rec = cached.get(key);
    if (rec && Object.keys(rec.values).length > 0) {
      return `${key}${new Date(rec.fetchedMs).toISOString()}`;
    }
  }
  return '';
}

export async function historyRevision(
  ctx: MarketContext,
  base: string,
  mode: string,
  invHashStr: string,
  cashHashStr: string,
  hasNse: boolean,
  nseToken: string,
): Promise<string> {
  const m = mode === 'cash' || mode === 'nav' ? mode : 'investments';
  let acc = `${m}|${base}|${ctx.todayIso}`;
  if ((m === 'investments' || m === 'nav') && invHashStr) {
    acc += `|INV:${invHashStr}`;
    if (hasNse && nseToken) acc += `|NSE:${nseToken}`;
  }
  if ((m === 'cash' || m === 'nav') && cashHashStr) {
    acc += `|CASH:${cashHashStr}`;
  }
  return sha256Hex(acc, 16); // 32 hex chars matching blake2b(digest_size=16)
}

// ─── Daily History Calculation (1:1 Port of market.py) ───────────────────────

interface DailyFifoBundle {
  uDaysOrd: Int32Array;
  assets: string[];
  qtyMat: Float64Array; // row-major (U * A)
  costMat: Float64Array; // row-major (U * A)
  cumRealizedU: Float64Array;
  allTimeRealized: number;
  tickers: string[];
  ccys: string[];
  firstHeldOrd: (number | null)[];
  lastHeldOrd: (number | null)[];
  recPx: [Int32Array, Float64Array][];
  recFx: [Int32Array, Float64Array][];
  firstTradeOrd: number;
}

interface DailyCashBundle {
  uDaysOrd: Int32Array;
  ccys: string[];
  posMat: Float64Array; // row-major (U * C)
  costMat: Float64Array; // row-major (U * C)
  cumRealizedU: Float64Array;
  allTimeRealized: number;
  recFx: Map<string, [Int32Array, Float64Array]>;
  firstCashOrd: number;
}

function ffill2dInPlace(mat: Float64Array, u: number, a: number): void {
  for (let col = 0; col < a; col++) {
    let last = 0;
    for (let row = 0; row < u; row++) {
      const idx = row * a + col;
      const v = mat[idx];
      if (Number.isNaN(v)) {
        mat[idx] = last;
      } else {
        last = v;
      }
    }
  }
}

function buildDailyFifoBundle(rows: TradeRow[]): DailyFifoBundle {
  const order = fifoOrderIndices(rows);
  const nRows = rows.length;
  const daysOrdArr = new Int32Array(nRows);
  const uniqueDaysSet = new Set<number>();
  for (let i = 0; i < nRows; i++) {
    const o = msToDayOrdinal(rows[i].trade_date_ms);
    daysOrdArr[i] = o;
    uniqueDaysSet.add(o);
  }
  const uDaysSorted = [...uniqueDaysSet].sort((a, b) => a - b);
  const uDaysOrd = Int32Array.from(uDaysSorted);
  const dayToU = new Map<number, number>();
  uDaysSorted.forEach((d, idx) => dayToU.set(d, idx));
  const nDays = uDaysOrd.length;

  const assetToCol = new Map<string, number>();
  const assets: string[] = [];
  const lotsByCol: { lots: [number, number][]; head: number }[] = [];

  for (const idx of order) {
    const a = rows[idx].asset;
    if (!assetToCol.has(a)) {
      assetToCol.set(a, assets.length);
      assets.push(a);
      lotsByCol.push({ lots: [], head: 0 });
    }
  }
  const nAssets = assets.length;
  const qtyMat = new Float64Array(nDays * nAssets);
  const costMat = new Float64Array(nDays * nAssets);
  qtyMat.fill(NaN);
  costMat.fill(NaN);
  const realizedByU = new Float64Array(nDays);

  for (const idx of order) {
    const r = rows[idx];
    const col = assetToCol.get(r.asset)!;
    const uI = dayToU.get(daysOrdArr[idx])!;
    const n = r.quantity;
    const isBuy = r.side === 'BUY';
    const gross = n * r.price_trade_ccy;
    const unit =
      ((gross + (isBuy ? r.charges_trade_ccy + r.stt_trade_ccy : -r.charges_trade_ccy - r.stt_trade_ccy)) *
        r.fx_to_base) /
      n;
    const q = lotsByCol[col];
    if (isBuy) {
      q.lots.push([n, unit]);
    } else {
      let left = n;
      let realizedDelta = 0;
      while (left > 1e-9 && q.head < q.lots.length) {
        const lot = q.lots[q.head];
        const qty = left < lot[0] ? left : lot[0];
        left -= qty;
        lot[0] -= qty;
        realizedDelta += (unit - lot[1]) * qty;
        if (lot[0] <= 1e-9) q.head++;
      }
      if (realizedDelta) realizedByU[uI] += realizedDelta;
    }
    let remQty = 0;
    let remCost = 0;
    for (let j = q.head; j < q.lots.length; j++) {
      remQty += q.lots[j][0];
      remCost += q.lots[j][0] * q.lots[j][1];
    }
    qtyMat[uI * nAssets + col] = remQty;
    costMat[uI * nAssets + col] = remCost;
  }

  ffill2dInPlace(qtyMat, nDays, nAssets);
  ffill2dInPlace(costMat, nDays, nAssets);
  const cumRealizedU = new Float64Array(nDays);
  let rAcc = 0;
  for (let i = 0; i < nDays; i++) {
    rAcc += realizedByU[i];
    cumRealizedU[i] = rAcc;
  }
  const allTimeRealized = nDays > 0 ? cumRealizedU[nDays - 1] : 0;

  // Latest ticker & trade_ccy by stable chronological trade_date_ms
  const chronoOrder = new Array<number>(nRows);
  for (let i = 0; i < nRows; i++) chronoOrder[i] = i;
  chronoOrder.sort((a, b) => rows[a].trade_date_ms - rows[b].trade_date_ms || a - b);
  const tickers = new Array<string>(nAssets).fill('');
  const ccys = new Array<string>(nAssets).fill('');
  for (const idx of chronoOrder) {
    const col = assetToCol.get(rows[idx].asset)!;
    ccys[col] = rows[idx].trade_ccy;
    if (rows[idx].ticker) tickers[col] = rows[idx].ticker;
  }

  // Recorded daily prices & FX per asset in original CSV order (keep='last')
  const recPxMaps: Map<number, number>[] = Array.from({ length: nAssets }, () => new Map());
  const recFxMaps: Map<number, number>[] = Array.from({ length: nAssets }, () => new Map());
  for (let i = 0; i < nRows; i++) {
    const col = assetToCol.get(rows[i].asset)!;
    const dOrd = daysOrdArr[i];
    recPxMaps[col].set(dOrd, rows[i].price_trade_ccy);
    recFxMaps[col].set(dOrd, rows[i].fx_to_base);
  }
  const recPx: [Int32Array, Float64Array][] = recPxMaps.map((m) => {
    const items = [...m.entries()].sort((a, b) => a[0] - b[0]);
    return [
      Int32Array.from(items.map((x) => x[0])),
      Float64Array.from(items.map((x) => x[1])),
    ];
  });
  const recFx: [Int32Array, Float64Array][] = recFxMaps.map((m) => {
    const items = [...m.entries()].sort((a, b) => a[0] - b[0]);
    return [
      Int32Array.from(items.map((x) => x[0])),
      Float64Array.from(items.map((x) => x[1])),
    ];
  });

  const firstHeldOrd: (number | null)[] = new Array(nAssets).fill(null);
  const lastHeldOrd: (number | null)[] = new Array(nAssets).fill(null);
  for (let col = 0; col < nAssets; col++) {
    let firstPos = -1;
    let lastPos = -1;
    for (let u = 0; u < nDays; u++) {
      if (qtyMat[u * nAssets + col] > 1e-9) {
        if (firstPos < 0) firstPos = u;
        lastPos = u;
      }
    }
    if (firstPos >= 0) {
      firstHeldOrd[col] = uDaysOrd[firstPos];
      if (qtyMat[(nDays - 1) * nAssets + col] > 1e-9) {
        lastHeldOrd[col] = null;
      } else {
        const closeU = Math.min(lastPos + 1, nDays - 1);
        lastHeldOrd[col] = uDaysOrd[closeU];
      }
    }
  }

  return {
    uDaysOrd,
    assets,
    qtyMat,
    costMat,
    cumRealizedU,
    allTimeRealized,
    tickers,
    ccys,
    firstHeldOrd,
    lastHeldOrd,
    recPx,
    recFx,
    firstTradeOrd: uDaysOrd[0],
  };
}

function buildDailyCashBundle(
  cashRows: CashTxnRow[],
  computed?: ComputedCashRow[],
): DailyCashBundle {
  const comp = computed ?? recomputeAverageCost(cashRows);
  const daysOrdArr = new Int32Array(comp.length);
  const uniqueDaysSet = new Set<number>();
  const ccySet = new Set<string>();
  for (let i = 0; i < comp.length; i++) {
    const o = msToDayOrdinal(comp[i].date_ms);
    daysOrdArr[i] = o;
    uniqueDaysSet.add(o);
    ccySet.add(comp[i].foreign_ccy.toUpperCase());
  }
  const uDaysSorted = [...uniqueDaysSet].sort((a, b) => a - b);
  const uDaysOrd = Int32Array.from(uDaysSorted);
  const dayToU = new Map<number, number>();
  uDaysSorted.forEach((d, idx) => dayToU.set(d, idx));
  const nDays = uDaysOrd.length;

  const ccys = [...ccySet].sort();
  const ccyToCol = new Map<string, number>();
  ccys.forEach((c, idx) => ccyToCol.set(c, idx));
  const nCcys = ccys.length;

  const posMat = new Float64Array(nDays * nCcys);
  const costMat = new Float64Array(nDays * nCcys);
  posMat.fill(NaN);
  costMat.fill(NaN);
  const realizedByU = new Float64Array(nDays);

  for (let i = 0; i < comp.length; i++) {
    const uI = dayToU.get(daysOrdArr[i])!;
    const col = ccyToCol.get(comp[i].foreign_ccy.toUpperCase())!;
    posMat[uI * nCcys + col] = comp[i].running_position;
    costMat[uI * nCcys + col] = comp[i].running_cost_base;
    realizedByU[uI] += comp[i].realized_pl_base;
  }

  ffill2dInPlace(posMat, nDays, nCcys);
  ffill2dInPlace(costMat, nDays, nCcys);
  const cumRealizedU = new Float64Array(nDays);
  let rAcc = 0;
  for (let i = 0; i < nDays; i++) {
    rAcc += realizedByU[i];
    cumRealizedU[i] = rAcc;
  }
  const allTimeRealized = nDays > 0 ? cumRealizedU[nDays - 1] : 0;

  // Recorded cash FX in original CSV order
  const recFxMaps = new Map<string, Map<number, number>>();
  for (const r of cashRows) {
    const c = r.foreign_ccy.toUpperCase();
    let m = recFxMaps.get(c);
    if (!m) {
      m = new Map();
      recFxMaps.set(c, m);
    }
    m.set(msToDayOrdinal(r.date_ms), r.fx_rate);
  }
  const recFx = new Map<string, [Int32Array, Float64Array]>();
  for (const [c, m] of recFxMaps.entries()) {
    const items = [...m.entries()].sort((a, b) => a[0] - b[0]);
    recFx.set(c, [
      Int32Array.from(items.map((x) => x[0])),
      Float64Array.from(items.map((x) => x[1])),
    ]);
  }

  return {
    uDaysOrd,
    ccys,
    posMat,
    costMat,
    cumRealizedU,
    allTimeRealized,
    recFx,
    firstCashOrd: uDaysOrd[0],
  };
}

function computeInvTickerBounds(
  bundle: DailyFifoBundle,
  activeCols: number[],
  marketStartOrd: number,
  endOrd: number,
  expandToFullHeld: boolean,
): Record<string, [number, number, number | null]> {
  const tickerBounds: Record<string, [number, number, number | null]> = {};
  for (const col of activeCols) {
    const tk = bundle.tickers[col];
    if (!tk) continue;
    const fOrd = bundle.firstHeldOrd[col];
    const lOrd = bundle.lastHeldOrd[col];
    const heldStart = fOrd !== null ? fOrd - 21 : marketStartOrd;
    const heldEnd = lOrd !== null ? Math.min(endOrd, lOrd) : endOrd;
    const reqStart = Math.min(heldEnd, Math.max(marketStartOrd, heldStart));
    const reqEnd = heldEnd;
    const expStart = expandToFullHeld && heldStart < reqStart ? heldStart : null;
    const prev = tickerBounds[tk];
    if (!prev) {
      tickerBounds[tk] = [reqStart, reqEnd, expStart];
    } else {
      const pExp = prev[2];
      const mergedExp =
        expStart !== null && pExp !== null
          ? Math.min(expStart, pExp)
          : expStart ?? pExp;
      tickerBounds[tk] = [Math.min(prev[0], reqStart), Math.max(prev[1], reqEnd), mergedExp];
    }
  }
  return tickerBounds;
}

interface DailyArraysResult {
  value: Float64Array;
  invested: Float64Array;
  cumDev: Float64Array;
  realizedTotal: number;
  warnings: string[];
  estimatedAssets: string[];
  excludedAssets: string[];
  priceCount: number;
}

async function investmentsDailyArrays(
  ctx: MarketContext,
  rows: TradeRow[],
  base: string,
  targetOrds: Int32Array,
  startOrd: number,
  endOrd: number,
  bundleIn: DailyFifoBundle | null,
  expandToFullHeld: boolean,
  preloadedPrices?: { records: Record<string, CacheRecord>; errors: Record<string, string> },
  preloadedFx?: { records: Record<string, CacheRecord>; errors: Record<string, string> },
  fxExpandStart: number | null = null,
): Promise<DailyArraysResult> {
  const n = targetOrds.length;
  const zeros = () => new Float64Array(n);
  if (rows.length === 0) {
    return {
      value: zeros(),
      invested: zeros(),
      cumDev: zeros(),
      realizedTotal: 0,
      warnings: [],
      estimatedAssets: [],
      excludedAssets: [],
      priceCount: 0,
    };
  }
  const bundle = bundleIn ?? buildDailyFifoBundle(rows);
  const nAssets = bundle.assets.length;

  const posArr = new Int32Array(n);
  const cumRealized = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = searchSortedRight(bundle.uDaysOrd, targetOrds[i]) - 1;
    posArr[i] = p;
    cumRealized[i] = p >= 0 ? bundle.cumRealizedU[p] : 0;
  }

  const activeCols: number[] = [];
  for (let col = 0; col < nAssets; col++) {
    let anyPos = false;
    for (let i = 0; i < n; i++) {
      const p = posArr[i];
      if (p >= 0 && bundle.qtyMat[p * nAssets + col] > 1e-9) {
        anyPos = true;
        break;
      }
    }
    if (anyPos) activeCols.push(col);
  }

  if (activeCols.length === 0) {
    return {
      value: zeros(),
      invested: zeros(),
      cumDev: cumRealized,
      realizedTotal: bundle.allTimeRealized,
      warnings: [],
      estimatedAssets: [],
      excludedAssets: [],
      priceCount: 0,
    };
  }

  const nAct = activeCols.length;
  const assets = activeCols.map((c) => bundle.assets[c]);
  const tickers = activeCols.map((c) => bundle.tickers[c]);
  const ccys = activeCols.map((c) => bundle.ccys[c]);
  const marketStartOrd = startOrd - 10;

  let priceRecords: Record<string, CacheRecord>;
  let priceErrors: Record<string, string>;
  let fxRecords: Record<string, CacheRecord>;
  let fxErrors: Record<string, string>;

  if (preloadedPrices && preloadedFx) {
    priceRecords = preloadedPrices.records;
    priceErrors = preloadedPrices.errors;
    fxRecords = preloadedFx.records;
    fxErrors = preloadedFx.errors;
  } else {
    const tBounds = preloadedPrices
      ? {}
      : computeInvTickerBounds(bundle, activeCols, marketStartOrd, endOrd, expandToFullHeld);
    const pKeys: Record<string, string> = {};
    for (const t of Object.keys(tBounds)) pKeys[t] = 'price:' + t;
    const fxKeysList = preloadedFx
      ? []
      : uniqueStrings(ccys)
          .filter((c) => c !== base)
          .map((c) => `fx:${c}:${base}`);
    const preloadKeys = [...Object.values(pKeys), ...fxKeysList];
    if (preloadKeys.length > 0) await readCached(ctx, preloadKeys);

    const histHours = getEnvNumber(ctx.env, 'HISTORICAL_REFRESH_HOURS', 12, 1);
    const [pRes, fRes] = await Promise.all([
      preloadedPrices
        ? Promise.resolve(preloadedPrices)
        : seriesRecordsWithWindows(ctx, pKeys, tBounds, false, histHours, (tk, a, b) =>
            fetchChartSeries(ctx, tk, a, b),
          ),
      preloadedFx
        ? Promise.resolve(preloadedFx)
        : getFxRecords(ctx, ccys, base, marketStartOrd, endOrd, false, fxExpandStart),
    ]);
    priceRecords = pRes.records;
    priceErrors = pRes.errors;
    fxRecords = fRes.records;
    fxErrors = fRes.errors;
  }

  const hasNsPrice = Object.keys(priceRecords).some((t) => t.toUpperCase().endsWith('.NS'));
  const nseOverlay = hasNsPrice ? await latestNseOverlay(ctx, endOrd) : null;

  // Align FX per unique currency
  const alignedFx = new Map<string, Float64Array>();
  const baseOnes = new Float64Array(n);
  baseOnes.fill(1.0);
  alignedFx.set(base, baseOnes);
  for (const ccy of uniqueStrings(ccys)) {
    if (ccy === base) continue;
    const rec = fxRecords[ccy];
    if (rec && Object.keys(rec.values).length > 0) {
      const [fOrds, fVals] = recordOrdArrays(rec);
      alignedFx.set(ccy, alignOrdSeries(fOrds, fVals, targetOrds, true));
    }
  }

  const alignedTickerCache = new Map<string, Float64Array>();
  const portfolioDaily = new Float64Array(n);
  const investedDaily = new Float64Array(n);
  const unrealizedDaily = new Float64Array(n);
  const estimatedAssets: string[] = [];
  const unknownAssets: string[] = [];

  for (let j = 0; j < nAct; j++) {
    const col = activeCols[j];
    const [rOrds, rVals] = bundle.recPx[col];
    const recPxCol = alignOrdSeries(rOrds, rVals, targetOrds, false);

    let marketPxCol: Float64Array | null = null;
    const tk = tickers[j];
    if (tk) {
      marketPxCol = alignedTickerCache.get(tk) ?? null;
      if (!marketPxCol) {
        const rec = priceRecords[tk];
        if (rec && Object.keys(rec.values).length > 0) {
          const [pOrds, pVals] = recordOrdArrays(rec);
          let ov: [number, number] | null = null;
          if (nseOverlay && tk.toUpperCase().endsWith('.NS')) {
            const sym = tk.slice(0, -3).toUpperCase();
            if (Object.hasOwn(nseOverlay[1], sym)) {
              ov = [nseOverlay[0], Number(nseOverlay[1][sym])];
            }
          }
          marketPxCol = alignOrdSeries(pOrds, pVals, targetOrds, false, ov);
        } else {
          marketPxCol = new Float64Array(n);
          marketPxCol.fill(NaN);
        }
        alignedTickerCache.set(tk, marketPxCol);
      }
    }

    let fxCol = alignedFx.get(ccys[j]);
    let estFlag = false;
    let unkFlag = false;
    if (!fxCol) {
      const [rfOrds, rfVals] = bundle.recFx[col];
      fxCol = alignOrdSeries(rfOrds, rfVals, targetOrds, true);
      let avail = false;
      for (let i = 0; i < n; i++) {
        if (!Number.isNaN(fxCol[i])) {
          avail = true;
          break;
        }
      }
      if (avail) estFlag = true;
      else unkFlag = true;
    }

    for (let i = 0; i < n; i++) {
      const p = posArr[i];
      if (p < 0) continue;
      const qty = bundle.qtyMat[p * nAssets + col];
      if (!(qty > 1e-9)) continue;

      const mPx = marketPxCol ? marketPxCol[i] : NaN;
      const rPx = recPxCol[i];
      const mIsNa = Number.isNaN(mPx);
      if (mIsNa && !Number.isNaN(rPx)) estFlag = true;
      const pxUsed = mIsNa ? rPx : mPx;
      if (Number.isNaN(pxUsed)) {
        unkFlag = true;
        continue;
      }
      const fxVal = fxCol[i];
      if (Number.isNaN(fxVal)) continue;

      const cost = bundle.costMat[p * nAssets + col];
      const val = qty * pxUsed * fxVal;
      portfolioDaily[i] += val;
      investedDaily[i] += cost;
      unrealizedDaily[i] += val - cost;
    }

    if (estFlag) estimatedAssets.push(assets[j]);
    if (unkFlag) unknownAssets.push(assets[j]);
  }

  const cumDev = new Float64Array(n);
  for (let i = 0; i < n; i++) cumDev[i] = unrealizedDaily[i] + cumRealized[i];

  const ccySet = new Set(ccys);
  const invFxErrors = Object.keys(fxErrors).filter((c) => ccySet.has(c));
  const warnings: string[] = [];
  if (Object.keys(priceErrors).length > 0) {
    warnings.push(`Historical quote errors for ${Object.keys(priceErrors).length} ticker(s).`);
  }
  if (invFxErrors.length > 0) {
    warnings.push(
      `Historical FX errors for ${invFxErrors.length} currency pair(s); recorded transaction FX used as an estimate where possible.`,
    );
  }
  if (estimatedAssets.length > 0) {
    warnings.push(
      'Some dates use the last trade price as an estimate where market-history quotes are missing.',
    );
  }
  if (unknownAssets.length > 0) {
    warnings.push(
      'Some assets/dates have no usable quote or FX rate and are omitted from those historical totals.',
    );
  }

  let priceCount = 0;
  for (const rec of Object.values(priceRecords)) {
    if (Object.keys(rec.values).length > 0) priceCount++;
  }

  return {
    value: portfolioDaily,
    invested: investedDaily,
    cumDev,
    realizedTotal: bundle.allTimeRealized,
    warnings,
    estimatedAssets: [...new Set(estimatedAssets)].sort(),
    excludedAssets: [...new Set(unknownAssets)].sort(),
    priceCount,
  };
}

async function cashDailyArrays(
  ctx: MarketContext,
  cashRows: CashTxnRow[],
  base: string,
  targetOrds: Int32Array,
  startOrd: number,
  endOrd: number,
  bundleIn: DailyCashBundle | null,
  preloadedFx?: { records: Record<string, CacheRecord>; errors: Record<string, string> },
  fxExpandStart: number | null = null,
): Promise<DailyArraysResult> {
  const n = targetOrds.length;
  const zeros = () => new Float64Array(n);
  if (cashRows.length === 0) {
    return {
      value: zeros(),
      invested: zeros(),
      cumDev: zeros(),
      realizedTotal: 0,
      warnings: [],
      estimatedAssets: [],
      excludedAssets: [],
      priceCount: 0,
    };
  }
  const baseU = base.toUpperCase();
  const bundle = bundleIn ?? buildDailyCashBundle(cashRows);
  const nCcys = bundle.ccys.length;

  const posArr = new Int32Array(n);
  const cumRealized = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = searchSortedRight(bundle.uDaysOrd, targetOrds[i]) - 1;
    posArr[i] = p;
    cumRealized[i] = p >= 0 ? bundle.cumRealizedU[p] : 0;
  }

  const activeCols: number[] = [];
  for (let col = 0; col < nCcys; col++) {
    let anyActive = false;
    for (let i = 0; i < n; i++) {
      const p = posArr[i];
      if (p >= 0 && Math.abs(bundle.posMat[p * nCcys + col]) > 1e-9) {
        anyActive = true;
        break;
      }
    }
    if (anyActive) activeCols.push(col);
  }

  if (activeCols.length === 0) {
    return {
      value: zeros(),
      invested: zeros(),
      cumDev: cumRealized,
      realizedTotal: bundle.allTimeRealized,
      warnings: [],
      estimatedAssets: [],
      excludedAssets: [],
      priceCount: 0,
    };
  }

  const activeCcys = activeCols.map((c) => bundle.ccys[c]);
  let fxRecords: Record<string, CacheRecord>;
  let fxErrors: Record<string, string>;
  if (preloadedFx) {
    fxRecords = preloadedFx.records;
    fxErrors = preloadedFx.errors;
  } else {
    const res = await getFxRecords(ctx, activeCcys, baseU, startOrd - 10, endOrd, false, fxExpandStart);
    fxRecords = res.records;
    fxErrors = res.errors;
  }

  const valueDaily = new Float64Array(n);
  const investedDaily = new Float64Array(n);
  const unrealizedDaily = new Float64Array(n);

  for (let j = 0; j < activeCols.length; j++) {
    const col = activeCols[j];
    const ccy = activeCcys[j];
    let fxCol: Float64Array;
    if (ccy === baseU) {
      fxCol = new Float64Array(n);
      fxCol.fill(1.0);
    } else {
      const rec = fxRecords[ccy];
      if (rec && Object.keys(rec.values).length > 0) {
        const [fOrds, fVals] = recordOrdArrays(rec);
        fxCol = alignOrdSeries(fOrds, fVals, targetOrds, true);
      } else {
        const rf = bundle.recFx.get(ccy);
        if (rf) {
          fxCol = alignOrdSeries(rf[0], rf[1], targetOrds, true);
        } else {
          fxCol = new Float64Array(n);
          fxCol.fill(NaN);
        }
      }
    }

    for (let i = 0; i < n; i++) {
      const p = posArr[i];
      if (p < 0) continue;
      const amount = bundle.posMat[p * nCcys + col];
      if (!(Math.abs(amount) > 1e-9)) continue;
      const fxVal = fxCol[i];
      if (Number.isNaN(fxVal)) continue;
      const cost = bundle.costMat[p * nCcys + col];
      const val = amount * fxVal;
      valueDaily[i] += val;
      investedDaily[i] += cost;
      unrealizedDaily[i] += val - cost;
    }
  }

  const cumDev = new Float64Array(n);
  for (let i = 0; i < n; i++) cumDev[i] = unrealizedDaily[i] + cumRealized[i];

  const activeSet = new Set(activeCcys);
  const cashFxErrs = Object.keys(fxErrors).filter((c) => activeSet.has(c));
  const warnings: string[] = [];
  if (cashFxErrs.length > 0) {
    warnings.push(
      `Historical cash FX errors for ${cashFxErrs.length} currency pair(s); recorded transaction FX used where possible.`,
    );
  }

  return {
    value: valueDaily,
    invested: investedDaily,
    cumDev,
    realizedTotal: bundle.allTimeRealized,
    warnings,
    estimatedAssets: [],
    excludedAssets: [],
    priceCount: 0,
  };
}

export interface HistoryReply {
  points: Array<{
    date: string;
    value: number;
    portfolio_value: number;
    invested: number;
  }>;
  range: string;
  mode: string;
  warnings: string[];
  estimated_assets: string[];
  excluded_assets: string[];
  price_count?: number;
  baseline: number;
  development: number;
  realized_total: number;
  source?: string;
  history_revision?: string;
}

function formatHistoryReply(
  startOrd: number,
  nDays: number,
  span: string,
  mode: string,
  rebase: boolean,
  portfolioDaily: Float64Array,
  investedDaily: Float64Array,
  cumDev: Float64Array,
  allRealized: number,
  warnings: string[],
  estimatedAssets: string[],
  excludedAssets: string[],
  priceCount: number,
): HistoryReply {
  const baseline = rebase ? cumDev[0] : 0.0;
  const maxPoints = 920;
  const step = Math.max(1, Math.ceil(nDays / maxPoints));
  const take: number[] = [];
  for (let i = 0; i < nDays; i += step) take.push(i);
  if (take[take.length - 1] !== nDays - 1) take.push(nDays - 1);

  const points = take.map((i) => ({
    date: ordinalToIso(startOrd + i),
    value: pyRound(cumDev[i] - baseline, 2),
    portfolio_value: pyRound(portfolioDaily[i], 2),
    invested: pyRound(investedDaily[i], 2),
  }));

  return {
    points,
    range: span,
    mode,
    warnings,
    estimated_assets: estimatedAssets,
    excluded_assets: excludedAssets,
    price_count: priceCount,
    baseline: pyRound(baseline, 2),
    development: pyRound(cumDev[nDays - 1] - baseline, 2),
    realized_total: pyRound(allRealized, 2),
    source:
      'Daily development (Unrealized P/L + Realized P/L) using Yahoo Finance daily closes + Frankfurter FX',
  };
}

export async function calculateHistory(
  ctx: MarketContext,
  tradeRows: TradeRow[],
  cashRows: CashTxnRow[],
  base: string,
  span: string,
  mode: string,
  cashComputed?: ComputedCashRow[],
): Promise<HistoryReply> {
  if (!Object.hasOwn(SPAN_DAYS, span)) throw new Error('Unsupported range');
  if (mode !== 'investments' && mode !== 'cash' && mode !== 'nav') {
    throw new Error('Unsupported history mode');
  }
  const emptyReply: HistoryReply = {
    points: [],
    warnings: [],
    estimated_assets: [],
    excluded_assets: [],
    range: span,
    mode,
    baseline: 0,
    development: 0,
    realized_total: 0,
  };
  const hasInv = tradeRows.length > 0;
  const hasCash = cashRows.length > 0;
  if (mode === 'investments' && !hasInv) return emptyReply;
  if (mode === 'cash' && !hasCash) return emptyReply;
  if (mode === 'nav' && !hasInv && !hasCash) return emptyReply;

  const invBundle = (mode === 'investments' || mode === 'nav') && hasInv
    ? buildDailyFifoBundle(tradeRows)
    : null;
  const cashBundle = (mode === 'cash' || mode === 'nav') && hasCash
    ? buildDailyCashBundle(cashRows, cashComputed)
    : null;

  const endOrd = ctx.todayOrd;
  const firstCandidates: number[] = [];
  if (invBundle) firstCandidates.push(invBundle.firstTradeOrd);
  if (cashBundle) firstCandidates.push(cashBundle.firstCashOrd);
  const firstOrd = Math.min(...firstCandidates);
  const spanDays = SPAN_DAYS[span];
  const startOrd = span === 'MAX' ? firstOrd : Math.max(firstOrd, endOrd - spanDays);
  if (startOrd > endOrd) return emptyReply;

  const nDays = endOrd - startOrd + 1;
  const targetOrds = new Int32Array(nDays);
  for (let i = 0; i < nDays; i++) targetOrds[i] = startOrd + i;

  const rebase = span !== 'MAX' && startOrd > firstOrd;
  const expandFull = span !== '1M';
  const fxExpandStart = expandFull ? firstOrd - 10 : null;

  if (mode === 'investments') {
    const invRes = await investmentsDailyArrays(
      ctx,
      tradeRows,
      base,
      targetOrds,
      startOrd,
      endOrd,
      invBundle,
      expandFull,
      undefined,
      undefined,
      fxExpandStart,
    );
    return formatHistoryReply(
      startOrd,
      nDays,
      span,
      mode,
      rebase,
      invRes.value,
      invRes.invested,
      invRes.cumDev,
      invRes.realizedTotal,
      invRes.warnings,
      invRes.estimatedAssets,
      invRes.excludedAssets,
      invRes.priceCount,
    );
  }

  if (mode === 'cash') {
    const cashRes = await cashDailyArrays(
      ctx,
      cashRows,
      base,
      targetOrds,
      startOrd,
      endOrd,
      cashBundle,
      undefined,
      fxExpandStart,
    );
    return formatHistoryReply(
      startOrd,
      nDays,
      span,
      mode,
      rebase,
      cashRes.value,
      cashRes.invested,
      cashRes.cumDev,
      cashRes.realizedTotal,
      cashRes.warnings,
      [],
      [],
      0,
    );
  }

  // NAV mode: gather union of active currencies & tickers once, batch-read D1 cache once
  const allCcys: string[] = [];
  const actInvCols: number[] = [];
  if (invBundle) {
    const nAssets = invBundle.assets.length;
    for (let col = 0; col < nAssets; col++) {
      for (let i = 0; i < nDays; i++) {
        const p = searchSortedRight(invBundle.uDaysOrd, targetOrds[i]) - 1;
        if (p >= 0 && invBundle.qtyMat[p * nAssets + col] > 1e-9) {
          actInvCols.push(col);
          allCcys.push(invBundle.ccys[col]);
          break;
        }
      }
    }
  }
  if (cashBundle) {
    const nCcys = cashBundle.ccys.length;
    for (let col = 0; col < nCcys; col++) {
      for (let i = 0; i < nDays; i++) {
        const p = searchSortedRight(cashBundle.uDaysOrd, targetOrds[i]) - 1;
        if (p >= 0 && Math.abs(cashBundle.posMat[p * nCcys + col]) > 1e-9) {
          allCcys.push(cashBundle.ccys[col]);
          break;
        }
      }
    }
  }

  const baseU = base.toUpperCase();
  const marketStartOrd = startOrd - 10;
  const tBounds =
    invBundle && actInvCols.length > 0
      ? computeInvTickerBounds(invBundle, actInvCols, marketStartOrd, endOrd, expandFull)
      : {};
  const pKeys: Record<string, string> = {};
  for (const t of Object.keys(tBounds)) pKeys[t] = 'price:' + t;
  const uniqueAllCcys = uniqueStrings(allCcys);
  const fxKeysList = uniqueAllCcys.filter((c) => c !== baseU).map((c) => `fx:${c}:${baseU}`);
  if (Object.keys(pKeys).length > 0 || fxKeysList.length > 0) {
    await readCached(ctx, [...Object.values(pKeys), ...fxKeysList]);
  }

  const histHours = getEnvNumber(ctx.env, 'HISTORICAL_REFRESH_HOURS', 12, 1);
  // Fetch FX first (small count, critical for both investments & cash), then prices
  const preloadedFx = fxKeysList.length
    ? await getFxRecords(ctx, uniqueAllCcys, baseU, marketStartOrd, endOrd, false, fxExpandStart)
    : { records: {}, errors: {} };
  const preloadedPrices = Object.keys(pKeys).length
    ? await seriesRecordsWithWindows(ctx, pKeys, tBounds, false, histHours, (tk, a, b) =>
        fetchChartSeries(ctx, tk, a, b),
      )
    : { records: {}, errors: {} };

  const invRes = await investmentsDailyArrays(
    ctx,
    hasInv ? tradeRows : [],
    base,
    targetOrds,
    startOrd,
    endOrd,
    invBundle,
    expandFull,
    preloadedPrices,
    preloadedFx,
  );
  const cashRes = await cashDailyArrays(
    ctx,
    hasCash ? cashRows : [],
    base,
    targetOrds,
    startOrd,
    endOrd,
    cashBundle,
    preloadedFx,
  );

  const portfolioDaily = new Float64Array(nDays);
  const investedDaily = new Float64Array(nDays);
  const cumDev = new Float64Array(nDays);
  for (let i = 0; i < nDays; i++) {
    portfolioDaily[i] = invRes.value[i] + cashRes.value[i];
    investedDaily[i] = invRes.invested[i] + cashRes.invested[i];
    cumDev[i] = invRes.cumDev[i] + cashRes.cumDev[i];
  }

  return formatHistoryReply(
    startOrd,
    nDays,
    span,
    mode,
    rebase,
    portfolioDaily,
    investedDaily,
    cumDev,
    invRes.realizedTotal + cashRes.realizedTotal,
    uniqueStrings([...invRes.warnings, ...cashRes.warnings]),
    invRes.estimatedAssets,
    invRes.excludedAssets,
    invRes.priceCount,
  );
}
