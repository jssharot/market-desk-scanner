import {createServer} from 'node:http';
import {directMarket} from './alpaca-direct.mjs';
import {handleOAuth,oauthTokenValid} from './mcp-oauth.mjs';
import {readFile} from 'node:fs/promises';
import {screenContract,scoreContract,scoreSetup} from './risk.mjs';
import {initJournal,listJournal,mergeJournal,deleteJournal,closePaperTrade,saveScannerDiagnostic,listScannerDiagnostics,recordPaperQuote,paperQuoteCoverage,paperQuoteQuality,replayObservedQuotes} from './paper-journal.mjs';
import {paperExitDecision,paperEntryCandidate} from './paper-strategy.mjs';
import {performanceMetrics} from './performance.mjs';
let journalReady=false;
initJournal().then(ready=>{journalReady=ready;console.log('Paper journal database:',ready?'ready':'not configured')}).catch(error=>console.error('Paper journal initialization failed:',error.message));
const base='http://local'; // URL construction only; all market requests go directly to Alpaca.
const access=process.env.OPTIONS_LAB_ACCESS_KEY;
function send(res,status,data){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data))}
const upstream=directMarket;
function historicalPath(args){const q=new URL('/historical-bars',base);for(const k of ['symbol','timeframe','start','end'])if(args[k]!=null)q.searchParams.set(k,args[k]);return q.pathname+q.search}

function symbol(s){if(!/^[A-Z]{1,5}$/.test(s))throw Error('Invalid symbol');return s}
function expiry(s){if(!/^\d{4}-\d{2}-\d{2}$/.test(s))throw Error('Invalid expiry');return s}
const riskLimits={maxOpenPositions:Math.max(1,Math.min(20,Number(process.env.PAPER_MAX_OPEN_POSITIONS)||3)),maxDailyRealizedLoss:Math.max(100,Math.min(10000,Number(process.env.PAPER_MAX_DAILY_LOSS)||500)),lossStreakCooldown:Math.max(1,Math.min(10,Number(process.env.PAPER_LOSS_STREAK)||3))};
function paperRiskStatus(trades,now=new Date()){
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
 const etDay=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(date));
 const auto=trades.filter(t=>t.auto===true);
 const open=auto.filter(t=>!Number.isFinite(t.exit)).length;
 const closedToday=auto.filter(t=>Number.isFinite(t.exit)&&t.closedAt&&etDay(t.closedAt)===today);
 const realizedPnl=closedToday.reduce((n,t)=>n+(t.exit-t.entry)*100,0);
 const recent=[...closedToday].sort((a,b)=>Date.parse(b.closedAt)-Date.parse(a.closedAt));
 let lossStreak=0;for(const t of recent){if(t.exit<t.entry)lossStreak++;else break}
 const blocked=[];if(open>=riskLimits.maxOpenPositions)blocked.push('Maximum open positions');if(realizedPnl<=-riskLimits.maxDailyRealizedLoss)blocked.push('Daily realized loss limit');if(lossStreak>=riskLimits.lossStreakCooldown)blocked.push('Consecutive loss cooldown');
 return {limits:riskLimits,open,realizedPnl,lossStreak,blocked,dayET:today,hypothetical:true};
}
let discoveryWindow=0;
const scanState={lastRun:null,lastError:null,lastAttempt:null,lastOutcome:'waiting',successfulScans:0,failedScans:0,candidates:[],running:false,history:[],confirmed:[],priorCandidates:[],alerts:[],rejections:{},tickerDiagnostics:[],shadowCoverage:[],reversalObservations:[],paperEntryMetrics:{lastCheck:null,confirmed:0,accepted:0,rejected:0,blocked:[],journalReady:false,reasons:{}}};
function easternNow(){const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());const x=Object.fromEntries(parts.map(p=>[p.type,p.value]));return {weekday:x.weekday,minutes:Number(x.hour)*60+Number(x.minute)}}
async function backgroundScan(){
 if(scanState.running)return;
 scanState.running=true;
 scanState.lastAttempt=new Date().toISOString();
 scanState.lastOutcome='running';
 try{
  const active=await upstream('/most-active');
  const discovery=[...new Set((active.stocks||[]).filter(x=>x.optionsEligible===true).map(x=>x.symbol))];
  // Benchmark known liquid large-cap names alongside most-active discovery; no new automatic entries.
  const benchmarkSymbols=['MSFT','AAPL','NVDA','AMZN','META','GOOGL','TSLA','AMD','SPY','QQQ'];
  const symbols=[...new Set([...discovery,...benchmarkSymbols])];
  if(!symbols.length)throw Error('No optionable candidates');
  const qs=new URL('/quotes',base);qs.searchParams.set('symbols',symbols.join(','));
  const snapshots=await upstream(qs.pathname+qs.search);
  const rankedStocks=(snapshots.quotes||[]).filter(x=>!x.unavailable&&Number.isFinite(x.price)&&Number.isFinite(x.changePercent)&&Math.abs(x.changePercent)>=0.75).sort((a,b)=>Math.abs(b.changePercent)-Math.abs(a.changePercent));
  // Evaluate rotating batches in pairs of scans so two-scan confirmation remains possible.
  const batchSize=10;
  const windowCount=Math.max(1,Math.ceil(rankedStocks.length/batchSize));
  const windowIndex=Math.floor(discoveryWindow/2)%windowCount;
  const stocks=rankedStocks.slice(windowIndex*batchSize,(windowIndex+1)*batchSize);
  discoveryWindow++;
  const tickerReasons=new Map();
  for(const item of (active.stocks||[]))if(item.symbol&&item.optionsEligible!==true)tickerReasons.set(item.symbol,'Not optionable or outside first 30');
  for(const sym of symbols)if(!tickerReasons.has(sym))tickerReasons.set(sym,'Missing quote or below 0.75% daily move');
  for(const item of rankedStocks.filter(x=>!stocks.some(y=>y.symbol===x.symbol)))tickerReasons.set(item.symbol,'Queued for rotating evaluation');
  for(const item of stocks)tickerReasons.set(item.symbol,'Evaluation started');
  const checkedAt=new Date().toISOString();
  const rejections={};
  const reject=(reason,sym)=>{rejections[reason]=(rejections[reason]||0)+1;if(sym)tickerReasons.set(sym,reason);return null};
  rejections['Not optionable']=Math.max(0,(active.stocks||[]).length-symbols.length);
  rejections['Quote or momentum filter']=Math.max(0,symbols.length-rankedStocks.length);
  rejections['Queued for rotating evaluation']=Math.max(0,rankedStocks.length-stocks.length);
  // Independent, observation-only reversal screen. Never feeds automatic paper entries.
  const reversalObservations=await Promise.all(stocks.map(async stock=>{
   try{
    const q=new URL('/bars',base);q.searchParams.set('symbol',stock.symbol);q.searchParams.set('range','1D');
    const data=await upstream(q.pathname+q.search);
    const bars=(data.bars||[]).filter(b=>Number.isFinite(b.h)&&Number.isFinite(b.l)&&Number.isFinite(b.c)&&Number.isFinite(Date.parse(b.t)));
    if(bars.length<9)return {symbol:stock.symbol,status:'insufficient-bars',eligible:false};
    const last=bars.at(-1),prior=bars.slice(-9,-1);
    const age=Date.now()-Date.parse(last.t);
    if(age< -5000||age>180000)return {symbol:stock.symbol,status:'stale-bars',eligible:false};
    const high=Math.max(...prior.map(b=>b.h)),low=Math.min(...prior.map(b=>b.l));
    const avg=prior.reduce((sum,b)=>sum+(Number(b.v)||0),0)/prior.length;
    const ratio=avg>0?(Number(last.v)||0)/avg:0;
    const side=stock.changePercent<=-0.75?'call':stock.changePercent>=0.75?'put':null;
    const reclaim=side==='call'?last.c>high:side==='put'?last.c<low:false;
    const eligible=Boolean(side&&reclaim&&ratio>=1.2);
    return {symbol:stock.symbol,side,eligible,status:eligible?'reversal-watch':!reclaim?'range-not-reclaimed':'volume-unconfirmed',volumeRatio:Number(ratio.toFixed(2)),barTime:last.t,checkedAt,observationOnly:true};
   }catch{return {symbol:stock.symbol,status:'upstream-error',eligible:false}}
  }));
  scanState.reversalObservations=reversalObservations;
  const results=await Promise.all(stocks.map(async stock=>{
   try{
    const e=new URL('/expirations',base);e.searchParams.set('symbol',stock.symbol);
    const ex=await upstream(e.pathname+e.search);
    const dateParts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());const dateFields=Object.fromEntries(dateParts.map(p=>[p.type,p.value]));const today=dateFields.year+'-'+dateFields.month+'-'+dateFields.day;
    const dates=(ex.expirations||[]).filter(d=>{const diff=(Date.parse(d+'T12:00:00Z')-Date.parse(today+'T12:00:00Z'))/86400000;return diff>=0&&diff<=10});
    if(!dates.length)return reject('No near-term expiry',stock.symbol);
    const side=stock.changePercent>0?'call':'put';
    const target=new URL('/chain',base);Object.entries({symbol:stock.symbol,expiry:dates[0],side}).forEach(([k,v])=>target.searchParams.set(k,v));
    const chain=await upstream(target.pathname+target.search);
    const eligible=(chain.contracts||[]).map(c=>({...c,screen:scoreContract({...c,expiry:dates[0]},{underlyingPrice:stock.price})})).filter(c=>c.screen.eligible&&Number.isFinite(c.strike)&&Math.abs(c.strike-stock.price)/stock.price<=0.08).sort((a,b)=>b.screen.score-a.screen.score);
    if(!eligible.length)return reject('No eligible liquid contract',stock.symbol);
    const c=eligible[0];
    const barsUrl=new URL('/bars',base);barsUrl.searchParams.set('symbol',stock.symbol);barsUrl.searchParams.set('range','1D');
    const intraday=await upstream(barsUrl.pathname+barsUrl.search);
    const bars=(intraday.bars||[]).filter(b=>Number.isFinite(b.h)&&Number.isFinite(b.l)&&Number.isFinite(b.c));
    const previous=bars.slice(-13,-1);
    const last=bars.at(-1);
    if(previous.length<8||!last||!Number.isFinite(Date.parse(last.t))||Date.now()-Date.parse(last.t)>180000)return reject('Insufficient or stale intraday bars',stock.symbol);
    const recentHigh=Math.max(...previous.map(b=>b.h)),recentLow=Math.min(...previous.map(b=>b.l));
    const isBreakout=side==='call'?last.c>recentHigh:last.c<recentLow;
    const volumeAverage=previous.reduce((n,b)=>n+(Number(b.v)||0),0)/previous.length;
    const volumeConfirmed=volumeAverage>0&&Number(last.v)>=volumeAverage*1.3;
    const volumeRatio=volumeAverage>0?Number(last.v)/volumeAverage:null;
    const setup=scoreSetup({quoteScore:c.screen.score,changePercent:stock.changePercent,volumeRatio,breakoutConfirmed:isBreakout&&volumeConfirmed});
    const range=Math.max(0.01,recentHigh-recentLow);
    const stopLevel=side==='call'?Number((last.c-range*.5).toFixed(2)):Number((last.c+range*.5).toFixed(2));
    const targetLevel=side==='call'?Number((last.c+range).toFixed(2)):Number((last.c-range).toFixed(2));
    tickerReasons.set(stock.symbol,isBreakout&&volumeConfirmed?'Breakout watch; awaiting second scan':'Breakout and volume not both confirmed');
    return {id:stock.symbol+'-'+dates[0]+'-'+side+'-'+c.strike,symbol:stock.symbol,side,expiry:dates[0],strike:c.strike,ask:c.ask,bid:c.bid,underlying:stock.price,changePercent:stock.changePercent,spreadPct:c.screen.spreadPct,premiumDollars:c.screen.premiumDollars,quoteTime:c.quoteTime,checkedAt,classification:isBreakout&&volumeConfirmed?'BREAKOUT_WATCH':'DEVELOPING_WATCH',setup,breakoutLevel:side==='call'?recentHigh:recentLow,stopLevel,targetLevel,volumeRatio:volumeRatio===null?null:Number(volumeRatio.toFixed(2)),barTime:last.t,reason:isBreakout&&volumeConfirmed?'Intraday breakout with 1.3x recent volume; research only.':'Developing setup; breakout and volume not both confirmed. Research only.'};
   }catch{return reject('Upstream symbol data error',stock.symbol)}
  }));
  const current=results.filter(Boolean);
  rejections['Breakout not confirmed']=current.filter(c=>c.classification!=='BREAKOUT_WATCH').length;
  scanState.rejections=rejections;
  const prior=new Map(scanState.priorCandidates.map(c=>[c.id,c]));
  const confirmed=current.filter(c=>c.classification==='BREAKOUT_WATCH'&&prior.get(c.id)?.classification==='BREAKOUT_WATCH'&&Math.sign(prior.get(c.id).changePercent)===Math.sign(c.changePercent));
  scanState.confirmed=confirmed.map(c=>({...c,classification:'CONFIRMED_BREAKOUT_WATCH',reason:'Intraday breakout and volume condition persisted over two scans. Still a research alert, not a verified executable entry or guarantee.'}));
  // Simulated entries only: confirmed two-scan breakouts, fresh ask, one contract.
  if(journalReady){
   try{
    const existing=await listJournal();
    const existingIds=new Set(existing.map(t=>t.id));
    const risk=paperRiskStatus(existing);
    const entries=[];
    const entryReasons={};
    let rejected=0;
    for(const c of scanState.confirmed){
     if(risk.blocked.length||risk.open+entries.length>=riskLimits.maxOpenPositions)break;
     const entry=paperEntryCandidate(c,existingIds,checkedAt);
     if(!entry){rejected++;entryReasons['Duplicate, quote quality, tier or premium requirement']=(entryReasons['Duplicate, quote quality, tier or premium requirement']||0)+1;continue;}
     entries.push(entry);
     const id=entry.id;
     existingIds.add(id);
     if(entries.length>=riskLimits.maxOpenPositions)break;
    }
    if(entries.length)await mergeJournal(entries);
    scanState.paperEntryMetrics={lastCheck:checkedAt,confirmed:scanState.confirmed.length,accepted:entries.length,rejected,blocked:risk.blocked,journalReady:true,reasons:entryReasons};
   }catch(e){console.error('Paper auto-entry failed:',e.message)}
  }
  if(!journalReady)scanState.paperEntryMetrics={lastCheck:checkedAt,confirmed:scanState.confirmed.length,accepted:0,rejected:0,blocked:['Paper journal unavailable'],journalReady:false,reasons:{}};
  scanState.candidates=current.sort((a,b)=>b.setup.score-a.setup.score);scanState.priorCandidates=current;
  scanState.tickerDiagnostics=[...tickerReasons].map(([symbol,reason])=>({symbol,reason})).sort((a,b)=>a.symbol.localeCompare(b.symbol));
  scanState.shadowCoverage=rankedStocks.filter(q=>!stocks.some(x=>x.symbol===q.symbol)).map(q=>({symbol:q.symbol,changePercent:q.changePercent,reason:'Queued for rotating evaluation'}));
  for(const sym of benchmarkSymbols){if(!scanState.tickerDiagnostics.some(x=>x.symbol===sym))scanState.tickerDiagnostics.push({symbol:sym,reason:'Benchmark quote unavailable'});}
  scanState.tickerDiagnostics.sort((a,b)=>a.symbol.localeCompare(b.symbol));
  for(const c of scanState.confirmed){
   const last=scanState.alerts.find(a=>a.id===c.id&&Date.now()-Date.parse(a.checkedAt)<3600000);
   if(!last)scanState.alerts.unshift(c);
  }
  scanState.alerts=scanState.alerts.slice(0,40);
  scanState.lastRun=checkedAt;scanState.lastError=null;scanState.lastOutcome='completed';scanState.successfulScans++;
  const tiers=Object.fromEntries(['High Conviction','Actionable','Watchlist','Developing'].map(t=>[t,scanState.candidates.filter(c=>c.setup?.tier===t).length]));
  const diagnostic={checkedAt,candidates:scanState.candidates.length,confirmed:scanState.confirmed.length,tiers,rejections,tickerDiagnostics:scanState.tickerDiagnostics,shadowCoverage:scanState.shadowCoverage,discovery:{symbolsRequested:symbols.length,qualified:rankedStocks.length,evaluated:stocks.length,queued:Math.max(0,rankedStocks.length-stocks.length),windowIndex,windowCount},paperEntryMetrics:scanState.paperEntryMetrics,reversalObservations:scanState.reversalObservations};
  scanState.history.unshift(diagnostic);scanState.history=scanState.history.slice(0,100);
  if(journalReady)try{await saveScannerDiagnostic(diagnostic)}catch(e){console.error('Scanner history persistence failed:',e.message)}
 }catch(e){scanState.lastError=e.message;scanState.lastOutcome='failed';scanState.failedScans++;console.error('Options Lab background scan failed:',e.message)}
 finally{scanState.running=false}
}
const scanIfMarketHours=async()=>{const t=easternNow();if(!['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday)||t.minutes<570||t.minutes>=960)return;try{const state=await upstream('/state');if(state.session?.isOpen===false||state.session?.marketOpen===false)return}catch{return}void backgroundScan()};setInterval(scanIfMarketHours,300000).unref();scanIfMarketHours();
let paperExitBusy=false;
const paperExitStatus={lastCheck:null,lastError:null,checked:0,closed:0};
async function monitorPaperExits(){
 if(paperExitBusy||!journalReady)return;
 const t=easternNow();
 if(!['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday)||t.minutes<570||t.minutes>=960)return;
 paperExitBusy=true;
 try{
  const state=await upstream('/state');
  if(state.session?.isOpen===false||state.session?.marketOpen===false)return;
  const trades=(await listJournal()).filter(x=>x.auto===true&&!Number.isFinite(x.exit)).slice(0,20);
  let checked=0,closed=0;
  for(const trade of trades){
   try{
    const q=new URL('/chain',base);
    for(const [k,v] of Object.entries({symbol:trade.symbol,expiry:trade.expiry,side:trade.side}))q.searchParams.set(k,v);
    const chain=await upstream(q.pathname+q.search);
    const contract=(chain.contracts||[]).find(c=>Math.abs(Number(c.strike)-Number(trade.strike))<0.001);
    if(!contract||!Number.isFinite(contract.bid)||contract.bid<0||!Number.isFinite(contract.bidSize)||contract.bidSize<1)continue;
    await recordPaperQuote(trade.id,contract);
    const reason=paperExitDecision(trade,contract);
    checked++;
    if(reason&&await closePaperTrade(trade.id,contract.bid,reason,contract.quoteTime))closed++;
   }catch(error){console.error('Paper exit monitoring failed for '+trade.id+': '+error.message)}
  }
  Object.assign(paperExitStatus,{lastCheck:new Date().toISOString(),lastError:null,checked,closed:paperExitStatus.closed+closed});
 }catch(e){paperExitStatus.lastError=e.message}
 finally{paperExitBusy=false}
}
setInterval(()=>{void monitorPaperExits()},60000).unref();
setTimeout(()=>{void monitorPaperExits()},5000);
createServer(async(req,res)=>{const u=new URL(req.url,'http://localhost');
if(u.pathname.startsWith('/oauth/')||u.pathname==='/auth/google/callback'||u.pathname.startsWith('/.well-known/oauth-')){const handled=await handleOAuth(req,res,u);if(handled!==false)return}
if(u.pathname==='/health')return send(res,200,{ok:true,configured:!!process.env.ALPACA_API_KEY&&!!process.env.ALPACA_SECRET_KEY&&!!access});
if(req.method==='GET'&&['/','/index.html','/app.js'].includes(u.pathname)){res.writeHead(200,{'content-type':u.pathname==='/app.js'?'text/javascript':'text/html','cache-control':'no-store'});return res.end(await readFile(new URL(u.pathname==='/app.js'?'./app.js':'./index.html',import.meta.url)))}
if(u.pathname==='/mcp'){
  const {timingSafeEqual}=await import('node:crypto');
  const expected=process.env.OPTIONS_LAB_READONLY_TOKEN||'';
  const supplied=(req.headers.authorization||'').replace(/^Bearer /,'');
  const a=Buffer.from(supplied),b=Buffer.from(expected);
  if(!oauthTokenValid(req.headers.authorization)&&(!expected||a.length!==b.length||!timingSafeEqual(a,b))){res.setHeader('WWW-Authenticate','Bearer resource_metadata="https://options-lab-beta.onrender.com/.well-known/oauth-protected-resource/mcp"');return send(res,401,{error:'Unauthorized'})}
  if(req.method==='GET')return send(res,405,{error:'SSE not supported; use Streamable HTTP POST'});
  if(req.method!=='POST')return send(res,405,{error:'POST required'});
  let raw='';
  for await(const part of req){raw+=part;if(raw.length>65536)return send(res,413,{error:'Request too large'})}
  let rpc;
  try{rpc=JSON.parse(raw)}catch{return send(res,400,{error:'Invalid JSON'})}
  const ok=(result)=>send(res,200,{jsonrpc:'2.0',id:rpc.id,result});
  const fail=(code,message)=>send(res,200,{jsonrpc:'2.0',id:rpc.id,error:{code,message}});
  if(rpc.method==='notifications/initialized')return send(res,202,{});
  if(rpc.method==='initialize')return ok({protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'options-lab-readonly',version:'1.0.0'}});
  const defs=[
    {name:'historical_bars',description:'Read completed historical Alpaca SIP stock OHLCV candles, including available extended sessions, for a range up to seven days. Use ISO timestamps with timezone.',inputSchema:{type:'object',properties:{symbol:{type:'string'},timeframe:{type:'string',enum:['1Min','5Min']},start:{type:'string'},end:{type:'string'}},required:['symbol','timeframe','start'],additionalProperties:false}},
    {name:'stock_quote',description:'Get Alpaca stock quote, price and quote timestamps for one ticker.',inputSchema:{type:'object',properties:{symbol:{type:'string',description:'Uppercase ticker e.g. SPY'}},required:['symbol'],additionalProperties:false}},
    {name:'option_expirations',description:'Get available option expiration dates for a ticker.',inputSchema:{type:'object',properties:{symbol:{type:'string'}},required:['symbol'],additionalProperties:false}},
    {name:'option_chain',description:'Get Alpaca option contracts with bid/ask, strikes, Greeks and quote times for ticker, expiry and call or put.',inputSchema:{type:'object',properties:{symbol:{type:'string'},expiry:{type:'string',description:'YYYY-MM-DD'},side:{type:'string',enum:['call','put']}},required:['symbol','expiry','side'],additionalProperties:false}}
  ];
  if(rpc.method==='tools/list')return ok({tools:defs});
  if(rpc.method!=='tools/call')return fail(-32601,'Method not found');
  try{
    const name=rpc.params?.name,args=rpc.params?.arguments||{},sym=symbol(args.symbol);
    let result;
    if(name==='historical_bars'){result=await upstream(historicalPath({...args,symbol:sym}));
    }else if(name==='stock_quote'){
      const j=await upstream('/quotes?symbols='+encodeURIComponent(sym));
      result={quote:(j.quotes||[])[0]||null,checkedAt:j.checkedAt||null,source:j.source||'Alpaca SIP'};
    }else if(name==='option_expirations'){
      result=await upstream('/expirations?symbol='+encodeURIComponent(sym));
    }else if(name==='option_chain'){
      const date=expiry(args.expiry),side=args.side;
      if(!['call','put'].includes(side))throw Error('Invalid side');
      const q=new URL('/chain',base);
      for(const [k,v] of Object.entries({symbol:sym,expiry:date,side}))q.searchParams.set(k,v);
      const j=await upstream(q.pathname+q.search);
      result={...j,screened:(j.contracts||[]).map(c=>({...c,screen:screenContract({...c,expiry:date})}))};
    }else return fail(-32602,'Unknown tool');
    return ok({content:[{type:'text',text:JSON.stringify(result)}]});
  }catch(e){return ok({content:[{type:'text',text:'Market data request failed: '+e.message}],isError:true})}
}
if(u.pathname.startsWith('/chatgpt/v1/')){
  const {timingSafeEqual}=await import('node:crypto');
  const expected=process.env.OPTIONS_LAB_READONLY_TOKEN||'';
  const supplied=(req.headers.authorization||'').replace(/^Bearer /,'');
  const a=Buffer.from(supplied),b=Buffer.from(expected);
  if(req.method!=='GET')return send(res,405,{error:'Read-only interface: GET required'});
  if(!expected||a.length!==b.length||!timingSafeEqual(a,b))return send(res,401,{error:'Unauthorized'});
  try{
    if(u.pathname==='/chatgpt/v1/historical-bars'){return send(res,200,await upstream(historicalPath(Object.fromEntries(u.searchParams))));}
    if(u.pathname==='/chatgpt/v1/stock-quote'){
      const sym=symbol(u.searchParams.get('symbol'));
      const j=await upstream('/quotes?symbols='+encodeURIComponent(sym));
      return send(res,200,{quote:(j.quotes||[])[0]||null,checkedAt:j.checkedAt||null,source:j.source||'Alpaca SIP'});
    }
    if(u.pathname==='/chatgpt/v1/expirations'){
      const sym=symbol(u.searchParams.get('symbol'));
      return send(res,200,await upstream('/expirations?symbol='+encodeURIComponent(sym)));
    }
    if(u.pathname==='/chatgpt/v1/chain'){
      const sym=symbol(u.searchParams.get('symbol')),date=expiry(u.searchParams.get('expiry')),side=u.searchParams.get('side');
      if(!['call','put'].includes(side))return send(res,400,{error:'Invalid side'});
      const q=new URL('/chain',base);
      for(const [k,v] of Object.entries({symbol:sym,expiry:date,side}))q.searchParams.set(k,v);
      const j=await upstream(q.pathname+q.search);
      return send(res,200,{...j,screened:(j.contracts||[]).map(c=>({...c,screen:screenContract({...c,expiry:date})}))});
    }
    return send(res,404,{error:'Not found'});
  }catch(e){return send(res,502,{error:'Market data unavailable',detail:e.message})}
}
if(!access)return send(res,503,{error:'Access not configured'});
if(req.headers['x-options-lab-key']!==access)return send(res,401,{error:'Unauthorized'});
try{
if(u.pathname==='/api/paper-journal'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 if(req.method==='GET')return send(res,200,{trades:await listJournal(),durable:true});
 if(req.method==='DELETE'){
  let raw='';for await(const part of req){raw+=part;if(raw.length>200000)return send(res,413,{error:'Request too large'})}
  return send(res,200,await deleteJournal(JSON.parse(raw).ids));
 }
 if(req.method==='POST'){
  let raw='';for await(const part of req){raw+=part;if(raw.length>2000000)return send(res,413,{error:'Journal batch too large'})}
  const result=await mergeJournal(JSON.parse(raw).trades);
  return send(res,200,{...result,durable:true});
 }
}
if(req.method==='GET'&&u.pathname==='/api/strategy-quality'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 return send(res,200,{quality:await paperQuoteQuality(),sampledEverySeconds:60,notice:'Missing samples and gaps cannot be reconstructed.'});
}
if(req.method==='GET'&&u.pathname==='/api/strategy-replay'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 return send(res,200,await replayObservedQuotes());
}
if(req.method==='GET'&&u.pathname==='/api/strategy-coverage'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 return send(res,200,{coverage:await paperQuoteCoverage(),samplingIntervalSeconds:60,source:'postgres',notice:'Observed fresh option bid snapshots only, not continuous tick history; unobserved stop/target touches cannot be inferred.'});
}
if(req.method==='GET'&&u.pathname==='/api/risk'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 return send(res,200,paperRiskStatus(await listJournal()));
}
if(req.method==='GET'&&u.pathname==='/api/performance'){
 if(!journalReady)return send(res,503,{error:'Paper journal database not ready'});
 return send(res,200,{...performanceMetrics(await listJournal()),source:'postgres',hypothetical:true,notice:'One-contract hypothetical premiums before fees and slippage. No actual orders.'});
}
if(req.method==='GET'&&u.pathname==='/api/monitor'){
 const savedHistory=journalReady?await listScannerDiagnostics().catch(()=>[]):[];
 return send(res,200,{...scanState,history:savedHistory.length?savedHistory:scanState.history,paperExits:paperExitStatus,storage:{paperJournal:journalReady?'postgres':'browser-only',durable:journalReady},notice:'Intraday breakout and volume filters with two-scan confirmation. No live trade execution, guaranteed fills, persistent paper fills or closed-app push. Scan state resets when server restarts.'});
}
if(req.method==='GET'&&u.pathname==='/api/scanner'){
 const active=await upstream('/most-active');
 const symbols=[...new Set((active.stocks||[]).filter(x=>x.optionsEligible!==false).map(x=>x.symbol))].slice(0,20);
 const q=new URL('/quotes',base);q.searchParams.set('symbols',symbols.join(','));
 const snapshots=symbols.length?await upstream(q.pathname+q.search):{quotes:[],checkedAt:null};
 const bySymbol=new Map((active.stocks||[]).map(x=>[x.symbol,x]));
 const ranked=(snapshots.quotes||[]).filter(x=>!x.unavailable&&Number.isFinite(x.changePercent)).map(x=>({
  ...x,name:bySymbol.get(x.symbol)?.name||x.symbol,
  volume:bySymbol.get(x.symbol)?.volume??x.volume??null,
  optionsEligible:bySymbol.get(x.symbol)?.optionsEligible??null,
  volatilityProxyPct:Math.abs(x.changePercent)
 })).sort((a,b)=>b.volatilityProxyPct-a.volatilityProxyPct);
 return send(res,200,{quotes:ranked,checkedAt:snapshots.checkedAt||active.checkedAt||null,source:'Alpaca SIP most-active + stock snapshots',note:'Dynamic candidates ranked by absolute daily % change among Alpaca top-volume stocks. Not a full-market realized-volatility ranking or a validated options signal. Updates when refreshed; may reflect prior session outside market hours.'});
}
if(req.method==='GET'&&u.pathname==='/api/opportunities'){
 const active=await upstream('/most-active');
 const symbols=[...new Set((active.stocks||[]).filter(x=>x.optionsEligible===true).map(x=>x.symbol))].slice(0,24);
 if(!symbols.length)return send(res,200,{candidates:[],checkedAt:new Date().toISOString(),note:'No options-enabled high-volume candidates returned.'});
 const qs=new URL('/quotes',base);qs.searchParams.set('symbols',symbols.join(','));
 const snapshots=await upstream(qs.pathname+qs.search);
 const movers=(snapshots.quotes||[]).filter(x=>!x.unavailable&&Number.isFinite(x.price)&&Number.isFinite(x.changePercent)).sort((a,b)=>Math.abs(b.changePercent)-Math.abs(a.changePercent)).slice(0,10);
 const results=await Promise.all(movers.map(async stock=>{
  try{
   const e=new URL('/expirations',base);e.searchParams.set('symbol',stock.symbol);
   const ex=await upstream(e.pathname+e.search);
   const dates=ex.expirations||[];
   const now=Date.now();
   const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now));
   const et=Object.fromEntries(parts.map(p=>[p.type,p.value]));
   const today=`${et.year}-${et.month}-${et.day}`;
   const expiryDates=dates.filter(d=>{if(typeof d!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(d))return false;const days=(Date.parse(d+'T12:00:00Z')-Date.parse(today+'T12:00:00Z'))/86400000;return days>=0&&days<=10}).slice(0,2);
   const expiryDate=expiryDates[0];
   if(!expiryDate)return {symbol:stock.symbol,changePercent:stock.changePercent,reason:'No expiration within 10 days',contracts:[]};
   const chains=await Promise.all(expiryDates.flatMap(date=>['call','put'].map(async side=>{const c=new URL('/chain',base);Object.entries({symbol:stock.symbol,expiry:date,side}).forEach(([k,v])=>c.searchParams.set(k,v));try{return {side,date,data:await upstream(c.pathname+c.search)}}catch{return {side,date,data:{contracts:[]}}}})));
   const contracts=chains.flatMap(({side,date,data})=>(data.contracts||[]).map(c=>({...c,side,expiry:date,screen:scoreContract({...c,expiry:date},{underlyingPrice:stock.price})}))).filter(c=>c.screen.eligible).sort((a,b)=>b.screen.score-a.screen.score||a.screen.spreadPct-b.screen.spreadPct).slice(0,8);
   const ranked=contracts.map(c=>({...c,setup:scoreSetup({quoteScore:c.screen.score,changePercent:stock.changePercent})})).sort((a,b)=>b.setup.score-a.setup.score||b.screen.score-a.screen.score);
   return {symbol:stock.symbol,price:stock.price,changePercent:stock.changePercent,expiry:expiryDate,contracts:ranked};
  }catch(e){return {symbol:stock.symbol,changePercent:stock.changePercent,reason:'Data unavailable',contracts:[]}}
 }));
 return send(res,200,{candidates:results,checkedAt:new Date().toISOString(),note:'Expanded discovery across up to 24 active stocks, 10 movers, two near-term expirations and both option sides. Quote quality and separate momentum-aware setup ranking. Unconfirmed setups are capped below High Conviction; no breakout or relative volume is assumed. Research only, not a probability of profit or trade recommendation. Quotes may become stale immediately; recheck before acting.'});
}
if(req.method==='GET'&&u.pathname==='/api/market-status'){
 const j=await upstream('/state');
 const session=j.session||{};
 return send(res,200,{session,checkedAt:j.lastCheck||null,source:'Alpaca exchange calendar direct',note:'Today session is exchange-calendar based; next trading day after a closure is estimated until verified by calendar.'});
}
if(req.method==='GET'&&u.pathname==='/api/ticker-search'){
 const q=(u.searchParams.get('q')||'').trim().slice(0,60);
 if(q.length<1)return send(res,200,{results:[]});
 const target=new URL('/search',base);target.searchParams.set('q',q);
 const j=await upstream(target.pathname+target.search);
 return send(res,200,{results:(j.results||[]).slice(0,10)});
}
if(req.method==='GET'&&u.pathname==='/api/stock-quote'){
 const target=new URL('/quotes',base);target.searchParams.set('symbols',symbol(u.searchParams.get('symbol')));
 const j=await upstream(target.pathname+target.search);
 return send(res,200,{quote:(j.quotes||[])[0]||null,checkedAt:j.checkedAt||null,source:j.source||'Alpaca SIP'});
}
if(req.method==='GET'&&u.pathname==='/api/expirations'){const q=new URL('/expirations',base);q.searchParams.set('symbol',symbol(u.searchParams.get('symbol')));return send(res,200,await upstream(q.pathname+q.search))}
if(req.method==='GET'&&u.pathname==='/api/paper-quote'){
 const sym=symbol(u.searchParams.get('symbol')),date=expiry(u.searchParams.get('expiry')),side=u.searchParams.get('side'),strike=Number(u.searchParams.get('strike'));
 if(!['call','put'].includes(side)||!Number.isFinite(strike)||strike<=0)return send(res,400,{error:'Invalid paper contract'});
 const q=new URL('/chain',base);for(const [k,v] of Object.entries({symbol:sym,expiry:date,side}))q.searchParams.set(k,v);
 const chain=await upstream(q.pathname+q.search);
 const c=(chain.contracts||[]).find(x=>Math.abs(Number(x.strike)-strike)<0.001);
 if(!c||!Number.isFinite(c.bid)||c.bid<=0||!Number.isFinite(c.ask)||c.ask<c.bid||!Number.isFinite(c.bidSize)||c.bidSize<=0||!Number.isFinite(c.askSize)||c.askSize<=0)return send(res,200,{available:false,reason:'Incomplete or invalid option quote'});
 const age=Date.now()-Date.parse(c.quoteTime);
 return send(res,200,{available:Number.isFinite(age)&&age>=-5000&&age<=30000,bid:c.bid,ask:c.ask,quoteTime:c.quoteTime,bidSize:c.bidSize,ageMs:age,source:'Alpaca OPRA; indicative, not executable'});
}
if(req.method==='GET'&&u.pathname==='/api/chain'){const sym=symbol(u.searchParams.get('symbol')),date=expiry(u.searchParams.get('expiry')),side=u.searchParams.get('side');if(!['call','put'].includes(side))throw Error('Invalid side');const q=new URL('/chain',base);for(const [k,v] of Object.entries({symbol:sym,expiry:date,side}))q.searchParams.set(k,v);const j=await upstream(q.pathname+q.search);return send(res,200,{...j,screened:(j.contracts||[]).map(c=>({...c,screen:screenContract({...c,expiry:date})}))})}
return send(res,404,{error:'Not found'})
}catch(e){send(res,400,{error:e.message})}
}).listen(Number(process.env.PORT||10000),'0.0.0.0');