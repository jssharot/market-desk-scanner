// Direct Alpaca market-data adapter. No Market Desk proxy or scanner credentials.
const key=process.env.ALPACA_API_KEY, secret=process.env.ALPACA_SECRET_KEY;
const validSymbol=s=>/^[A-Z][A-Z0-9.\-]{0,14}$/.test(s);
const etDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
async function request(base,path,params={}){
 if(!key||!secret)throw Error('Direct Alpaca credentials missing');
 const u=new URL(path,base);for(const [k,v] of Object.entries(params))if(v!==undefined)u.searchParams.set(k,String(v));
 const r=await fetch(u,{headers:{'APCA-API-KEY-ID':key,'APCA-API-SECRET-KEY':secret},signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw Error('Alpaca '+u.pathname+' HTTP '+r.status);
 return r.json();
}
const data=(path,params)=>request('https://data.alpaca.markets',path,params);
const trading=(path,params)=>request('https://paper-api.alpaca.markets',path,params);
const checkTime=()=>new Date().toISOString();
function stock(s,raw){const p=raw?.latestTrade?.p,prev=raw?.prevDailyBar?.c;if(!Number.isFinite(p)||!Number.isFinite(prev)||prev<=0)return {symbol:s,unavailable:true,source:'Alpaca SIP direct'};return {symbol:s,price:p,change:p-prev,changePercent:(p/prev-1)*100,asOf:raw.latestTrade.t,source:'Alpaca SIP direct',bid:raw.latestQuote?.bp??null,ask:raw.latestQuote?.ap??null,quoteTime:raw.latestQuote?.t??null,volume:raw.dailyBar?.v??null,previousClose:prev,stale:Date.now()-Date.parse(raw.latestTrade.t)>60000};}
function option(symbol,s){return {symbol,strike:Number(symbol.slice(-8))/1000,bid:s.latestQuote?.bp??null,ask:s.latestQuote?.ap??null,bidSize:s.latestQuote?.bs??null,askSize:s.latestQuote?.as??null,quoteTime:s.latestQuote?.t??null,last:s.latestTrade?.p??null,tradeTime:s.latestTrade?.t??null,greeks:s.greeks||{},iv:s.impliedVolatility??null};}
async function pages(path,params,field,maximum=50000){let token,items=[];do{const r=await trading(path,{...params,...token?{page_token:token}:{}});items.push(...(r[field]||[]));token=r.next_page_token;if(items.length>=maximum)break;}while(token);return items;}
export async function directMarket(path){
 const u=new URL(path,'http://local'),p=u.searchParams,now=checkTime();
 if(u.pathname==='/state'){const date=etDate(),rows=await trading('/v2/calendar',{start:date,end:date}),r=rows[0];const t=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());const open=!!r&&t>=r.open&&t<r.close;return {session:{date,isOpen:open,marketOpen:open,open:r?.open??null,close:r?.close??null},lastCheck:now};}
 if(u.pathname==='/most-active'){const [r,assets]=await Promise.all([data('/v1beta1/screener/stocks/most-actives',{by:'volume',top:20}),trading('/v2/assets',{status:'active',asset_class:'us_equity'})]);const map=new Map(assets.map(a=>[a.symbol,a]));return {stocks:(r.most_actives||[]).map((x,i)=>({rank:i+1,symbol:x.symbol,volume:x.volume,name:map.get(x.symbol)?.name||x.symbol,optionsEligible:map.get(x.symbol)?.attributes?.includes('has_options')??false})),checkedAt:now,source:'Alpaca direct'};}
 if(u.pathname==='/quotes'){const symbols=(p.get('symbols')||'').split(',').filter(Boolean);if(!symbols.length||symbols.length>60||symbols.some(s=>!validSymbol(s)))throw Error('Invalid symbols');const r=await data('/v2/stocks/snapshots',{symbols:symbols.join(','),feed:'sip'});return {quotes:symbols.map(s=>stock(s,r[s])),checkedAt:now,source:'Alpaca SIP direct'};}
 if(u.pathname==='/search'){const q=(p.get('q')||'').toLowerCase(),assets=await trading('/v2/assets',{status:'active',asset_class:'us_equity'});return {results:assets.filter(a=>a.symbol.toLowerCase().startsWith(q)||a.name?.toLowerCase().includes(q)).slice(0,10).map(a=>({symbol:a.symbol,name:a.name,exchange:a.exchange})),source:'Alpaca direct'};}
 const sym=p.get('symbol');if(!sym||!validSymbol(sym))throw Error('Invalid symbol');
 if(u.pathname==='/expirations'){const end=new Date(Date.now()+370*86400000).toISOString().slice(0,10),contracts=await pages('/v2/options/contracts',{underlying_symbols:sym,expiration_date_gte:etDate(),expiration_date_lte:end,status:'active',limit:10000},'option_contracts');return {symbol:sym,expirations:[...new Set(contracts.map(c=>c.expiration_date))].sort(),contracts:contracts.length,source:'Alpaca direct'};}
 if(u.pathname==='/chain'){const date=p.get('expiry'),side=p.get('side');if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!['call','put'].includes(side))throw Error('Invalid chain');let token,snapshots={};do{const r=await data('/v1beta1/options/snapshots/'+sym,{feed:'opra',expiration_date:date,type:side,limit:1000,...token?{page_token:token}:{}});Object.assign(snapshots,r.snapshots||{});token=r.next_page_token;if(Object.keys(snapshots).length>=5000)break;}while(token);return {symbol:sym,expiry:date,side,contracts:Object.entries(snapshots).map(([id,s])=>option(id,s)).sort((a,b)=>a.strike-b.strike),checkedAt:now,source:'Alpaca OPRA direct'};}
 if(u.pathname==='/historical-bars'){
 const timeframe=p.get('timeframe'),start=p.get('start'),end=p.get('end')||now;
 const a=Date.parse(start),b=Date.parse(end);
 if(!['1Min','5Min'].includes(timeframe)||!Number.isFinite(a)||!Number.isFinite(b)||a>=b||b-a>7*86400000||b>Date.now()+1000)throw Error('Invalid historical interval; use 1Min or 5Min and a range up to seven days');
 let token,bars=[];
 do{const r=await data('/v2/stocks/bars',{symbols:sym,timeframe,start:new Date(a).toISOString(),end:new Date(b).toISOString(),sort:'asc',limit:10000,feed:'sip',adjustment:'raw',...token?{page_token:token}:{}});bars.push(...(r.bars?.[sym]||[]));token=r.next_page_token;}while(token);
 const duration=timeframe==='1Min'?60000:300000;
 bars=bars.filter(x=>Date.parse(x.t)>=a&&Date.parse(x.t)+duration<=b);
 return {symbol:sym,timeframe,start:new Date(a).toISOString(),end:new Date(b).toISOString(),bars,checkedAt:now,source:'Alpaca SIP direct',adjustment:'raw',session:'all available sessions',completedBarsOnly:true};
 }
 if(u.pathname==='/bars'){const range=p.get('range')||'1D',ranges={'1D':[4,'1Min'],'5D':[9,'15Min'],'1M':[35,'1Hour'],'3M':[100,'1Day'],'1Y':[370,'1Day']},v=ranges[range];if(!v)throw Error('Invalid chart range');let token,bars=[];do{const r=await data('/v2/stocks/bars',{symbols:sym,timeframe:v[1],start:new Date(Date.now()-v[0]*86400000).toISOString(),end:now,sort:'asc',limit:10000,feed:'sip',adjustment:'split',...token?{page_token:token}:{}});bars.push(...(r.bars?.[sym]||[]));token=r.next_page_token;if(bars.length>=20000)break;}while(token);const minute=t=>{const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(t));const o=Object.fromEntries(parts.map(x=>[x.type,x.value]));return Number(o.hour)*60+Number(o.minute)};if(v[1]!=='1Day')bars=bars.filter(b=>minute(b.t)>=570&&minute(b.t)<960);if(range==='1D'&&bars.length){const last=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date(bars.at(-1).t));bars=bars.filter(b=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date(b.t))===last);}return {symbol:sym,range,kind:'stock',timeframe:v[1],bars,checkedAt:now,source:'Alpaca SIP direct'};}
 throw Error('Unsupported market path');
}
