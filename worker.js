/* SOLIX Finance — Cloudflare Worker
   - يخدم ملفات المنظومة (index.html)
   - /api/p2p     : سعر USDT/LYD من Binance P2P (متوسط أفضل 5 إعلانات)
   - /api/fx-run  : تحديث سعر بيع الدولار في الموقع الآن
   - كل 30 دقيقة (cron): سعر بيع الدولار في الموقع = متوسط P2P + الفرق، ويطبّق الأسعار على الموقع
   الأسرار المطلوبة في Cloudflare: SITE_EMAIL و SITE_PASSWORD (حساب أدمن الموقع) */

const FB_KEY = 'AIzaSyAXFouupTx1AzrJqN_gK6is3SFvc23KOA8';
const PROJECT = 'solix-33170';
const DOC = n => `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/store/${n}`;
const PUB_KEYS = ['products','rates','paymentMethods','deal','halqa','waNumber','USD','dataVer','ads','ann','social','nfxq'];
const CORS = {'access-control-allow-origin':'*','access-control-allow-headers':'content-type','access-control-allow-methods':'GET,POST,OPTIONS'};
const json = (o, s) => new Response(JSON.stringify(o), {status:s||200, headers:{'content-type':'application/json; charset=utf-8', ...CORS}});

/* ---------- سعر P2P: Binance أولاً، وإذا انحجب → Bybit ثم OKX ---------- */
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
function topAvg(prices, src){
  prices = prices.filter(x=>x>3 && x<40).sort((a,b)=>a-b);
  if(prices.length < 3) throw new Error(src+': إعلانات قليلة ('+prices.length+')');
  const top = prices.slice(0,5);
  return {avg: Math.round(top.reduce((a,x)=>a+x,0)/top.length*1000)/1000, top, source:src};
}
async function p2pBinance(h){
  const body = JSON.stringify({fiat:'LYD', page:1, rows:10, tradeType:'BUY', asset:'USDT', countries:[], proMerchantAds:false,
    shieldMerchantAds:false, filterType:'all', periods:[], additionalKycVerifyFilter:0, publisherType:null, payTypes:[], classifies:['mass','profession','fiat_trade']});
  const r = await fetch(h+'/bapi/c2c/v2/friendly/c2c/adv/search', {method:'POST', body, signal: AbortSignal.timeout(8000),
    headers:{'content-type':'application/json', 'accept':'application/json, text/plain, */*', 'user-agent':UA, 'clienttype':'web', 'lang':'ar',
      'origin':'https://p2p.binance.com', 'referer':'https://p2p.binance.com/ar/trade/all-payments/USDT?fiat=LYD'}});
  if(!r.ok) throw new Error('HTTP '+r.status);
  const j = await r.json();
  return topAvg((j.data||[]).map(a=>Number(a && a.adv && a.adv.price)), 'Binance');
}
async function p2pBybit(){
  const r = await fetch('https://api2.bybit.com/fiat/otc/item/online', {method:'POST', signal: AbortSignal.timeout(8000),
    headers:{'content-type':'application/json', 'accept':'application/json', 'user-agent':UA, 'origin':'https://www.bybit.com', 'referer':'https://www.bybit.com/'},
    body: JSON.stringify({userId:'', tokenId:'USDT', currencyId:'LYD', payment:[], side:'1', size:'10', page:'1', amount:'', authMaker:false, canTrade:false})});
  if(!r.ok) throw new Error('HTTP '+r.status);
  const j = await r.json();
  return topAvg(((j.result||{}).items||[]).map(a=>Number(a && a.price)), 'Bybit');
}
async function p2pOkx(){
  const r = await fetch('https://www.okx.com/v3/c2c/tradingOrders/books?quoteCurrency=lyd&baseCurrency=usdt&side=sell&paymentMethod=all&userType=all&showTrade=false&showFollow=false&showAlreadyTraded=false&isAbleFilter=false&receivingAds=false&t='+Date.now(),
    {signal: AbortSignal.timeout(8000), headers:{'accept':'application/json', 'user-agent':UA}});
  if(!r.ok) throw new Error('HTTP '+r.status);
  const j = await r.json();
  return topAvg(((j.data||{}).sell||[]).map(a=>Number(a && a.price)), 'OKX');
}
async function getP2P(){
  const tries = [
    ['Binance', ()=>p2pBinance('https://p2p.binance.com')],
    ['Binance', ()=>p2pBinance('https://www.binance.com')],
    ['Binance', ()=>p2pBinance('https://c2c.binance.com')],
    ['Binance', ()=>p2pBinance('https://www.binance.info')],
    ['Bybit', p2pBybit],
    ['OKX', p2pOkx],
  ];
  const errs = [];
  for(const [n, f] of tries){
    try{ const r = await f(); r.errs = errs; return r; }
    catch(e){ errs.push(n+' '+String(e.message||e).slice(0,60)); }
  }
  throw new Error('P2P: '+errs.join(' · '));
}

/* ---------- Firebase ---------- */
async function fbToken(env){
  if(!env.SITE_EMAIL || !env.SITE_PASSWORD) throw new Error('أسرار SITE_EMAIL و SITE_PASSWORD مش مضافة في Cloudflare');
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key='+FB_KEY, {method:'POST',
    headers:{'content-type':'application/json'}, body:JSON.stringify({email:env.SITE_EMAIL, password:env.SITE_PASSWORD, returnSecureToken:true})});
  const j = await r.json();
  if(!r.ok) throw new Error('دخول الموقع: '+((j.error&&j.error.message)||r.status));
  return j.idToken;
}
async function getDoc(name, token){
  const r = await fetch(DOC(name), {headers: token?{Authorization:'Bearer '+token}:{}});
  const j = await r.json();
  if(!r.ok) throw new Error('قراءة '+name+': '+((j.error&&j.error.status)||r.status));
  return {obj: JSON.parse((j.fields&&j.fields.data&&j.fields.data.stringValue)||'{}'), updateTime: j.updateTime};
}
async function putDoc(name, token, obj, updateTime){
  const url = DOC(name)+'?updateMask.fieldPaths=data&updateMask.fieldPaths=updatedAt&currentDocument.updateTime='+encodeURIComponent(updateTime);
  const r = await fetch(url, {method:'PATCH', headers:{Authorization:'Bearer '+token, 'content-type':'application/json'},
    body: JSON.stringify({fields:{data:{stringValue:JSON.stringify(obj)}, updatedAt:{timestampValue:new Date().toISOString()}}})});
  const j = await r.json().catch(()=>null);
  if(!r.ok){ const m = (j&&j.error&&(j.error.status||j.error.message))||('HTTP '+r.status); const e = new Error('حفظ '+name+': '+m); e.conflict = /FAILED_PRECONDITION|ABORTED/.test(m); throw e; }
  return j.updateTime;
}

/* ---------- نفس حسابات لوحة أسعار الموقع (منسوخة من لوحة الأدمن) ---------- */
function pricing(state){
  const prKey=(p,c)=>p.name+'|'+c.name;
  function prRate(d,cur){if(cur==='LYD')return 1;if(cur==='USD')return +d.sell||0;if(d.man[cur]>0)return +d.man[cur];if(d.fx[cur]>0)return (+d.sell||0)*d.fx[cur];return (state.rates&&state.rates[cur])||0;}
  function prCurs(){const u=new Set();state.products.forEach(p=>(p.countries||[]).forEach(c=>{if(c.currency&&c.currency!=='USD'&&c.currency!=='LYD')u.add(c.currency);}));Object.keys(state.rates||{}).forEach(k=>{if(k!=='USD'&&k!=='LYD')u.add(k);});return [...u];}
  function prItemCost(d,p,c,it){const k=prKey(p,c),o=d.item[k+'|'+it.label];if(o>0)return +o;const r=d.cost[k];return r>0?r*it.amount/100:null;}
  function prItemFix(d,p,c,it,noIp){const ik=prKey(p,c)+'|'+it.label,pct=+((d.mk||{})[ik])||0;if(pct>0&&d.buy>0){const cu=prItemCost(d,p,c,it);if(cu>0)return Math.ceil(cu*d.buy*(1+pct/100)-1e-9);}
    if(noIp)return null;const ip=+((d.ip||{})[ik])||0;if(!ip||!(it.amount>0)||c.currency==='LYD')return null;const r=prCRate(d,p,c);return r>0?Math.round(it.amount*r*(1+ip/100)):null;}
  function prAdj(d,p,c){if(c.currency==='LYD')return 0;const k=prKey(p,c),a=(d.ca||{})[k];if(a)return +a;return +((d.pa||{})[p.name])||0;}
  function prBase(d,p,c){const r=prRate(d,c.currency),a=prAdj(d,p,c);return a?r*(1+a/100):r;}
  function prAuto(d,p,c){const base=prBase(d,p,c),mp=+d.minP||0;
    if(!(mp>0)||!(d.buy>0)||c.currency==='LYD')return base;
    if(c.currency!=='USD'&&!(d.fx[c.currency]>0)&&!(d.man[c.currency]>0))return base;
    const k=prKey(p,c);let need=0;
    const items=c.custom?[{amount:100,_cu:d.cost[k]>0?+d.cost[k]:null}]:(c.prices||[]).filter(it=>!(prItemFix(d,p,c,it,1)>0)).map(it=>({amount:it.amount,_cu:prItemCost(d,p,c,it)}));
    items.forEach(it=>{if(!(it._cu>0)||!(it.amount>0))return;const t=it._cu*d.buy*(1+mp/100);const r=c.custom?t/it.amount:(Math.ceil(t-1e-9)-0.5+1e-6)/it.amount;if(r>need)need=r;});
    return need>base+1e-9?Math.ceil(need*100000)/100000:base;}
  function prMargin(d,p,c){if(c.currency==='LYD')return 0;const k=prKey(p,c),a=+((d.cm||{})[k])||0;if(a>0)return a;return +((d.pm||{})[p.name])||0;}
  function prCM(d,p,c){const pct=prMargin(d,p,c);if(!(pct>0)||!(d.buy>0))return null;const k=prKey(p,c);let need=0;
    const items=c.custom?[{amount:100,_cu:d.cost[k]>0?+d.cost[k]:null}]:(c.prices||[]).filter(it=>!(prItemFix(d,p,c,it,1)>0)).map(it=>({amount:it.amount,_cu:prItemCost(d,p,c,it)}));
    items.forEach(it=>{if(!(it._cu>0)||!(it.amount>0))return;const t=it._cu*d.buy*(1+pct/100);const r=c.custom?t/it.amount:(Math.ceil(t-1e-9)-0.5+1e-6)/it.amount;if(r>need)need=r;});
    return need>0?Math.ceil(need*100000)/100000:null;}
  function prCRate(d,p,c){const ov=(d.cr||{})[prKey(p,c)];if(ov>0)return +ov;const m=prCM(d,p,c);return m>0?m:prAuto(d,p,c);}
  function prIsAuto(d,p,c){const ov=(d.cr||{})[prKey(p,c)];if(ov>0)return false;if(prCM(d,p,c)>0)return true;if(prAdj(d,p,c))return true;return prAuto(d,p,c)>prRate(d,c.currency)+1e-9;}
  function prApplyRates(d){state.products.forEach(p=>(p.countries||[]).forEach(c=>{(c.prices||[]).forEach(it=>{const f=prItemFix(d,p,c,it);if(f>0)it.fix=f;else delete it.fix;});const v=(d.cr||{})[prKey(p,c)];if(v>0)c.rateOvr=+v;else if(prIsAuto(d,p,c))c.rateOvr=prCRate(d,p,c);else delete c.rateOvr;}));state.rates=state.rates||{};state.rates.USD=+d.sell;state.USD=+d.sell;prCurs().forEach(cur=>{const r=prRate(d,cur);if(r>0)state.rates[cur]=Math.round(r*10000)/10000;});}
  return {prApplyRates};
}

/* ---------- التحديث ---------- */
async function runFx(env, opts){
  opts = opts || {};
  const token = await fbToken(env);
  for(let attempt=0; attempt<3; attempt++){
    const priv = await getDoc('private', token);
    const d = priv.obj;
    ['fx','man','cost','item','cr','mk','pm','cm','pa','ca','ip'].forEach(k=>{ if(!d[k] || typeof d[k]!=='object') d[k] = {}; });
    const cfg = d.autoFx || {};
    if(cfg.on === false) return {skipped:'متوقف'};
    const diff = (cfg.diff===0 || cfg.diff) ? Number(cfg.diff) : 1;
    let p2p;
    try{ p2p = await getP2P(); }
    catch(e){
      d.autoFx = Object.assign({}, cfg, {err:e.message, errAt:new Date().toISOString()});
      try{ await putDoc('private', token, d, priv.updateTime); }catch(_){}
      throw e;
    }
    const target = Math.round((p2p.avg + diff)*1000)/1000;
    const old = Number(d.sell)||0;
    const buyChanged = Number(cfg.buy||0) !== Number(d.buy||0);
    if(Math.abs(old-target) < 0.0005 && !buyChanged && !opts.force){
      if(cfg.err || cfg.p2p !== p2p.avg || cfg.src !== p2p.source){
        d.autoFx = Object.assign({}, cfg, {p2p:p2p.avg, top:p2p.top, src:p2p.source, err:null, at:new Date().toISOString()});
        try{ await putDoc('private', token, d, priv.updateTime); }catch(_){}
      }
      return {unchanged:true, p2p:p2p.avg, sell:old, src:p2p.source};
    }
    if(!(Number(d.buy)>0)) throw new Error('سعر شراء الدولار في الموقع فاضي');
    d.sell = target;
    // 1) أسعار الموقع العامة
    const main = await getDoc('main', null);
    const state = main.obj;
    if(!Array.isArray(state.products) || !state.products.length) throw new Error('بيانات الموقع فاضية — ما تطبّق شي');
    pricing(state).prApplyRates(d);
    const pub = {}; PUB_KEYS.forEach(k=>{ if(state[k]!==undefined) pub[k] = state[k]; });
    try{ await putDoc('main', token, pub, main.updateTime); }
    catch(e){ if(e.conflict) continue; throw e; }
    // 2) لوحة الأسعار الخاصة
    const jump = old>0 ? (target-old)/old*100 : 0;
    d.autoFx = {on: cfg.on!==false, diff, p2p:p2p.avg, top:p2p.top, src:p2p.source, sell:target, prev:old, buy:Number(d.buy)||0,
      jump: Math.round(jump*100)/100, at:new Date().toISOString(), err:null,
      bigAt: Math.abs(jump)>=3 ? new Date().toISOString() : (cfg.bigAt||null), bigJump: Math.abs(jump)>=3 ? Math.round(jump*100)/100 : (cfg.bigJump||null), bigFrom: Math.abs(jump)>=3 ? old : (cfg.bigFrom||null)};
    try{ await putDoc('private', token, d, priv.updateTime); }
    catch(e){ if(e.conflict) continue; throw e; }
    return {applied:true, p2p:p2p.avg, from:old, sell:target, jump, src:p2p.source};
  }
  throw new Error('أسعار الموقع كانت تتعدل في نفس اللحظة — المحاولة الجاية بعد 30 دقيقة');
}

export default {
  async fetch(req, env, ctx){
    const u = new URL(req.url);
    if(req.method==='OPTIONS' && u.pathname.startsWith('/api/')) return new Response(null, {headers:CORS});
    if(u.pathname==='/api/status'){
      return json({secrets: !!(env.SITE_EMAIL && env.SITE_PASSWORD), worker:'ok', at:new Date().toISOString()});
    }
    if(u.pathname==='/api/p2p'){
      try{ return json(await getP2P()); }catch(e){ return json({error:e.message}, 502); }
    }
    if(u.pathname==='/api/fx-run'){
      try{ return json(await runFx(env, {force: u.searchParams.get('force')==='1'})); }catch(e){ return json({error:e.message}, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx){
    ctx.waitUntil(runFx(env).catch(e=>console.log('fx error', e.message)));
  }
};
