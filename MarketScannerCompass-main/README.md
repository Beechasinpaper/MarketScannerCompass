# Compass Market Scanner

SLGL Compass plus a market-wide, alert-only US-equity scanner.

## What it does

- Preserves the SLGL TradingView chart and 18 multi-timeframe alert conditions.
- Loads active, tradable US-equity symbols listed on NYSE, NASDAQ, AMEX and major US venues from Alpaca.
- Rotates through the full symbol universe in batches rather than making one oversized request.
- Builds 1-, 2-, 3-, 5-, 10- and 15-minute signals from Alpaca one-minute bars.
- Flags EARLY BREAKOUT, CONFIRMED BUY, UPTREND RIDER, EXIT WATCH and MOMENTUM SURGE conditions.
- Maintains separate Alpaca most-active and market-mover shortlists.
- Adds a dedicated Top 3 Money Movers board for fresh (bar timestamp within 10 minutes) 1/2/3/5-minute momentum candidates, ranked from scanned technical bars only; unscanned shortlist seeds are excluded.
- Filters the momentum board for positive recent movement, relative volume of at least 1.2x, Compass score of at least 50, no active EXIT condition, and RSI not above 78; flags elevated RSI as a reversal-watch warning.
- Displays signal strength scores (0–100) for ranking setups, not as a prediction or guarantee.
- Never places, changes, or cancels orders.

## Railway environment variables

In Railway, open the service → Variables and add:

| Variable | Value |
|---|---|
| `APCA_API_KEY_ID` | Your Alpaca API key ID |
| `APCA_API_SECRET_KEY` | Your Alpaca secret key |
| `ALPACA_DATA_FEED` | `iex` |
| `SCANNER_ENABLED` | `true` |
| `SCANNER_BATCH_SIZE` | `80` |
| `SCANNER_INTERVAL_MS` | `60000` |

Keep the secret key private. Never paste it into GitHub, website code, screenshots, or chat. The existing SLGL TradingView webhook also uses `WEBHOOK_SECRET`; keep that configured separately if you use TradingView webhooks.

## API endpoints

- `GET /api/health` — service and scanner configuration
- `GET /api/market/status` — Alpaca connection, universe size, rotation estimate and last scan status
- `GET /api/market/signals` — latest market-wide scanner alerts
- `GET /api/signals` — existing SLGL TradingView webhook alerts
- `POST /api/webhook?token=YOUR_SECRET` — existing authenticated SLGL webhook receiver

## Important coverage notes

The scanner refreshes the active-equity universe periodically and scans it in rotating batches. It is not a simultaneous, tick-by-tick scan of every listed stock: the status endpoint reports the estimated time to complete one full rotation. The default batch size and interval are configurable in Railway. Alpaca's data-feed entitlement determines which trades/bars are available; the IEX feed is not consolidated SIP coverage. A full-universe rotation may take a long time, and short-lived moves can occur between a symbol's scans. The dashboard must not describe this as instant or guaranteed coverage.

The scanner uses recent one-minute bars and aggregates them into the six requested timeframes. Technical signals can be late, false, or absent. Scores rank the conditions in the current scan; they are not probabilities or investment advice. Verify data coverage, alerts and signal behavior with paper testing before relying on them.

## Deploy

Railway is connected to the GitHub `main` branch and should automatically deploy after commits. After adding the variables above, check `/api/health` and `/api/market/status` on your Railway domain. The market scanner will not start until both Alpaca credentials are present.
