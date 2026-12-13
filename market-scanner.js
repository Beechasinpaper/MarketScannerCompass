// Compass Market Scanner — alert-only Alpaca market-data scanner.
// Rotates through the full active US-equity universe in bounded batches.
// One-minute bars are aggregated into 1/2/3/5/10/15-minute signals.
const API = 'https://data.alpaca.markets';
const TRADING_API = 'https://paper-api.alpaca.markets';
const FEED = process.env.ALPACA_DATA_FEED || 'iex';
const BATCH_SIZE = Math.max(20, Math.min(100, Number(process.env.SCANNER_BATCH_SIZE || 80)));
const INTERVAL_MS = Math.max(30000, Number(process.env.SCANNER_INTERVAL_MS || 60000));
const TIMEFRAMES = [1, 2, 3, 5, 10, 15];
const MIN_STOCK_PRICE = 20;
const EXCHANGES = new Set(['NYSE', 'NASDAQ', 'AMEX', 'ARCA', 'NYSEARCA', 'BATS']);
const SIGNALS = new Map();
const OPPORTUNITIES = new Map();
const SHORT_TERM_MOMENTUM = new Map();
const emitted = new Map();
let symbols = [];
let cursor = 0;
let running = false;
let timer = null;
let lastCycleAt = null;
let lastError = null;
let lastBatchCount = 0;
let batchesScanned = 0;
let mostActive = [];
let movers = [];
let priorityCursor = 0;

function headers() {
  return {
    'APCA-API-KEY-ID': process.env.APCA_API_KEY_ID || '',
    'APCA-API-SECRET-KEY': process.env.APCA_API_SECRET_KEY || '',
    'Accept': 'application/json'
  };
}
function configured() {
  return Boolean(process.env.APCA_API_KEY_ID && process.env.APCA_API_SECRET_KEY);
}
async function getJson(url) {
  const response = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error('Alpaca request failed (' + response.status + '): ' + (await response.text()).slice(0, 240));
  return response.json();
}
async function refreshUniverse() {
  const assets = await getJson(TRADING_API + '/v2/assets?status=active&asset_class=us_equity');
  symbols = assets
    .filter(a => a.tradable && EXCHANGES.has(String(a.exchange || '').toUpperCase()) && /^[A-Z][A-Z0-9.-]{0,5}$/.test(a.symbol || ''))
    .map(a => a.symbol);
  symbols = [...new Set(symbols)].sort();
  cursor = symbols.length ? cursor % symbols.length : 0;
  return symbols.length;
}
async function refreshShortlists() {
  const [active, move] = await Promise.allSettled([
    getJson(API + '/v1beta1/screener/stocks/most-actives?by=volume&top=50'),
    getJson(API + '/v1beta1/screener/stocks/movers?top=50')
  ]);
  const activeSymbols = active.status === 'fulfilled' ? (active.value.most_actives || []).map(x => x.symbol).filter(Boolean) : [];
  const moverSymbols = move.status === 'fulfilled' ? [...(move.value.gainers || []), ...(move.value.losers || [])].map(x => x.symbol).filter(Boolean) : [];
  const candidates = [...new Set([...activeSymbols, ...moverSymbols])];
  if (!candidates.length) { mostActive = []; movers = []; return; }
  try {
    const params = new URLSearchParams({symbols:candidates.join(','),feed:FEED});
    const data = await getJson(API + '/v2/stocks/trades/latest?' + params.toString());
    const trades = data.trades || {};
    const eligible = new Set(Object.entries(trades)
      .filter(([, trade]) => Number(trade && trade.p) >= MIN_STOCK_PRICE)
      .map(([symbol]) => symbol));
    mostActive = activeSymbols.filter(symbol => eligible.has(symbol));
    movers = moverSymbols.filter(symbol => eligible.has(symbol));
  } catch (error) {
    // Fail closed: do not seed either watchlist when current prices cannot be verified.
    mostActive = [];
    movers = [];
  }
}
async function fetchBars(batch) {
  const start = new Date(Date.now() - 400 * 60000).toISOString();
  let token = '';
  const all = {};
  do {
    const params = new URLSearchParams({
      symbols: batch.join(','),
      timeframe: '1Min',
      start,
      limit: '10000',
      feed: FEED,
      adjustment: 'raw',
      sort: 'asc'
    });
    if (token) params.set('page_token', token);
    const data = await getJson(API + '/v2/stocks/bars?' + params.toString());
    for (const [symbol, rows] of Object.entries(data.bars || {})) all[symbol] = (all[symbol] || []).concat(rows);
    token = data.next_page_token || '';
  } while (token);
  return all;
}
function aggregate(rows, minutes) {
  const buckets = new Map();
  for (const b of rows) {
    const t = Math.floor(new Date(b.t).getTime() / (minutes * 60000));
    const v = buckets.get(t);
    if (!v) buckets.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 });
    else { v.h = Math.max(v.h, b.h); v.l = Math.min(v.l, b.l); v.c = b.c; v.v += b.v || 0; }
  }
  return [...buckets.values()].sort((a,b) => a.t - b.t);
}
function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let out = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  for (let i=period;i<values.length;i++) out = values[i]*k + out*(1-k);
  return out;
}
function rsi(values, period=14) {
  if (values.length <= period) return null;
  let gains=0, losses=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1]; if(d>0)gains+=d;else losses-=d;}
  let avgG=gains/period, avgL=losses/period;
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1];avgG=(avgG*(period-1)+Math.max(d,0))/period;avgL=(avgL*(period-1)+Math.max(-d,0))/period;}
  if(avgL===0)return 100;
  return 100-(100/(1+avgG/avgL));
}
function analyze(symbol, rows, timeframe) {
  const bars = aggregate(rows, timeframe);
  if (bars.length < 25) return null;
  const closes=bars.map(b=>b.c), vols=bars.map(b=>b.v);
  const last=bars[bars.length-1], prev=bars[bars.length-2];
  const fast=ema(closes,9), slow=ema(closes,21), strength=rsi(closes);
  const avgVol=vols.slice(-21,-1).reduce((a,b)=>a+b,0)/20;
  const volRatio=avgVol>0?last.v/avgVol:0;
  const high20=Math.max(...bars.slice(-21,-1).map(b=>b.h));
  const nearHigh=last.c >= high20*0.985;
  const bullish=fast!==null && slow!==null && fast>slow && last.c>fast;
  const rising=last.c>prev.c && strength!==null && strength>(rsi(closes.slice(0,-1)) ?? 0);
  const change5=bars.length>5?((last.c/bars[bars.length-6].c)-1)*100:0;
  const trueRanges=bars.slice(-15).map((bar,index,window)=>{
    const prior=window[index-1];
    return prior?Math.max(bar.h-bar.l,Math.abs(bar.h-prior.c),Math.abs(bar.l-prior.c)):bar.h-bar.l;
  });
  const atr=trueRanges.length>1?trueRanges.slice(1).reduce((sum,value)=>sum+value,0)/(trueRanges.length-1):null;
  let score=0;
  if(bullish)score+=25;
  if(strength!==null && strength>=55 && strength<=75)score+=15;
  if(volRatio>=1.5)score+=20; else if(volRatio>=1.2)score+=10;
  if(nearHigh)score+=15;
  if(rising)score+=10;
  if(change5>0)score+=Math.min(15,change5*5);
  score=Math.max(0,Math.min(100,Math.round(score)));
  const out=[];
  if(nearHigh && volRatio>=1.5 && rising) out.push({type:'EARLY_BREAKOUT',label:'EARLY BREAKOUT'});
  if(bullish && strength>=52 && volRatio>=1.25 && rising) out.push({type:'BUY',label:'CONFIRMED BUY'});
  if(bullish && strength>=50) out.push({type:'UPTREND',label:'UPTREND RIDER'});
  const weak=(fast!==null && slow!==null && last.c<fast && fast<slow) || (strength!==null && strength<45 && last.c<prev.c);
  if(weak) out.push({type:'EXIT',label:'EXIT WATCH'});
  if(change5>=2 && volRatio>=2) out.push({type:'MOMENTUM_SURGE',label:'MOMENTUM SURGE'});
  return {symbol,timeframe,price:last.c,atr:atr===null?null:Number(atr.toFixed(4)),change5:Number(change5.toFixed(2)),volumeRatio:Number(volRatio.toFixed(2)),rsi:strength===null?null:Number(strength.toFixed(1)),score,signals:out,barTime:new Date(last.t*timeframe*60000).toISOString()};
}
function storeSignal(item) {
  const now=Date.now(), key=item.symbol+':'+item.timeframe+':'+item.type;
  const prior=emitted.get(key);
  if(prior && now-prior<20*60000) return false;
  emitted.set(key,now);
  SIGNALS.set(key,{...item,receivedAt:new Date().toISOString()});
  return true;
}
async function scanBatch() {
  if(!symbols.length) await refreshUniverse();
  if(!symbols.length) throw new Error('Alpaca returned no active US-equity symbols.');
  await refreshShortlists().catch(()=>{});
  // Give Alpaca's current most-active and market-mover symbols first access
  // to each scan batch, while reserving the remaining slots for full-universe rotation.
  const symbolSet=new Set(symbols);
  const priority=[...new Set([...mostActive,...movers])].filter(symbol=>symbolSet.has(symbol));
  const prioritySlots=Math.min(priority.length,Math.max(1,Math.floor(BATCH_SIZE/2)));
  const priorityBatch=[];
  for(let i=0;i<prioritySlots;i++){
    if(!priority.length)break;
    priorityBatch.push(priority[(priorityCursor+i)%priority.length]);
  }
  if(priority.length)priorityCursor=(priorityCursor+prioritySlots)%priority.length;
  const regularSlots=BATCH_SIZE-priorityBatch.length;
  const regularBatch=[];
  for(let i=0;i<symbols.length && regularBatch.length<regularSlots;i++){
    const symbol=symbols[(cursor+i)%symbols.length];
    if(!priorityBatch.includes(symbol))regularBatch.push(symbol);
  }
  cursor=(cursor+Math.max(1,regularBatch.length))%symbols.length;
  const batch=[...priorityBatch,...regularBatch];
  const bars=await fetchBars(batch);
  let scanned=0, alerts=0;
  for(const symbol of batch){
    const rows=bars[symbol]||[];
    if(rows.length<25) continue;
    // Hard floor: exclude stocks trading below the configured minimum price.
    if(Number(rows[rows.length-1].c)<MIN_STOCK_PRICE) continue;
    scanned++;
    for(const timeframe of TIMEFRAMES){
      const result=analyze(symbol,rows,timeframe);
      if(!result)continue;
      const candidate={...result, receivedAt:new Date().toISOString()};
      // Keep short-term candidates separately so the momentum board is based
      // only on fresh 1/2/3/5-minute technical scans, not watchlist seeds.
      if ([1,2,3,5].includes(timeframe)) {
        SHORT_TERM_MOMENTUM.set(symbol + ':' + timeframe, candidate);
      }
      const previous=OPPORTUNITIES.get(symbol);
      const candidateIsBuy=result.signals.some(signal=>signal.type==='BUY');
      const previousIsBuy=previous && previous.signals.some(signal=>signal.type==='BUY');
      if(!previous || candidate.score>=previous.score || (candidateIsBuy && !previousIsBuy)) OPPORTUNITIES.set(symbol,candidate);
      for(const signal of result.signals){
        const item={...result,type:signal.type,label:signal.label};
        if(storeSignal(item))alerts++;
      }
    }
  }
  lastBatchCount=scanned; batchesScanned++; lastCycleAt=new Date().toISOString(); lastError=null;
  const cutoff=Date.now()-24*60*60*1000;
  for(const [key,value] of SIGNALS) if(Date.parse(value.receivedAt)<cutoff) SIGNALS.delete(key);
  for(const [key,value] of OPPORTUNITIES) if(Date.parse(value.receivedAt)<Date.now()-2*60*60*1000) OPPORTUNITIES.delete(key);
  for(const [key,value] of SHORT_TERM_MOMENTUM) if(Date.parse(value.receivedAt)<Date.now()-15*60*1000) SHORT_TERM_MOMENTUM.delete(key);
  for(const [key,value] of emitted) if(value<cutoff) emitted.delete(key);
  return {symbolsInUniverse:symbols.length,batchSize:batch.length,symbolsWithBars:scanned,newAlerts:alerts};
}
function status() {
  return {
    enabled:process.env.SCANNER_ENABLED!=='false',
    configured:configured(),
    feed:FEED,
    minimumStockPrice:MIN_STOCK_PRICE,
    universeCount:symbols.length,
    batchSize:BATCH_SIZE,
    estimatedFullRotationMinutes:symbols.length?Math.ceil(symbols.length/BATCH_SIZE)*INTERVAL_MS/60000:null,
    lastBatchSymbols:lastBatchCount,
    batchesScanned,
    lastCycleAt,
    lastError,
    shortlist:{mostActive, movers},
    timeframes:TIMEFRAMES,
    alertOnly:true
  };
}
function getSignals() {
  return [...SIGNALS.values()].sort((a,b)=>b.score-a.score || Date.parse(b.receivedAt)-Date.parse(a.receivedAt));
}

function getTopMomentum(limit=3) {
  const max=Math.max(1,Math.min(3,Number(limit)||3));
  const latestBySymbol=new Map();
  const now=Date.now();
  for(const item of SHORT_TERM_MOMENTUM.values()) {
    // Freshness is measured from the market bar timestamp, not merely the
    // time the server fetched it; this prevents stale after-hours bars posing
    // as live momentum.
    const age=now-Date.parse(item.barTime);
    if(!Number.isFinite(age) || age>10*60*1000 || age< -60*1000 || item.change5<=0 || item.volumeRatio<1.2 || item.score<50) continue;
    if(item.rsi!==null && item.rsi>78) continue;
    if(item.signals.some(signal=>signal.type==='EXIT')) continue;
    const setup=item.signals.some(signal=>signal.type==='EARLY_BREAKOUT' || signal.type==='MOMENTUM_SURGE')
      ? 'EARLY MOMENTUM'
      : item.signals.some(signal=>signal.type==='BUY') ? 'CONFIRMED MOMENTUM' : 'BUILDING MOMENTUM';
    const exitRisk=(item.rsi!==null && item.rsi>=72) || item.signals.some(signal=>signal.type==='EXIT') ? 'ELEVATED' : 'NORMAL';
    const signal=item.signals.some(signal=>signal.type==='BUY') ? 'BUY' : 'WATCH';
    const entry=Number(item.price);
    const volatility=Number(item.atr);
    const riskUnit=Math.max(Number.isFinite(volatility)&&volatility>0?volatility*1.5:0,entry*0.003);
    const rewardUnit=Math.max(Number.isFinite(volatility)&&volatility>0?volatility*2:0,entry*0.004);
    const candidate={...item,setup,signal,exitRisk,entryPrice:entry,stopLoss:Number((entry-riskUnit).toFixed(2)),takeProfit:Number((entry+rewardUnit).toFixed(2)),riskReward:Number((rewardUnit/riskUnit).toFixed(2)),ageSeconds:Math.max(0,Math.round(age/1000)),source:'SHORT-TERM TECHNICAL SCAN'};
    const previous=latestBySymbol.get(item.symbol);
    if(!previous || candidate.score>previous.score || (candidate.score===previous.score && candidate.timeframe<previous.timeframe)) latestBySymbol.set(item.symbol,candidate);
  }
  return [...latestBySymbol.values()]
    .sort((a,b)=>b.score-a.score || b.volumeRatio-a.volumeRatio || b.change5-a.change5)
    .slice(0,max);
}

function getTopOpportunities(limit=20) {
  const max=Math.max(1,Math.min(20,Number(limit)||20));
  const ranked=[...OPPORTUNITIES.values()]
    .map(x=>({...x,signal:x.signals.some(signal=>signal.type==='BUY')?'BUY':(x.signals.length?'WATCH':(x.score>=55?'WATCH':'BUILDING')),source:'TECHNICAL SCAN'}))
    .sort((a,b)=>b.score-a.score || Number(b.signal==='BUY')-Number(a.signal==='BUY') || Date.parse(b.receivedAt)-Date.parse(a.receivedAt));
  const included=new Set(ranked.map(x=>x.symbol));
  // Fill the remaining slots from Alpaca's live screener lists while technical
  // bars are still being collected. These are WATCHLIST seeds, never BUY signals.
  for(const symbol of [...mostActive,...movers]){
    if(ranked.length>=max)break;
    if(!symbol || included.has(symbol))continue;
    included.add(symbol);
    ranked.push({symbol,timeframe:null,price:null,change5:null,volumeRatio:null,rsi:null,score:null,signals:[],signal:'WATCH',source:'ALPACA WATCHLIST',receivedAt:new Date().toISOString()});
  }
  return ranked.slice(0,max);
}
async function tick() {
  if(running || process.env.SCANNER_ENABLED==='false' || !configured()) return;
  running=true;
  try { await scanBatch(); } catch(e) { lastError=e.message; console.error('[Compass scanner]',e.message); }
  finally { running=false; }
}
function start() {
  if(timer || process.env.SCANNER_ENABLED==='false' || !configured()) return;
  tick();
  timer=setInterval(tick,INTERVAL_MS);
  if(typeof timer.unref==='function')timer.unref();
  const refresh=setInterval(()=>refreshUniverse().catch(e=>{lastError=e.message;}),6*60*60*1000);
  if(typeof refresh.unref==='function')refresh.unref();
}
module.exports={start,status,getSignals,getTopOpportunities,getTopMomentum,scanBatch};
