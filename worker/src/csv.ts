/**
 * Shared CSV, number formatting (%.10g), banker's rounding, and UTC-naive date helpers
 * matching Python's csv / pandas / numpy behavior 1:1.
 */

export const DAY_MS = 86_400_000;
// Python date(1970, 1, 1).toordinal() === 719163
export const EPOCH_ORDINAL = 719163;

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function withUtf8Bom(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(3 + body.length);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(body, 3);
  return out;
}

/** RFC 4180 CSV parser supporting custom delimiter (';' or ','), quotes, and CRLF/LF. */
export function parseCsv(rawText: string, delimiter = ';'): string[][] {
  const text = stripBom(rawText);
  if (!text) return [];

  // Fast path: when the CSV has no quotes (99.9% of trade/cash CSVs), use V8's native split
  if (!text.includes('"')) {
    const lines = text.split('\n');
    const rows: string[][] = [];
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (!line) continue;
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      if (!line || (line.length < 4 && !line.trim())) continue;
      rows.push(line.split(delimiter));
    }
    return rows;
  }

  // RFC 4180 quote-aware parser using slice-based extraction
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    if (text[i] === '"') {
      i++;
      let field = '';
      let segStart = i;
      while (i < n) {
        if (text[i] === '"') {
          field += text.slice(segStart, i);
          if (i + 1 < n && text[i + 1] === '"') {
            field += '"';
            i += 2;
            segStart = i;
          } else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      row.push(field);
      if (i < n && text[i] === delimiter) {
        i++;
        if (i === n) row.push('');
      } else if (i < n && (text[i] === '\r' || text[i] === '\n')) {
        if (text[i] === '\r' && i + 1 < n && text[i + 1] === '\n') i += 2;
        else i++;
        if (!(row.length === 1 && row[0].trim() === '')) rows.push(row);
        row = [];
      }
    } else {
      const segStart = i;
      while (i < n && text[i] !== delimiter && text[i] !== '\r' && text[i] !== '\n') i++;
      row.push(text.slice(segStart, i));
      if (i < n && text[i] === delimiter) {
        i++;
        if (i === n) row.push('');
      } else {
        if (i < n) {
          if (text[i] === '\r' && i + 1 < n && text[i + 1] === '\n') i += 2;
          else i++;
        }
        if (!(row.length === 1 && row[0].trim() === '')) rows.push(row);
        row = [];
      }
    }
  }
  if (row.length > 0 && !(row.length === 1 && row[0].trim() === '')) rows.push(row);
  return rows;
}

export function escapeCsvField(val: string, delimiter = ';'): string {
  if (
    val.includes(delimiter) ||
    val.includes('"') ||
    val.includes('\n') ||
    val.includes('\r')
  ) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function serializeCsv(
  headers: string[],
  rows: string[][],
  delimiter = ';',
  lineTerminator = '\n',
): string {
  const lines: string[] = [headers.map((h) => escapeCsvField(h, delimiter)).join(delimiter)];
  for (const r of rows) {
    lines.push(r.map((c) => escapeCsvField(c, delimiter)).join(delimiter));
  }
  return lines.join(lineTerminator) + lineTerminator;
}

/** Format a number matching Python's `'%.10g' % val` (or `%.6g` when sig=6). */
export function formatGeneralFloat(v: number, sig = 10): string {
  if (!Number.isFinite(v)) return '';
  if (v === 0) return '0';
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  // Use toExponential(sig - 1) to round to exact significant digits first
  const expStr = abs.toExponential(sig - 1);
  const [mantissa, expPart] = expStr.split('e');
  const exp = parseInt(expPart, 10);

  if (exp < -4 || exp >= sig) {
    // Scientific notation with stripped trailing zeros & 2-digit padded exponent
    const cleanMantissa = mantissa.replace(/\.?0+$/, '');
    const expSign = exp >= 0 ? '+' : '-';
    const expAbs = String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${cleanMantissa}e${expSign}${expAbs}`;
  }

  // Fixed-point representation without trailing decimal zeros
  const digits = mantissa.replace('.', '');
  if (exp >= 0) {
    const intLen = exp + 1;
    if (intLen >= digits.length) {
      return sign + digits + '0'.repeat(intLen - digits.length);
    }
    const intPart = digits.slice(0, intLen);
    const fracPart = digits.slice(intLen).replace(/0+$/, '');
    return fracPart ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
  } else {
    const leadingZeros = -exp - 1;
    const fracPart = ('0'.repeat(leadingZeros) + digits).replace(/0+$/, '');
    return `${sign}0.${fracPart}`;
  }
}

const _f64Buf = new ArrayBuffer(8);
const _f64View = new DataView(_f64Buf);

/**
 * Exact CPython-compatible round(x, digits) using IEEE 754 binary64 decomposition.
 * Matches Python's exact decimal conversion (dtoa) + round-half-to-even on every float64.
 */
export function pyRound(x: number, digits = 0): number {
  if (!Number.isFinite(x) || x === 0) return 0;
  const neg = x < 0;
  const abs = Math.abs(x);

  // Fast path: when scaled value is far from a .5 boundary, avoid BigInt overhead.
  if (digits >= 0 && digits <= 8 && abs < 1e12) {
    const factor = Math.pow(10, digits);
    const scaled = abs * factor;
    const frac = scaled - Math.floor(scaled);
    if (Math.abs(frac - 0.5) > 1e-7) {
      const r = Math.round(scaled) / factor;
      return neg ? -r : r;
    }
  }

  // Exact IEEE 754 binary64 bit decomposition: abs = mantissa * 2^exp2
  _f64View.setFloat64(0, abs, false);
  const bits = _f64View.getBigUint64(0, false);
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const rawFrac = bits & 0xfffffffffffffn;
  const mantissa = rawExp === 0 ? rawFrac : (1n << 52n) | rawFrac;
  const exp2 = rawExp === 0 ? -1074 : rawExp - 1075;

  // Represent abs * 10^digits = num / den exactly
  let num = mantissa;
  let den = 1n;
  if (exp2 >= 0) num <<= BigInt(exp2);
  else den <<= BigInt(-exp2);

  if (digits >= 0) num *= 10n ** BigInt(digits);
  else den *= 10n ** BigInt(-digits);

  let q = num / den;
  const rem = num % den;
  const twiceRem = rem << 1n;
  if (twiceRem > den || (twiceRem === den && (q & 1n) === 1n)) {
    q += 1n;
  }

  if (q === 0n) return 0;
  const qStr = q.toString();
  let res: number;
  if (digits > 0) {
    if (qStr.length <= digits) {
      res = Number(`0.${'0'.repeat(digits - qStr.length)}${qStr}`);
    } else {
      const split = qStr.length - digits;
      res = Number(`${qStr.slice(0, split)}.${qStr.slice(split)}`);
    }
  } else if (digits < 0) {
    res = Number(qStr + '0'.repeat(-digits));
  } else {
    res = Number(qStr);
  }
  return neg ? -res : res;
}

/** Parse numeric string (replacing comma decimal with dot) returning 0 on NaN like pandas. */
export function parseCsvFloat(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (!raw) return 0;
  if (raw.indexOf(',') < 0) {
    const n = +raw;
    return Number.isFinite(n) ? n : 0;
  }
  const n = +raw.replace(/,/g, '.');
  return Number.isFinite(n) ? n : 0;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validYmd(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  const maxD = mo === 2 && ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : DAYS_IN_MONTH[mo];
  return d <= maxD;
}

function dig2(s: string, idx: number): number {
  const a = s.charCodeAt(idx) - 48;
  const b = s.charCodeAt(idx + 1) - 48;
  return a >= 0 && a <= 9 && b >= 0 && b <= 9 ? a * 10 + b : -1;
}

function dig4(s: string, idx: number): number {
  const hi = dig2(s, idx);
  const lo = dig2(s, idx + 2);
  return hi >= 0 && lo >= 0 ? hi * 100 + lo : -1;
}

/** Parse naive datetime string into UTC epoch milliseconds (matching pandas.to_datetime). */
export function parseDateTimeMs(raw: string): number | null {
  if (!raw) return null;
  const len = raw.length;

  // Ultra-fast path: exact 'YYYY-MM-DD' (len 10) or 'YYYY-MM-DD HH:MM' / 'YYYY-MM-DDTHH:MM' (len 16)
  if ((len === 10 || len === 16) && raw.charCodeAt(4) === 45 && raw.charCodeAt(7) === 45) {
    const y = dig4(raw, 0);
    const mo = dig2(raw, 5);
    const d = dig2(raw, 8);
    if (y >= 1900 && validYmd(y, mo, d)) {
      if (len === 10) return Date.UTC(y, mo - 1, d);
      const sep = raw.charCodeAt(10);
      if ((sep === 32 || sep === 84) && raw.charCodeAt(13) === 58) {
        const hh = dig2(raw, 11);
        const mm = dig2(raw, 14);
        if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
          return Date.UTC(y, mo - 1, d, hh, mm);
        }
      }
    }
  }

  const s = raw.trim();
  if (!s) return null;

  // Fallback: YYYY-MM-DD[ T]HH:MM[:SS]
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?)?$/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const hh = m[4] ? Number(m[4]) : 0, mm = m[5] ? Number(m[5]) : 0, ss = m[6] ? Number(m[6]) : 0;
    if (validYmd(y, mo, d) && hh <= 23 && mm <= 59 && ss <= 59) {
      return Date.UTC(y, mo - 1, d, hh, mm, ss);
    }
    return null;
  }

  // Fallback: YYYY/MM/DD [HH:MM]
  m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const hh = m[4] ? Number(m[4]) : 0, mm = m[5] ? Number(m[5]) : 0, ss = m[6] ? Number(m[6]) : 0;
    if (validYmd(y, mo, d) && hh <= 23 && mm <= 59 && ss <= 59) {
      return Date.UTC(y, mo - 1, d, hh, mm, ss);
    }
    return null;
  }

  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

export function formatDateTimeMinute(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const dt = new Date(ms);
  return (
    `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())} ` +
    `${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}`
  );
}

export function formatDateOnly(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function msHasTime(ms: number): boolean {
  const dt = new Date(ms);
  return dt.getUTCHours() !== 0 || dt.getUTCMinutes() !== 0;
}

/** Convert UTC-naive timestamp ms to Python date.toordinal() integer. */
export function msToDayOrdinal(ms: number): number {
  return Math.floor(ms / DAY_MS) + EPOCH_ORDINAL;
}

/** Convert ISO date 'YYYY-MM-DD' to Python date.toordinal() integer. */
export function isoToOrdinal(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) throw new Error(`Invalid ISO date: ${iso}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.floor(ms / DAY_MS) + EPOCH_ORDINAL;
}

/** Convert Python date.toordinal() integer to 'YYYY-MM-DD'. */
export function ordinalToIso(ord: number): string {
  const ms = (ord - EPOCH_ORDINAL) * DAY_MS;
  return formatDateOnly(ms);
}

/** Day of week matching Python date.weekday(): Mon=0 .. Sun=6. */
export function ordinalWeekday(ord: number): number {
  const ms = (ord - EPOCH_ORDINAL) * DAY_MS;
  const jsDay = new Date(ms).getUTCDay(); // Sun=0..Sat=6
  return (jsDay + 6) % 7;
}

export function todayIsoUtc(): string {
  return formatDateOnly(Date.now());
}

export function uuidHex(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

export async function sha256Hex(text: string, byteLen?: number): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(hashBuf);
  const limit = byteLen ? Math.min(byteLen, bytes.length) : bytes.length;
  let out = '';
  for (let i = 0; i < limit; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function uniqueStrings(items: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of items) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}
