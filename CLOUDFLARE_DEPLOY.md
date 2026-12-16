# Deploying Portfolio.Track.App on Cloudflare Workers Free + D1 ($0/month)

This guide walks you through deploying **Portfolio.Track.App** to Cloudflare Workers Free + Cloudflare D1 + Offline-First iOS PWA from **Windows (PowerShell)** or **Linux/macOS** with **$0 monthly cost** and no Mac required.

---

## Prerequisites

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up) (no paid Workers plan or add-ons needed).
- **Node.js 20+** (`node --version` and `npm --version`).
- Your two existing local CSV database files: `portfolio_trades.csv` and `cash_txns.csv` (kept outside git!).

---

## Step 1: Install dependencies & sign in to Cloudflare

From the repository root on branch `feat/cloudflare-workers-pwa`:

```bash
npm install
npx wrangler login
```

Your browser will open to authorize Wrangler with your Cloudflare account.

---

## Step 2: Create your free Cloudflare D1 database

```bash
npx wrangler d1 create portfolio-track-db
```

Wrangler will output a `database_id` UUID like:

```json
"database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

Open `wrangler.jsonc` and replace the placeholder `"database_id": "00000000-0000-0000-0000-000000000000"` with your real `database_id`.

---

## Step 3: Apply the D1 database migration

```bash
npx wrangler d1 migrations apply portfolio-track-db --remote
```

This creates the indexed tables (`users`, `portfolios`, `cash_ledgers`, `csv_revisions`, `market_cache`, `portfolio_snapshots`).

---

## Step 4: Set your required production secret (`SESSION_SECRET`)

Generate a strong random secret and store it securely in Cloudflare Workers Secrets (never in `wrangler.jsonc` or git):

**Linux / macOS / Git Bash:**
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" | npx wrangler secret put SESSION_SECRET
```

**Windows PowerShell:**
```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" | npx wrangler secret put SESSION_SECRET
```

*(Optional)* If you want Google Sign-In in addition to local username/password login, also set:
```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put PUBLIC_BASE_URL   # e.g. https://portfolio-track-app.<your-subdomain>.workers.dev
```
And add `https://portfolio-track-app.<your-subdomain>.workers.dev/auth/google/callback` to your Google OAuth Authorized Redirect URIs.

---

## Step 5: Import your two existing local CSV files into Cloudflare D1

You have **two ways** to load your existing `portfolio_trades.csv` and `cash_txns.csv` verbatim (both preserve the exact semicolon-delimited schemas):

### Option A — One-command CLI seed (fastest)

**Linux / macOS:**
```bash
node scripts/seed-d1-from-csv.mjs \
  --user yourusername \
  --password "your-strong-password" \
  --trades /path/to/portfolio_trades.csv \
  --cash /path/to/cash_txns.csv \
  --base SEK \
  --remote
```

**Windows PowerShell:**
```powershell
node scripts/seed-d1-from-csv.mjs `
  --user yourusername `
  --password "your-strong-password" `
  --trades "C:\path\to\portfolio_trades.csv" `
  --cash "C:\path\to\cash_txns.csv" `
  --base SEK `
  --remote
```

### Option B — Upload directly inside the web app

Deploy first (Step 6), create your account in the UI, open **Account → Your Data**, and upload `portfolio_trades.csv` and `cash_txns.csv` as-is.

---

## Step 6: Deploy to Cloudflare Workers Free

```bash
npx wrangler deploy
```

Wrangler deploys the Worker, binds your D1 database, uploads all `./static` assets + 91 logos + PWA icons to Cloudflare's global edge, and activates the weekday pre-warming Cron Trigger (`*/30 3-21 * * 1-5`).

Open the deployed `https://portfolio-track-app.<your-subdomain>.workers.dev` URL, sign in, and tap the **Refresh** button once to warm the initial market cache.

---

## Step 7: Install on iPhone & Verify Airplane Mode Offline Viewing

1. Open your deployed `https://...workers.dev` URL in **Safari** on your iPhone.
2. Sign in and wait 2–3 seconds for your dashboard, holdings, and development chart to finish loading (this populates IndexedDB and precaches the app shell + all 91 logos via the Service Worker).
3. Tap the Safari **Share** button (square with upward arrow) → **Add to Home Screen** → **Add**.
4. Close Safari and open **Track** from your iPhone Home Screen — it opens full-screen (`standalone`) with the Track icon.
5. **Verify Offline Mode:** Turn on **Airplane Mode** on your iPhone, force-close Track, and reopen it from your Home Screen. Your full portfolio, cash balances, holdings, logos, and development chart render immediately from IndexedDB + Service Worker Cache with zero error banners.

---

## Local Development & Verification

To test locally before deploying:

```bash
# 1. Apply local D1 migration
npm run db:migrate:local

# 2. Run local Worker (uses .wrangler/state/v3/d1)
npx wrangler dev --local --var APP_ENV:development --var SESSION_SECRET:local-dev-secret

# 3. Run the 29-check Golden Output Calculation Parity Suite
node tests/parity/seed_local_d1_market.mjs
# (in another terminal with TEST_MODE:1)
npx wrangler dev --local --port 8787 --var TEST_MODE:1 --var APP_ENV:development --var SESSION_SECRET:parity-test-secret
npm run test:parity
```

---

## Free-Tier Quota Summary ($0/month)

| Resource | Cloudflare Free Limit | Estimated Personal Usage |
|---|---|---|
| Worker Requests | 100,000 / day | ~100–500 / day |
| Worker CPU Time | 10 ms / request | `< 1 ms` on D1 snapshot hit; `~3–6 ms` on recompute |
| External Subrequests | 50 / invocation | Hard-capped at `<= 38` (live refresh ~3–10; Cron `<= 35`) |
| Concurrent Outbound Fetch | 6 / invocation | Hard-capped at `<= 5` |
| Cron Triggers | 5 / account | 1 trigger (`*/30 3-21 * * 1-5`, 38 runs/weekday) |
| D1 Row Reads | 5,000,000 / day | ~200–2,000 / day (2 CSV rows per load) |
| D1 Row Writes | 100,000 / day | ~50–500 / day |
| D1 Storage | 5 GB | ~2–10 MB (both CSVs + 5 backups + market cache) |
| Safari PWA Cache API | ~50 MB | ~2.6 MB (app shell + 91 logos + icons) |

---

## Rollback / Legacy Python App

All original Python files (`app.py`, `portfolio.py`, `cash.py`, `market.py`, `storage.py`, `render.yaml`, `.github/workflows/keep-alive.yml`) remain completely untouched on this branch, and `main` is unmodified. Once you verify Cloudflare Workers + iPhone PWA works smoothly, you can optionally pause or delete the Render service and disable `.github/workflows/keep-alive.yml`.
