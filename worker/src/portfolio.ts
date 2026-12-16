/**
 * 1:1 TypeScript port of portfolio.py.
 * Preserves exact CSV schema, FIFO matching, derived unit costs (with and without STT),
 * open asset extraction, holdings valuation, and realized P/L reporting.
 */

import {
  formatDateTimeMinute,
  formatGeneralFloat,
  isoToOrdinal,
  msToDayOrdinal,
  parseCsv,
  parseCsvFloat,
  parseDateTimeMs,
  pyRound,
  serializeCsv,
  uniqueStrings,
  uuidHex,
} from './csv';

export const INPUT_COLS = [
  'trade_date',
  'asset',
  'asset_type',
  'side',
  'quantity',
  'price_trade_ccy',
  'trade_ccy',
  'charges_trade_ccy',
  'stt_trade_ccy',
  'fx_to_base',
  'ticker',
  'last_price_trade_ccy',
  'last_price_base',
] as const;

export interface TradeRow {
  trade_date_ms: number;
  asset: string;
  asset_type: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  price_trade_ccy: number;
  trade_ccy: string;
  charges_trade_ccy: number;
  stt_trade_ccy: number;
  fx_to_base: number;
  ticker: string;
  last_price_trade_ccy: number;
  last_price_base: number;
  trade_id: string;
}

export interface DerivedTradeRow extends TradeRow {
  unit_trade: number;
  unit_base: number;
  unit_base_no_stt: number;
}

export interface FifoPosition {
  quantity: number;
  cost: number;
  avg: number;
}

export interface RealizedRow {
  asset: string;
  quantity_sold: number;
  buy_value: number;
  sell_value: number;
  realized: number;
  currency: string;
  ticker?: string;
  type?: string;
  asset_name?: string;
  foreign_ccy?: string;
}

export interface OpenAssetRecord {
  asset: string;
  ticker: string;
  asset_type: string;
  trade_ccy: string;
  quantity: number;
  invested_base: number;
  invested_trade: number;
  avg_trade: number;
  last_price: number | null;
}

export interface SummaryState {
  open_assets: OpenAssetRecord[];
  base_warnings: string[];
  realized_total: number;
  open_tickers: string[];
  open_currencies: string[];
}

export interface HoldingSummary {
  asset: string;
  ticker: string;
  type: string;
  currency: string;
  quantity: number;
  ltp: number | null;
  avg: number;
  value_trade: number;
  invested_trade: number;
  pnl_trade: number;
  pnl_trade_pct: number;
  value: number | null;
  invested: number;
  pnl: number | null;
  estimated: boolean;
  share?: number;
}

export interface PortfolioSummary {
  holdings: HoldingSummary[];
  totals: {
    value: number;
    invested: number;
    pnl: number;
    pnl_pct: number;
    assets: number;
  };
  warnings: string[];
}

export function readTrades(csvText: string): TradeRow[] {
  if (!csvText || !csvText.trim()) return [];
  const parsed = parseCsv(csvText, ';');
  if (parsed.length === 0) return [];
  const header = parsed[0].map((h) => h.trim());
  const colIdx = new Map<string, number>();
  header.forEach((name, idx) => colIdx.set(name, idx));

  const required = INPUT_COLS.slice(0, 10);
  const missing = required.filter((c) => !colIdx.has(c)).sort();
  if (missing.length > 0) {
    throw new Error('Missing CSV columns: ' + missing.join(', '));
  }

  const iDate = colIdx.get('trade_date')!;
  const iAsset = colIdx.get('asset')!;
  const iType = colIdx.get('asset_type')!;
  const iSide = colIdx.get('side')!;
  const iQty = colIdx.get('quantity')!;
  const iPrice = colIdx.get('price_trade_ccy')!;
  const iCcy = colIdx.get('trade_ccy')!;
  const iCharges = colIdx.get('charges_trade_ccy')!;
  const iStt = colIdx.get('stt_trade_ccy')!;
  const iFx = colIdx.get('fx_to_base')!;
  const iTicker = colIdx.get('ticker') ?? -1;
  const iLastPx = colIdx.get('last_price_trade_ccy') ?? -1;
  const iLastBase = colIdx.get('last_price_base') ?? -1;
  const iTradeId = colIdx.get('trade_id') ?? -1;

  const hasTradeIdCol = iTradeId >= 0;
  const seenIds = new Set<string>();
  let needsNewIds = !hasTradeIdCol;

  const rows: TradeRow[] = new Array(parsed.length - 1);
  for (let i = 1; i < parsed.length; i++) {
    const raw = parsed[i];
    const asset = (raw[iAsset] ?? '').trim();
    const asset_type = (raw[iType] ?? '').trim();
    const sideRaw = (raw[iSide] ?? '').trim().toUpperCase();
    const trade_ccy = (raw[iCcy] ?? '').trim().toUpperCase();
    const ticker = iTicker >= 0 ? (raw[iTicker] ?? '').trim() : '';

    const quantity = parseCsvFloat(raw[iQty]);
    const price_trade_ccy = parseCsvFloat(raw[iPrice]);
    const charges_trade_ccy = parseCsvFloat(raw[iCharges]);
    const stt_trade_ccy = parseCsvFloat(raw[iStt]);
    const fx_to_base = parseCsvFloat(raw[iFx]);
    const last_price_trade_ccy = iLastPx >= 0 ? parseCsvFloat(raw[iLastPx]) : 0;
    const last_price_base = iLastBase >= 0 ? parseCsvFloat(raw[iLastBase]) : 0;

    const trade_date_ms = parseDateTimeMs(raw[iDate] ?? '');
    if (trade_date_ms === null) {
      throw new Error('The CSV contains invalid trade dates.');
    }
    if (sideRaw !== 'BUY' && sideRaw !== 'SELL') {
      throw new Error('Trade side must be BUY or SELL.');
    }
    if (quantity <= 0 || price_trade_ccy < 0) {
      throw new Error('Quantity must be positive and prices nonnegative.');
    }
    if (charges_trade_ccy < 0 || stt_trade_ccy < 0) {
      throw new Error('Fees and tax cannot be negative.');
    }
    if (fx_to_base <= 0) {
      throw new Error('FX to base must be positive.');
    }
    if (!asset || !trade_ccy) {
      throw new Error('Every trade needs an asset and currency.');
    }
    if (asset.length > 120 || ticker.length > 60 || trade_ccy.length > 4) {
      throw new Error('Asset, ticker, or trade-currency field is too long.');
    }

    const trade_id = hasTradeIdCol ? (raw[iTradeId] ?? '') : '';
    if (!needsNewIds) {
      if (!trade_id || seenIds.has(trade_id)) {
        needsNewIds = true;
      } else {
        seenIds.add(trade_id);
      }
    }

    rows[i - 1] = {
      trade_date_ms,
      asset,
      asset_type,
      side: sideRaw,
      quantity,
      price_trade_ccy,
      trade_ccy,
      charges_trade_ccy,
      stt_trade_ccy,
      fx_to_base,
      ticker,
      last_price_trade_ccy,
      last_price_base,
      trade_id,
    };
  }

  if (needsNewIds) {
    for (let i = 0; i < rows.length; i++) rows[i].trade_id = uuidHex();
  }
  return rows;
}

export function toCsv(rows: TradeRow[], includeIds = true): string {
  const cols = includeIds ? [...INPUT_COLS, 'trade_id'] : [...INPUT_COLS];
  if (rows.length === 0) {
    return cols.join(';') + '\n';
  }
  const outRows: string[][] = rows.map((r) => {
    const baseRow = [
      formatDateTimeMinute(r.trade_date_ms),
      r.asset,
      r.asset_type,
      r.side,
      formatGeneralFloat(r.quantity, 10),
      formatGeneralFloat(r.price_trade_ccy, 10),
      r.trade_ccy,
      formatGeneralFloat(r.charges_trade_ccy, 10),
      formatGeneralFloat(r.stt_trade_ccy, 10),
      formatGeneralFloat(r.fx_to_base, 10),
      r.ticker,
      formatGeneralFloat(r.last_price_trade_ccy, 10),
      formatGeneralFloat(r.last_price_base, 10),
    ];
    if (includeIds) baseRow.push(r.trade_id);
    return baseRow;
  });
  return serializeCsv(cols, outRows, ';', '\n');
}

export function ensureValidTrade(item: Record<string, unknown>): TradeRow {
  const str = (k: string) => String(item[k] ?? '').trim();
  const asset = str('asset');
  const asset_type = str('asset_type');
  const sideRaw = str('side').toUpperCase();
  const trade_ccy = str('trade_ccy').toUpperCase();
  const ticker = str('ticker');

  const parseField = (field: string): number => {
    const raw = item[field];
    const v = raw === null || raw === undefined || raw === '' ? (field === 'fx_to_base' ? 1 : 0) : Number(raw);
    if (!Number.isFinite(v)) throw new Error(`Invalid value for ${field}`);
    return v;
  };

  const quantity = parseField('quantity');
  const price_trade_ccy = parseField('price_trade_ccy');
  const charges_trade_ccy = parseField('charges_trade_ccy');
  const stt_trade_ccy = parseField('stt_trade_ccy');
  const fx_to_base = parseField('fx_to_base');
  const last_price_trade_ccy = parseField('last_price_trade_ccy');
  const last_price_base = parseField('last_price_base');

  const trade_date_ms = parseDateTimeMs(String(item.trade_date ?? ''));
  if (trade_date_ms === null) throw new Error('Invalid date');

  if (sideRaw !== 'BUY' && sideRaw !== 'SELL') {
    throw new Error('Side must be BUY or SELL');
  }
  if (!asset || !trade_ccy || quantity <= 0 || price_trade_ccy < 0) {
    throw new Error('Asset, currency, positive quantity and nonnegative price are required');
  }
  if (asset.length > 120 || ticker.length > 60 || trade_ccy.length > 4) {
    throw new Error('Asset, ticker, or currency field is too long');
  }
  if (charges_trade_ccy < 0 || stt_trade_ccy < 0 || fx_to_base <= 0) {
    throw new Error('Charges and STT must be nonnegative; FX must be positive');
  }

  // Match Python strftime('%Y-%m-%d %H:%M') truncation to minute
  const truncatedMs = parseDateTimeMs(formatDateTimeMinute(trade_date_ms))!;

  return {
    trade_date_ms: truncatedMs,
    asset,
    asset_type,
    side: sideRaw,
    quantity,
    price_trade_ccy,
    trade_ccy,
    charges_trade_ccy,
    stt_trade_ccy,
    fx_to_base,
    ticker,
    last_price_trade_ccy,
    last_price_base,
    trade_id: String(item.trade_id ?? ''),
  };
}

export function derived(rows: TradeRow[], fxByTrade?: number[]): DerivedTradeRow[] {
  return rows.map((r, i) => {
    const n = r.quantity;
    const price = r.price_trade_ccy;
    const fees = r.charges_trade_ccy;
    const stt = r.stt_trade_ccy;
    const fx = fxByTrade ? fxByTrade[i] : r.fx_to_base;
    const isBuy = r.side === 'BUY';
    const gross = n * price;
    const unit_trade = (gross + (isBuy ? fees : -fees)) / n;
    const unit_base = ((gross + (isBuy ? fees + stt : -fees - stt)) * fx) / n;
    const unit_base_no_stt = ((gross + (isBuy ? fees : -fees)) * fx) / n;
    return { ...r, unit_trade, unit_base, unit_base_no_stt };
  });
}

export function fifoOrderIndices(rows: TradeRow[]): number[] {
  const n = rows.length;
  const order = new Array<number>(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => {
    const ra = rows[a];
    const rb = rows[b];
    if (ra.trade_date_ms !== rb.trade_date_ms) return ra.trade_date_ms - rb.trade_date_ms;
    const sa = ra.side === 'BUY' ? 0 : 1;
    const sb = rb.side === 'BUY' ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return a - b;
  });
  return order;
}

export function fifo(
  rows: DerivedTradeRow[],
  unitCol: 'unit_trade' | 'unit_base' | 'unit_base_no_stt',
  startIso?: string | null,
  endIso?: string | null,
): { positions: Map<string, FifoPosition>; realized: RealizedRow[]; warnings: string[] } {
  if (rows.length === 0) {
    return { positions: new Map(), realized: [], warnings: [] };
  }
  const order = fifoOrderIndices(rows);
  const hasRange = Boolean(startIso || endIso);
  const startOrd = startIso ? isoToOrdinal(startIso) : null;
  const endOrd = endIso ? isoToOrdinal(endIso) : null;

  interface AssetState {
    lots: [number, number][];
    lotHead: number;
    totalRealized: number;
    totalBuy: number;
    totalSell: number;
    sold: number;
    firstCcy: string;
    warns: string[];
  }

  const states = new Map<string, AssetState>();
  for (const idx of order) {
    const row = rows[idx];
    let st = states.get(row.asset);
    if (!st) {
      st = {
        lots: [],
        lotHead: 0,
        totalRealized: 0,
        totalBuy: 0,
        totalSell: 0,
        sold: 0,
        firstCcy: row.trade_ccy,
        warns: [],
      };
      states.set(row.asset, st);
    }
    const n = row.quantity;
    const unit = row[unitCol];
    if (row.side === 'BUY') {
      st.lots.push([n, unit]);
      continue;
    }
    let left = n;
    let inRange = true;
    if (hasRange) {
      const dOrd = msToDayOrdinal(row.trade_date_ms);
      inRange = (startOrd === null || dOrd >= startOrd) && (endOrd === null || dOrd <= endOrd);
    }
    while (left > 1e-9 && st.lotHead < st.lots.length) {
      const lot = st.lots[st.lotHead];
      const qty = left < lot[0] ? left : lot[0];
      left -= qty;
      lot[0] -= qty;
      if (inRange) {
        st.totalRealized += (unit - lot[1]) * qty;
        st.totalBuy += lot[1] * qty;
        st.totalSell += unit * qty;
        st.sold += qty;
      }
      if (lot[0] <= 1e-9) {
        st.lotHead++;
      }
    }
    if (left > 1e-6) {
      st.warns.push(
        `${row.asset}: sell exceeds earlier buys by ${formatGeneralFloat(left, 6)} units (unmatched amount excluded from FIFO P/L).`,
      );
    }
  }

  const positions = new Map<string, FifoPosition>();
  const realized: RealizedRow[] = [];
  const warnings: string[] = [];

  for (const [asset, st] of states.entries()) {
    if (st.warns.length) warnings.push(...st.warns);
    let rem = 0;
    let cost = 0;
    for (let j = st.lotHead; j < st.lots.length; j++) {
      rem += st.lots[j][0];
      cost += st.lots[j][0] * st.lots[j][1];
    }
    positions.set(asset, { quantity: rem, cost, avg: rem ? cost / rem : 0 });
    if (st.sold > 1e-9) {
      realized.push({
        asset,
        quantity_sold: st.sold,
        buy_value: st.totalBuy,
        sell_value: st.totalSell,
        realized: st.totalRealized,
        currency: st.firstCcy,
      });
    }
  }

  return { positions, realized, warnings };
}

function extractLastPrices(rows: TradeRow[], targetAssets: Set<string>): Map<string, number> {
  const out = new Map<string, number>();
  if (rows.length === 0 || targetAssets.size === 0) return out;
  for (const r of rows) {
    if (targetAssets.has(r.asset) && r.last_price_trade_ccy > 0) {
      out.set(r.asset, r.last_price_trade_ccy);
    }
  }
  return out;
}

export function buildSummaryState(rows: TradeRow[]): SummaryState {
  if (rows.length === 0) {
    return { open_assets: [], base_warnings: [], realized_total: 0, open_tickers: [], open_currencies: [] };
  }
  const dd = derived(rows);
  const { positions: pb, realized: rb, warnings: w } = fifo(dd, 'unit_base');
  const { positions: pt } = fifo(dd, 'unit_trade');

  let realizedSum = 0;
  for (const r of rb) realizedSum += r.realized;
  const realized_total = pyRound(realizedSum, 2);

  const openNames: string[] = [];
  for (const [asset, rec] of pb.entries()) {
    if (rec.quantity > 1e-6) openNames.push(asset);
  }
  if (openNames.length === 0) {
    return {
      open_assets: [],
      base_warnings: uniqueStrings(w),
      realized_total,
      open_tickers: [],
      open_currencies: [],
    };
  }

  const openSet = new Set(openNames);
  const lastCcy = new Map<string, string>();
  const lastType = new Map<string, string>();
  const lastPrice = new Map<string, number>();
  const bestTicker = new Map<string, [number, string]>();

  for (const r of rows) {
    if (!openSet.has(r.asset)) continue;
    lastCcy.set(r.asset, r.trade_ccy);
    lastType.set(r.asset, r.asset_type);
    if (r.last_price_trade_ccy > 0) {
      lastPrice.set(r.asset, r.last_price_trade_ccy);
    }
    if (r.ticker) {
      const prev = bestTicker.get(r.asset);
      if (!prev || r.trade_date_ms >= prev[0]) {
        bestTicker.set(r.asset, [r.trade_date_ms, r.ticker]);
      }
    }
  }

  const records: OpenAssetRecord[] = [];
  const symbols = new Set<string>();
  const openCcys: string[] = [];
  const seenCcys = new Set<string>();

  for (const asset of openNames) {
    const rec = pb.get(asset)!;
    const tRec = pt.get(asset);
    const tk = bestTicker.get(asset)?.[1] ?? '';
    if (tk) symbols.add(tk);
    const tCcy = lastCcy.get(asset) ?? '';
    if (tCcy && !seenCcys.has(tCcy)) {
      seenCcys.add(tCcy);
      openCcys.push(tCcy);
    }
    records.push({
      asset,
      ticker: tk,
      asset_type: lastType.get(asset) ?? '',
      trade_ccy: tCcy,
      quantity: rec.quantity,
      invested_base: rec.cost,
      invested_trade: tRec ? tRec.cost : 0,
      avg_trade: tRec ? tRec.avg : 0,
      last_price: lastPrice.has(asset) ? lastPrice.get(asset)! : null,
    });
  }

  return {
    open_assets: records,
    base_warnings: uniqueStrings(w),
    realized_total,
    open_tickers: [...symbols].sort(),
    open_currencies: openCcys,
  };
}

export function refreshSummaryStatePrices(state: SummaryState, rows: TradeRow[]): SummaryState {
  if (state.open_assets.length === 0) return state;
  const target = new Set(state.open_assets.map((r) => r.asset));
  const latestPx = extractLastPrices(rows, target);
  return {
    ...state,
    open_assets: state.open_assets.map((rec) => ({
      ...rec,
      last_price: latestPx.has(rec.asset) ? latestPx.get(rec.asset)! : null,
    })),
  };
}

export function summarizeFromState(
  state: SummaryState,
  base: string,
  spotFx: Record<string, number>,
): PortfolioSummary {
  if (state.open_assets.length === 0 && state.base_warnings.length === 0) {
    return {
      holdings: [],
      totals: { value: 0, invested: 0, pnl: 0, pnl_pct: 0, assets: 0 },
      warnings: [],
    };
  }

  const holdings: HoldingSummary[] = [];
  const warnings = [...state.base_warnings];

  for (const rec of state.open_assets) {
    const tradeCcy = rec.trade_ccy;
    const rate = Object.hasOwn(spotFx, tradeCcy) ? spotFx[tradeCcy] : null;
    if (rate === null) {
      warnings.push(`No verified ${tradeCcy} → ${base} FX rate. ${rec.asset} excluded from market value.`);
    }
    const lastPrice = rec.last_price;
    const est = lastPrice === null;
    const tradeCost = rec.invested_trade;
    let tradeValue: number;
    if (est) {
      tradeValue = tradeCost;
      warnings.push(`${rec.asset}: latest price missing; using trade-currency cost basis as estimate.`);
    } else {
      tradeValue = rec.quantity * lastPrice;
    }
    const baseValue = rate !== null ? tradeValue * rate : null;
    const invest = rec.invested_base;
    const gainTrade = tradeValue - tradeCost;
    holdings.push({
      asset: rec.asset,
      ticker: rec.ticker,
      type: rec.asset_type,
      currency: tradeCcy,
      quantity: rec.quantity,
      ltp: lastPrice,
      avg: rec.avg_trade,
      value_trade: tradeValue,
      invested_trade: tradeCost,
      pnl_trade: gainTrade,
      pnl_trade_pct: tradeCost ? (100 * gainTrade) / tradeCost : 0,
      value: baseValue,
      invested: invest,
      pnl: baseValue !== null ? baseValue - invest : null,
      estimated: est,
    });
  }

  let total = 0;
  let invested = 0;
  for (const h of holdings) {
    total += h.value || 0;
    if (h.value !== null) invested += h.invested;
  }
  for (const h of holdings) {
    h.share = total ? (100 * (h.value || 0)) / total : 0;
  }
  holdings.sort((a, b) => (b.value || 0) - (a.value || 0));

  return {
    holdings,
    totals: {
      value: total,
      invested,
      pnl: total - invested,
      pnl_pct: invested ? (100 * (total - invested)) / invested : 0,
      assets: holdings.length,
    },
    warnings: uniqueStrings(warnings),
  };
}

export function summarize(
  rows: TradeRow[],
  base: string,
  spotFx: Record<string, number>,
): PortfolioSummary {
  if (rows.length === 0) {
    return {
      holdings: [],
      totals: { value: 0, invested: 0, pnl: 0, pnl_pct: 0, assets: 0 },
      warnings: [],
    };
  }
  return summarizeFromState(buildSummaryState(rows), base, spotFx);
}

export function realizedReport(
  rows: TradeRow[],
  base: string,
  mode: string,
  startIso: string,
  endIso: string,
): {
  rows: RealizedRow[];
  total: number | null;
  warnings: string[];
  mode: string;
  currency: string | null;
} {
  if (mode !== 'base' && mode !== 'trade') {
    throw new Error('Invalid reporting currency');
  }
  const unit: 'unit_trade' | 'unit_base' | 'unit_base_no_stt' =
    mode === 'trade' ? 'unit_trade' : base.toUpperCase() === 'INR' ? 'unit_base_no_stt' : 'unit_base';
  const { realized, warnings } = fifo(derived(rows), unit, startIso, endIso);
  realized.sort((a, b) => b.realized - a.realized);
  const total = mode === 'base' ? realized.reduce((acc, x) => acc + x.realized, 0) : null;
  return {
    rows: realized,
    total,
    warnings: uniqueStrings(warnings),
    mode,
    currency: mode === 'base' ? base : null,
  };
}
