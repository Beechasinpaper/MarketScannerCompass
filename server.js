const http = require('http');
const fs = require('fs');
const path = require('path');
const marketScanner = require('./market-scanner');

const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const ROOT = __dirname;
const timeframes = new Set(['1','2','3','5','10','15']);
const signalTypes = new Set(['EARLY_DIP','BUY','EXIT']);
const latest = new Map();

function send(res, status, body, type='application/json') {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'});
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 16000) reject(new Error('Payload too large')); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
const server = http.createServer(async (req,res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res,200,{ok:true,service:'Compass Market Scanner + SLGL Compass',webhookConfigured:Boolean(WEBHOOK_SECRET),marketScanner:marketScanner.status()});
  }
  if (req.method === 'GET' && url.pathname === '/api/market/status') return send(res,200,marketScanner.status());
  if (req.method === 'GET' && url.pathname === '/api/market/clock') {
    if (!process.env.APCA_API_KEY_ID || !process.env.APCA_API_SECRET_KEY) {
      return send(res,503,{error:'Alpaca credentials are not configured.'});
    }
    try {
      const response = await fetch('https://paper-api.alpaca.markets/v2/clock', {
        headers:{'APCA-API-KEY-ID':process.env.APCA_API_KEY_ID,'APCA-API-SECRET-KEY':process.env.APCA_API_SECRET_KEY},
        signal:AbortSignal.timeout(10000)
      });
      if (!response.ok) return send(res,response.status,{error:'Could not retrieve the market clock: '+(await response.text()).slice(0,200)});
      const clock = await response.json();
      return send(res,200,{is_open:clock.is_open,timestamp:clock.timestamp,next_open:clock.next_open,next_close:clock.next_close,timezone:'America/New_York'});
    } catch(error) {
      return send(res,502,{error:'Market clock unavailable: '+error.message});
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/chart/bars') {
    const timeframe = String(url.searchParams.get('timeframe') || '1');
    const ticker = String(url.searchParams.get('symbol') || 'SLGL').trim().toUpperCase();
    if (!timeframes.has(timeframe)) return send(res,400,{error:'Unsupported timeframe.'});
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker)) return send(res,400,{error:'Invalid stock symbol.'});
    if (!process.env.APCA_API_KEY_ID || !process.env.APCA_API_SECRET_KEY) return send(res,503,{error:'Alpaca market-data credentials are not configured.'});
    try {
      const start = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const params = new URLSearchParams({timeframe:timeframe+'Min',start,limit:'1000',feed:process.env.ALPACA_DATA_FEED || 'iex',adjustment:'raw',sort:'asc'});
      const response = await fetch('https://data.alpaca.markets/v2/stocks/'+encodeURIComponent(ticker)+'/bars?'+params.toString(), {
        headers:{'APCA-API-KEY-ID':process.env.APCA_API_KEY_ID,'APCA-API-SECRET-KEY':process.env.APCA_API_SECRET_KEY},
        signal:AbortSignal.timeout(20000)
      });
      if(!response.ok) return send(res,response.status,{error:'Alpaca chart data request failed: '+(await response.text()).slice(0,240)});
      const data=await response.json();
      const bars=(data.bars || []).map(b=>({time:Math.floor(new Date(b.t).getTime()/1000),open:b.o,high:b.h,low:b.l,close:b.c,volume:b.v || 0}));
      return send(res,200,{ticker,timeframe,bars,feed:process.env.ALPACA_DATA_FEED || 'iex',updatedAt:new Date().toISOString()});
    } catch(error) {
      return send(res,502,{error:'Could not load '+ticker+' chart data: '+error.message});
    }
  }
  if (req.method === 'GET' && url.pathname === '/api/market/signals') return send(res,200,{signals:marketScanner.getSignals(),status:marketScanner.status(),updatedAt:new Date().toISOString()});
  if (req.method === 'GET' && url.pathname === '/api/market/top20') return send(res,200,{opportunities:marketScanner.getTopOpportunities(20),updatedAt:new Date().toISOString(),alertOnly:true});
  if (req.method === 'GET' && url.pathname === '/api/market/momentum') return send(res,200,{stocks:marketScanner.getTopMomentum(3),updatedAt:new Date().toISOString(),alertOnly:true,refreshSeconds:30});
  if (req.method === 'GET' && url.pathname === '/api/signals') {
    const now = Date.now();
    const ticker = String(url.searchParams.get('symbol') || 'SLGL').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker)) return send(res,400,{error:'Invalid stock symbol.'});
    const signals = {};
    for (const [key,value] of latest.entries()) {
      if (value.ticker === ticker && now - value.receivedAt <= 30*60*1000) signals[key] = value;
    }
    return send(res,200,{ticker,signals,updatedAt:new Date().toISOString(),webhookConfigured:Boolean(WEBHOOK_SECRET)});
  }
  if (req.method === 'POST' && url.pathname === '/api/webhook') {
    if (!WEBHOOK_SECRET) return send(res,503,{error:'Receiver secret is not configured on the hosting service.'});
    if (url.searchParams.get('token') !== WEBHOOK_SECRET) return send(res,401,{error:'Unauthorized'});
    try {
      const payload = JSON.parse(await readBody(req));
      const timeframe = String(payload.timeframe || '');
      const signal = String(payload.signal || '').toUpperCase();
      const ticker = String(payload.ticker || 'SLGL').toUpperCase();
      if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker) || !timeframes.has(timeframe) || !signalTypes.has(signal)) {
        return send(res,400,{error:'Expected a valid ticker, timeframe 1/2/3/5/10/15, and signal EARLY_DIP/BUY/EXIT.'});
      }
      const key = ticker + ':' + timeframe + ':' + signal;
      const item = {ticker,timeframe,signal,price:payload.price == null ? null : String(payload.price),receivedAt:Date.now(),receivedAtText:new Date().toISOString()};
      latest.set(key,item);
      return send(res,200,{ok:true,received:item});
    } catch (error) {
      return send(res,400,{error:'Invalid JSON payload.'});
    }
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(ROOT, requested);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res,404,'Not found','text/plain');
    const ext = path.extname(file);
    const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.ico':'image/x-icon'};
    res.writeHead(200,{'Content-Type':types[ext] || 'application/octet-stream'});
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  }
  return send(res,405,{error:'Method not allowed'});
});
server.listen(PORT,'0.0.0.0',()=>{
  console.log('Compass Market Scanner listening on '+PORT);
  marketScanner.start();
});
