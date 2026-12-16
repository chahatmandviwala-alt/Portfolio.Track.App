/**
 * Authentication, signed HttpOnly session cookies (Web Crypto HMAC-SHA256),
 * PBKDF2-SHA256 password hashing (100,000 iterations — Cloudflare Workers Web Crypto max),
 * CSRF Origin/Referer verification, and optional Google OAuth2/OIDC sign-in.
 */

import type { Env } from './storage';

const SESSION_COOKIE = 'track_session';
const OAUTH_STATE_COOKIE = 'track_oauth_state';
const SESSION_MAX_AGE = 60 * 60 * 24 * 14; // 14 days
const PBKDF2_ITERATIONS = 100_000;

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return fromBase64(b64);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function getSessionSecret(env: Env): string {
  const secret = env.SESSION_SECRET || 'local-dev-only-not-for-production-change-this';
  if (env.APP_ENV === 'production' && secret.startsWith('local-dev-only')) {
    throw new Error('Production requires a strong SESSION_SECRET secret');
  }
  return secret;
}

export async function hashPassword(
  password: string,
  saltBytes?: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<{ saltB64: string; hashEncoded: string }> {
  const salt = saltBytes ?? crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  const hashB64 = toBase64(new Uint8Array(derived));
  return {
    saltB64: toBase64(salt),
    hashEncoded: `pbkdf2_sha256$${iterations}$${hashB64}`,
  };
}

export async function verifyPassword(
  password: string,
  saltB64: string,
  storedHash: string,
): Promise<boolean> {
  try {
    const salt = fromBase64(saltB64);
    let iterations = PBKDF2_ITERATIONS;
    let expectedB64 = storedHash;
    if (storedHash.startsWith('pbkdf2_sha256$')) {
      const parts = storedHash.split('$');
      if (parts.length !== 3) return false;
      iterations = Math.min(100_000, Math.max(1000, parseInt(parts[1], 10) || PBKDF2_ITERATIONS));
      expectedB64 = parts[2];
    }
    const { hashEncoded } = await hashPassword(password, salt, iterations);
    const actualB64 = hashEncoded.split('$')[2];
    return constantTimeEqual(fromBase64(actualB64), fromBase64(expectedB64));
  } catch {
    return false;
  }
}

async function hmacSign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

export function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get('cookie') || '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = v;
    }
  }
  return out;
}

export async function signToken(secret: string, obj: Record<string, unknown>, maxAgeSec: number): Promise<string> {
  const data = { ...obj, exp: Math.floor(Date.now() / 1000) + maxAgeSec };
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

export async function verifyToken(secret: string, token: string): Promise<Record<string, unknown> | null> {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = await hmacSign(secret, payload);
  try {
    if (!constantTimeEqual(fromBase64Url(sig), fromBase64Url(expectedSig))) return null;
    const obj = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as Record<string, unknown>;
    if (typeof obj.exp === 'number' && obj.exp < Math.floor(Date.now() / 1000)) return null;
    return obj;
  } catch {
    return null;
  }
}

export async function getSessionUser(request: Request, env: Env): Promise<string | null> {
  const cookies = parseCookies(request);
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  const obj = await verifyToken(getSessionSecret(env), raw);
  return typeof obj?.user === 'string' && obj.user ? obj.user : null;
}

export async function buildSessionCookie(
  request: Request,
  env: Env,
  userKey: string | null,
): Promise<string> {
  const isHttps = new URL(request.url).protocol === 'https:' || env.APP_ENV === 'production';
  const secureFlag = isHttps ? '; Secure' : '';
  if (!userKey) {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
  }
  const token = await signToken(getSessionSecret(env), { user: userKey }, SESSION_MAX_AGE);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secureFlag}`;
}

export async function buildOAuthStateCookie(
  request: Request,
  env: Env,
  stateVal: string | null,
): Promise<string> {
  const isHttps = new URL(request.url).protocol === 'https:' || env.APP_ENV === 'production';
  const secureFlag = isHttps ? '; Secure' : '';
  if (!stateVal) {
    return `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
  }
  const token = await signToken(getSessionSecret(env), { state: stateVal }, 600);
  return `${OAUTH_STATE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secureFlag}`;
}

export async function verifyOAuthStateCookie(
  request: Request,
  env: Env,
  expectedState: string,
): Promise<boolean> {
  const cookies = parseCookies(request);
  const raw = cookies[OAUTH_STATE_COOKIE];
  if (!raw) return false;
  const obj = await verifyToken(getSessionSecret(env), raw);
  return typeof obj?.state === 'string' && obj.state === expectedState;
}

export function checkOrigin(request: Request): void {
  const reqHost = request.headers.get('host') || new URL(request.url).host;
  const origin = request.headers.get('origin');
  if (origin) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new HttpError(403, 'Cross-origin write refused');
    }
    if (parsed.host !== reqHost || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new HttpError(403, 'Cross-origin write refused');
    }
  } else {
    const ref = request.headers.get('referer');
    if (ref) {
      let parsed: URL;
      try {
        parsed = new URL(ref);
      } catch {
        throw new HttpError(403, 'Cross-origin write refused');
      }
      if (parsed.host !== reqHost) {
        throw new HttpError(403, 'Cross-origin write refused');
      }
    }
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
