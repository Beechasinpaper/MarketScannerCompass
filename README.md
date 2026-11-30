# SLGL Compass starter

This starter is a simple static dashboard with an embedded TradingView chart and a companion Pine Script indicator.

## Upload to GitHub
1. Extract this ZIP on your computer or phone.
2. In your `slgl-compass` GitHub repository, choose **Add file → Upload files**.
3. Upload `index.html`, `SLGL_COMPASS.pine`, `Dockerfile`, and `Caddyfile` (and this README if desired).
4. Commit the changes.

## Publish with Railway
1. Sign in at https://railway.com using your GitHub account.
2. Create a new project and choose **Deploy from GitHub repo**.
3. Select `slgl-compass`.
4. After deployment, open the service's Settings and generate a public domain.

## Important limitations
- The embedded TradingView chart's data availability/delay depends on TradingView and exchange entitlements.
- The Pine Script is a separate indicator; add it to your TradingView chart in Pine Editor.
- This starter does not ingest TradingView alerts, provide native push notifications, or connect to Robinhood.
- It does not place trades. Use Robinhood manually and paper-test signals before relying on them.
