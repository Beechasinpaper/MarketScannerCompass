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
  if (req.method === 'GET' && url.pathname === '/api/market/signals') return send(res,200,{signals:marketScanner.getSignals(),status:marketScanner.status(),updatedAt:new Date().toISOString()});
  if (req.method === 'GET' && url.pathname === '/api/signals') {
    const now = Date.now();
    const signals = {};
    for (const [key,value] of latest.entries()) {
      if (now - value.receivedAt <= 30*60*1000) signals[key] = value;
    }
    return send(res,200,{ticker:'SLGL',signals,updatedAt:new Date().toISOString(),webhookConfigured:Boolean(WEBHOOK_SECRET)});
  }
  if (req.method === 'POST' && url.pathname === '/api/webhook') {
    if (!WEBHOOK_SECRET) return send(res,503,{error:'Receiver secret is not configured on the hosting service.'});
    if (url.searchParams.get('token') !== WEBHOOK_SECRET) return send(res,401,{error:'Unauthorized'});
    try {
      const payload = JSON.parse(await readBody(req));
      const timeframe = String(payload.timeframe || '');
      const signal = String(payload.signal || '').toUpperCase();
      const ticker = String(payload.ticker || 'SLGL').toUpperCase();
      if (ticker !== 'SLGL' || !timeframes.has(timeframe) || !signalTypes.has(signal)) {
        return send(res,400,{error:'Expected ticker SLGL, timeframe 1/2/3/5/10/15, and signal EARLY_DIP/BUY/EXIT.'});
      }
      const key = timeframe + ':' + signal;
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
