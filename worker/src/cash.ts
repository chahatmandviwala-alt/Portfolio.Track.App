/**
 * 1:1 TypeScript port of cash.py.
 * Preserves exact semicolon-delimited cash_txns.csv schema and ForexTracker
 * average-cost accounting model (same-date Buy/Credit processed before Sell/Debit).
 */

import {
  formatDateOnly,
  formatDateTimeMinute,
  formatGeneralFloat,
  isoToOrdinal,
  msHasTime,
  msToDayOrdinal,
  parseCsv,
  parseCsvFloat,
  parseDateTimeMs,
  pyRound,
  serializeCsv,
  uniqueStrings,
  uuidHex,
} from './csv';
import type { RealizedRow } from './portfolio';

export const CASH_INPUT_COLS = [
  'date',
  'foreign_ccy',
  'txn_type',
  'foreign_amount',
  'fx_rate',
  'fee_foreign',
  'memo',
] as const;

const TXN_CANONICAL: Record<string, 'Buy' | 'Credit' | 'Sell' | 'Debit'> = {
  BUY: 'Buy',
  'FX BUY': 'Buy',
  CREDIT: 'Credit',
  SELL: 'Sell',
  'FX SELL': 'Sell',
  DEBIT: 'Debit',
};

export const CURRENCY_NAMES: Record<string, string> = {
  USD: 'US dollar',
  EUR: 'Euro',
  CAD: 'Canadian dollar',
  GBP: 'British pound',
  GBX: 'British pence',
  INR: 'Indian rupee',
  SEK: 'Swedish krona',
  NOK: 'Norwegian krone',
  DKK: 'Danish krone',
  CNY: 'Chinese yuan',
  JPY: 'Japanese yen',
  AUD: 'Australian dollar',
  KRW: 'South Korean won',
  CHF: 'Swiss franc',
  NZD: 'New Zealand dollar',
  SGD: 'Singapore dollar',
  HKD: 'Hong Kong dollar',
  PLN: 'Polish zloty',
  BRL: 'Brazilian real',
  MXN: 'Mexican peso',
  ZAR: 'South African rand',
};

export interface CashTxnRow {
  date_ms: number;
  foreign_ccy: string;
  txn_type: 'Buy' | 'Credit' | 'Sell' | 'Debit';
  foreign_amount: number;
  fx_rate: number;
  fee_foreign: number;
  memo: string;
  txn_id: string;
}

export interface ComputedCashRow extends CashTxnRow {
  base_amount: number;
  fee_base: number;
  realized_pl_base: number;
  running_position: number;
  running_cost_base: number;
  running_avg_cost: number;
  sale_proceeds_base: number;
  sale_cost_base: number;
}

export interface ActiveCashRecord {
  currency: string;
  amount: number;
  cost_base: number;
  avg_cost: number;
  realized: number;
}

export interface CashSummaryState {
  active_balances: ActiveCashRecord[];
  all_realized: number;
  open_currencies: string[];
}

export interface CashBalanceItem {
  currency: string;
  name: string;
  amount: number;
  avg_cost: number;
  fx_rate: number | null;
  cost_base: number;
  value: number | null;
  pnl: number | null;
  pnl_pct: number;
  realized: number;
  is_base: boolean;
  share?: number;
}

export interface CashSummary {
  balances: CashBalanceItem[];
  totals: {
    value: number;
    invested: number;
    pnl: number;
    pnl_pct: number;
    realized_total: number;
    currencies: number;
  };
  warnings: string[];
}

export function readCashTxns(csvText: string): CashTxnRow[] {
  if (!csvText || !csvText.trim()) return [];
  const parsed = parseCsv(csvText, ';');
  if (parsed.length === 0) return [];
  const header = parsed[0].map((h) => h.trim());
  const colIdx = new Map<string, number>();
  header.forEach((name, idx) => colIdx.set(name, idx));

  const required = ['date', 'foreign_ccy', 'txn_type', 'foreign_amount', 'fx_rate'];
  const missing = required.filter((c) => !colIdx.has(c)).sort();
  if (missing.length > 0) {
    throw new Error('Missing cash CSV columns: ' + missing.join(', '));
  }

  const iDate = colIdx.get('date')!;
  const iCcy = colIdx.get('foreign_ccy')!;
  const iType = colIdx.get('txn_type')!;
  const iAmt = colIdx.get('foreign_amount')!;
  const iFx = colIdx.get('fx_rate')!;
  const iFee = colIdx.get('fee_foreign') ?? -1;
  const iMemo = colIdx.get('memo') ?? -1;
  const iTxnId = colIdx.get('txn_id') ?? -1;

  const hasTxnIdCol = iTxnId >= 0;
  const seenIds = new Set<string>();
  let needsNewIds = !hasTxnIdCol;

  const badTypes = new Set<string>();
  const rows: CashTxnRow[] = [];

  for (let i = 1; i < parsed.length; i++) {
    const raw = parsed[i];
    const foreign_ccy = (raw[iCcy] ?? '').trim().toUpperCase();
    const rawType = (raw[iType] ?? '').trim();
    const mapped = TXN_CANONICAL[rawType.toUpperCase()];
    if (!mapped) {
      badTypes.add(rawType);
      continue;
    }
    const memo = iMemo >= 0 ? (raw[iMemo] ?? '').trim() : '';
    const rawAmt = parseCsvFloat(raw[iAmt]);
    const fx_rate = parseCsvFloat(raw[iFx]);
    const fee_foreign = iFee >= 0 ? parseCsvFloat(raw[iFee]) : 0;

    const date_ms = parseDateTimeMs(raw[iDate] ?? '');
    if (date_ms === null) {
      throw new Error('The cash CSV contains invalid transaction dates.');
    }
    if (!foreign_ccy || foreign_ccy.length > 4) {
      throw new Error('Every cash transaction needs a valid 3-4 letter currency code.');
    }
    if (Math.abs(rawAmt) <= 0) {
      throw new Error('Cash transaction amount must be non-zero.');
    }
    if (fx_rate <= 0) {
      throw new Error('Cash transaction FX rate must be positive.');
    }
    if (memo.length > 500) {
      throw new Error('Memo field is too long (max 500 characters).');
    }

    const inflow = mapped === 'Buy' || mapped === 'Credit';
    const foreign_amount = inflow ? Math.abs(rawAmt) : -Math.abs(rawAmt);

    const txn_id = hasTxnIdCol ? (raw[iTxnId] ?? '') : '';
    if (!needsNewIds) {
      if (!txn_id || seenIds.has(txn_id)) {
        needsNewIds = true;
      } else {
        seenIds.add(txn_id);
      }
    }

    rows.push({
      date_ms,
      foreign_ccy,
      txn_type: mapped,
      foreign_amount,
      fx_rate,
      fee_foreign,
      memo,
      txn_id,
    });
  }

  if (badTypes.size > 0) {
    throw new Error(
      'Cash transaction type must be Buy, Sell, Debit, or Credit (got: ' +
        [...badTypes].sort().join(', ') +
        ').',
    );
  }

  if (needsNewIds) {
    for (let i = 0; i < rows.length; i++) rows[i].txn_id = uuidHex();
  }
  return rows;
}

export function toCashCsv(rows: CashTxnRow[], includeIds = true): string {
  const cols = includeIds ? [...CASH_INPUT_COLS, 'txn_id'] : [...CASH_INPUT_COLS];
  if (rows.length === 0) {
    return cols.join(';') + '\n';
  }
  const anyTime = rows.some((r) => msHasTime(r.date_ms));
  const outRows: string[][] = rows.map((r) => {
    const dateStr = anyTime && msHasTime(r.date_ms)
      ? formatDateTimeMinute(r.date_ms)
      : formatDateOnly(r.date_ms);
    const baseRow = [
      dateStr,
      r.foreign_ccy,
      r.txn_type,
      formatGeneralFloat(r.foreign_amount, 10),
      formatGeneralFloat(r.fx_rate, 10),
      formatGeneralFloat(r.fee_foreign, 10),
      r.memo,
    ];
    if (includeIds) baseRow.push(r.txn_id);
    return baseRow;
  });
  return serializeCsv(cols, outRows, ';', '\n');
}

export function ensureValidCashTxn(item: Record<string, unknown>): CashTxnRow {
  const foreign_ccy = String(item.foreign_ccy ?? '').trim().toUpperCase();
  const rawType = String(item.txn_type ?? '').trim().toUpperCase();
  const txn_type = TXN_CANONICAL[rawType];
  if (!txn_type) {
    throw new Error('Transaction type must be Buy, Sell, Debit, or Credit');
  }
  const memo = String(item.memo ?? '').trim();
  if (memo.length > 500) {
    throw new Error('Memo is too long (max 500 characters)');
  }
  if (!foreign_ccy || foreign_ccy.length > 4) {
    throw new Error('Enter a valid currency code (e.g. USD, EUR, SEK)');
  }

  const parseField = (field: string, def: number): number => {
    const raw = item[field];
    const v = raw === null || raw === undefined || raw === '' ? def : Number(raw);
    if (!Number.isFinite(v)) throw new Error(`Invalid value for ${field}`);
    return v;
  };

  const rawAmount = parseField('foreign_amount', 0);
  const fx_rate = parseField('fx_rate', 1.0);
  const fee_foreign = parseField('fee_foreign', 0.0);

  const date_ms = parseDateTimeMs(String(item.date ?? ''));
  if (date_ms === null) throw new Error('Invalid transaction date');

  if (Math.abs(rawAmount) <= 0) {
    throw new Error('Amount must be greater than zero');
  }
  if (fx_rate <= 0) {
    throw new Error('FX rate must be positive');
  }

  const amt = Math.abs(rawAmount);
  const foreign_amount = txn_type === 'Buy' || txn_type === 'Credit' ? amt : -amt;
  const truncatedMs = parseDateTimeMs(formatDateTimeMinute(date_ms))!;

  return {
    date_ms: truncatedMs,
    foreign_ccy,
    txn_type,
    foreign_amount,
    fx_rate,
    fee_foreign,
    memo,
    txn_id: String(item.txn_id ?? ''),
  };
}

export function recomputeAverageCost(rows: CashTxnRow[]): ComputedCashRow[] {
  if (rows.length === 0) return [];
  const indexed = rows.map((r, idx) => ({ r, idx }));
  const txnOrder = (t: string): number => {
    const u = t.toUpperCase();
    if (u === 'BUY' || u === 'CREDIT') return 0;
    if (u === 'SELL' || u === 'DEBIT') return 1;
    return 2;
  };

  // Exact match to df.sort_values(['date', 'foreign_ccy', 'txn_order', '_orig_idx'], kind='stable')
  indexed.sort((a, b) => {
    if (a.r.date_ms !== b.r.date_ms) return a.r.date_ms - b.r.date_ms;
    if (a.r.foreign_ccy !== b.r.foreign_ccy) {
      return a.r.foreign_ccy < b.r.foreign_ccy ? -1 : 1;
    }
    const oa = txnOrder(a.r.txn_type);
    const ob = txnOrder(b.r.txn_type);
    if (oa !== ob) return oa - ob;
    return a.idx - b.idx;
  });

  const positions = new Map<string, [number, number]>();
  const out: ComputedCashRow[] = new Array(indexed.length);

  for (let i = 0; i < indexed.length; i++) {
    const r = indexed[i].r;
    const ccy = r.foreign_ccy.toUpperCase();
    let rec = positions.get(ccy);
    if (!rec) {
      rec = [0, 0];
      positions.set(ccy, rec);
    }
    const pos = rec[0];
    const cost = rec[1];

    const tUpper = r.txn_type.toUpperCase();
    const units = Math.abs(r.foreign_amount);
    const fxRate = r.fx_rate;
    const base_amount = r.foreign_amount * fxRate;
    const fee_base = r.fee_foreign * fxRate;

    let newPos: number;
    let newCost: number;
    let realizedPl = 0;
    let saleProceeds = 0;
    let saleCost = 0;

    if (tUpper === 'BUY' || tUpper === 'CREDIT') {
      newPos = pos + units;
      newCost = cost + (units * fxRate + fee_base);
    } else if (tUpper === 'SELL' || tUpper === 'DEBIT') {
      const avgCost = pos > 0 ? cost / pos : 0;
      saleCost = avgCost * units;
      saleProceeds = units * fxRate - fee_base;
      realizedPl = saleProceeds - saleCost;
      newPos = pos - units;
      newCost = cost - saleCost;
    } else {
      newPos = pos;
      newCost = cost;
    }

    rec[0] = newPos;
    rec[1] = newCost;

    out[i] = {
      ...r,
      base_amount,
      fee_base,
      realized_pl_base: realizedPl,
      running_position: newPos,
      running_cost_base: newCost,
      running_avg_cost: Math.abs(newPos) > 1e-12 ? newCost / newPos : 0,
      sale_proceeds_base: saleProceeds,
      sale_cost_base: saleCost,
    };
  }

  return out;
}

export function buildCashSummaryState(
  rows: CashTxnRow[],
  computed?: ComputedCashRow[],
): CashSummaryState {
  if (rows.length === 0) {
    return { active_balances: [], all_realized: 0, open_currencies: [] };
  }
  const comp = computed ?? recomputeAverageCost(rows);
  let allRealized = 0;
  const latestByCcy = new Map<string, [number, number, number]>();
  const realizedByCcy = new Map<string, number>();

  for (const r of comp) {
    const ccy = r.foreign_ccy.toUpperCase();
    allRealized += r.realized_pl_base;
    latestByCcy.set(ccy, [r.running_position, r.running_cost_base, r.running_avg_cost]);
    realizedByCcy.set(ccy, (realizedByCcy.get(ccy) ?? 0) + r.realized_pl_base);
  }

  const active: ActiveCashRecord[] = [];
  const openCcys: string[] = [];
  for (const [ccy, [pos, cost_base, avg_cost]] of latestByCcy.entries()) {
    if (Math.abs(pos) < 1e-9) continue;
    openCcys.push(ccy);
    active.push({
      currency: ccy,
      amount: pos,
      cost_base,
      avg_cost,
      realized: realizedByCcy.get(ccy) ?? 0,
    });
  }

  return { active_balances: active, all_realized: allRealized, open_currencies: openCcys };
}

export function summarizeCashFromState(
  state: CashSummaryState,
  base: string,
  spotFx: Record<string, number>,
): CashSummary {
  const baseU = base.toUpperCase();
  if (state.active_balances.length === 0 && Math.abs(state.all_realized) < 1e-12) {
    return {
      balances: [],
      totals: {
        value: 0,
        invested: 0,
        pnl: 0,
        pnl_pct: 0,
        realized_total: 0,
        currencies: 0,
      },
      warnings: [],
    };
  }

  const balances: CashBalanceItem[] = [];
  const warnings: string[] = [];

  for (const rec of state.active_balances) {
    const ccy = rec.currency;
    const rate = ccy === baseU ? 1.0 : Object.hasOwn(spotFx, ccy) ? spotFx[ccy] : null;
    let valBase: number | null;
    let pnlBase: number | null;
    let pnlPct: number;
    if (rate === null) {
      warnings.push(`No verified ${ccy} → ${baseU} FX rate for cash balance; excluded from valuation.`);
      valBase = null;
      pnlBase = null;
      pnlPct = 0;
    } else {
      valBase = rec.amount * rate;
      pnlBase = valBase - rec.cost_base;
      pnlPct = Math.abs(rec.cost_base) > 1e-9 ? (100 * pnlBase) / rec.cost_base : 0;
    }

    balances.push({
      currency: ccy,
      name: CURRENCY_NAMES[ccy] ?? ccy,
      amount: rec.amount,
      avg_cost: rec.avg_cost,
      fx_rate: rate,
      cost_base: rec.cost_base,
      value: valBase,
      pnl: pnlBase,
      pnl_pct: pnlPct,
      realized: rec.realized,
      is_base: ccy === baseU,
    });
  }

  let totalVal = 0;
  let totalCost = 0;
  let posValSum = 0;
  for (const b of balances) {
    totalVal += b.value || 0;
    if (b.value !== null) totalCost += b.cost_base;
    posValSum += Math.max(0, b.value || 0);
  }
  const totalPnl = totalVal - totalCost;
  for (const b of balances) {
    const v = Math.max(0, b.value || 0);
    b.share = posValSum > 1e-9 ? (100 * v) / posValSum : 0;
  }

  balances.sort((a, b) => (b.value ?? -1e18) - (a.value ?? -1e18));

  return {
    balances,
    totals: {
      value: totalVal,
      invested: totalCost,
      pnl: totalPnl,
      pnl_pct: Math.abs(totalCost) > 1e-9 ? (100 * totalPnl) / totalCost : 0,
      realized_total: pyRound(state.all_realized, 2),
      currencies: balances.length,
    },
    warnings: uniqueStrings(warnings),
  };
}

export function summarizeCash(
  rows: CashTxnRow[],
  base: string,
  spotFx: Record<string, number>,
  computed?: ComputedCashRow[],
): CashSummary {
  if (rows.length === 0) {
    return {
      balances: [],
      totals: {
        value: 0,
        invested: 0,
        pnl: 0,
        pnl_pct: 0,
        realized_total: 0,
        currencies: 0,
      },
      warnings: [],
    };
  }
  return summarizeCashFromState(buildCashSummaryState(rows, computed), base, spotFx);
}

export function realizedCashReport(
  rows: CashTxnRow[],
  base: string,
  startIso: string,
  endIso: string,
  computed?: ComputedCashRow[],
): RealizedRow[] {
  if (rows.length === 0) return [];
  const baseU = base.toUpperCase();
  const comp = computed ?? recomputeAverageCost(rows);
  const startOrd = isoToOrdinal(startIso);
  const endOrd = isoToOrdinal(endIso);

  const grouped = new Map<
    string,
    { qty: number; cost: number; proceeds: number; realized: number }
  >();

  for (const r of comp) {
    if (r.txn_type !== 'Sell' && r.txn_type !== 'Debit') continue;
    const dOrd = msToDayOrdinal(r.date_ms);
    if (dOrd < startOrd || dOrd > endOrd) continue;
    const ccyU = r.foreign_ccy.toUpperCase();
    let agg = grouped.get(ccyU);
    if (!agg) {
      agg = { qty: 0, cost: 0, proceeds: 0, realized: 0 };
      grouped.set(ccyU, agg);
    }
    agg.qty += Math.abs(r.foreign_amount);
    agg.cost += r.sale_cost_base;
    agg.proceeds += r.sale_proceeds_base;
    agg.realized += r.realized_pl_base;
  }

  const out: RealizedRow[] = [];
  for (const [ccyU, agg] of grouped.entries()) {
    if (ccyU === baseU && Math.abs(agg.realized) < 1e-6) continue;
    if (agg.qty <= 1e-9) continue;
    out.push({
      asset: ccyU,
      asset_name: CURRENCY_NAMES[ccyU] ?? ccyU,
      quantity_sold: agg.qty,
      buy_value: agg.cost,
      sell_value: agg.proceeds,
      realized: agg.realized,
      currency: baseU,
      foreign_ccy: ccyU,
      ticker: '',
      type: 'Cash',
    });
  }

  out.sort((a, b) => b.realized - a.realized);
  return out;
}
