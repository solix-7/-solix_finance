/* SOLIX Finance — Cloudflare Worker
   - يخدم ملفات المنظومة (index.html)
   - /api/p2p     : سعر USDT/LYD من Binance P2P (متوسط أفضل 5 إعلانات)
   - /api/fx-run  : تحديث سعر بيع الدولار في الموقع الآن
   - كل 30 دقيقة (cron): سعر بيع الدولار في الموقع = متوسط P2P + الفرق، ويطبّق الأسعار على الموقع
   الأسرار المطلوبة في Cloudflare: SITE_EMAIL و SITE_PASSWORD (حساب أدمن الموقع) */

const FB_KEY = 'AIzaSyAXFouupTx1AzrJqN_gK6is3SFvc23KOA8';
const PROJECT = 'solix-33170';
const DOC = n => `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/store/${n}`;
const PUB_KEYS = ['products','rates','paymentMethods','deal','halqa','waNumber','USD','dataVer','ads','ann','social','nfxq','wd'];
const CORS = {'access-control-allow-origin':'*','access-control-allow-headers':'content-type','access-control-allow-methods':'GET,POST,OPTIONS'};
const json = (o, s) => new Response(JSON.stringify(o), {status:s||200, headers:{'content-type':'application/json; charset=utf-8', ...CORS}});

/* ---------- سعر Binance P2P (وإذا انحجب: السعر اليدوي من المنظومة صالح 15 دقيقة) ---------- */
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
  if(!r.ok){ const tx = (await r.text().catch(()=>'')).replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,70);
    throw new Error('HTTP '+r.status+(r.headers.get('server')?' ['+r.headers.get('server')+']':'')+(tx?' '+tx:'')); }
  const j = await r.json();
  return topAvg((j.data||[]).map(a=>Number(a && a.adv && a.adv.price)), 'Binance');
}
async function getP2P(){
  const tries = [
    ['Binance', ()=>p2pBinance('https://p2p.binance.com')],
    ['Binance', ()=>p2pBinance('https://www.binance.com')],
    ['Binance', ()=>p2pBinance('https://c2c.binance.com')],
  ];
  const errs = [];
  for(const [n, f] of tries){
    try{ const r = await f(); r.errs = errs; return r; }
    catch(e){ errs.push(String(e.message||e).slice(0,110)); }
  }
  throw new Error('Binance P2P محجوب عن السيرفر: '+errs[errs.length-1]);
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

/* ---------- الأسعار الخاصة (الثابتة) تتحرك مع الدولار ----------
   ref[k] = {b: السعر الأصلي, s: سعر الدولار وقتها, v: آخر قيمة كتبناها}
   لو تغيّر السعر من اللوحة (v ما تطابق) نعتبره سعر جديد ونبدأ منه */
function linkFixed(d, old, target){
  if(!(old>0) || !(target>0)) return;
  if(!d.linkRef || typeof d.linkRef!=='object') d.linkRef = {};
  const live = {};
  [['cr', d.cr||{}], ['man', d.man||{}]].forEach(([t, o])=> Object.keys(o).forEach(k=>{
    const v = Number(o[k]); if(!(v>0) || (t==='man' && (k==='USD'||k==='LYD'))) return;
    const id = t+':'+k; live[id] = 1;
    let ref = d.linkRef[id];
    if(!ref || Math.abs(ref.v - v) > 1e-9 || !(ref.b>0) || !(ref.s>0)) ref = {b:v, s:old, v};
    if(Math.abs(target - ref.s) < 0.0005) o[k] = ref.b;
    else o[k] = Math.round(ref.b*target/ref.s*100000)/100000;
    ref.v = o[k]; d.linkRef[id] = ref;
  }));
  Object.keys(d.linkRef).forEach(id=>{ if(!live[id]) delete d.linkRef[id]; });
}

/* ---------- منتج USDT: سعر كل شريحة = P2P + فرقها (مقرّب لأعلى 0.05) وما ينزل تحت التكلفة + 0.15 ---------- */
function applyUsdt(state, p2p, buy, cfg){
  if(!cfg || cfg.on === false) return null;
  const p = (state.products||[]).find(x => String(x.name||'').trim().toUpperCase() === 'USDT' && Array.isArray(x.tiers) && x.tiers.length);
  if(!p) return null;
  const diffs = (cfg.diffs||[]).map(Number);
  const up = v => Math.ceil(v*20 - 1e-9)/20;
  const floor = buy > 0 ? up(buy + 0.15) : 0;
  p.tiers.sort((a,b)=>(+a.from)-(+b.from)).forEach((t,i)=>{
    const df = diffs.length ? diffs[Math.min(i, diffs.length-1)] : 0.3;
    t.rate = Math.max(up(p2p + df), floor);
  });
  // نفس نموذج لوحة التحكم: سعر أساسي (أصغر شريحة) + فرق كل شريحة عنه
  p.ubase = +p.tiers[0].rate;
  p.tiers.forEach(t=>{ t.off = Math.round((+t.rate - p.ubase)*1e4)/1e4; });
  return p.tiers.map(t=>({from:+t.from, to:+t.to, rate:+t.rate}));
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
    let p2p, fresh = true;
    const man = cfg.manual && Number(cfg.manual.v) > 3 && (Date.now() - new Date(cfg.manual.at).getTime()) < 15*60e3 ? cfg.manual : null;
    if(opts.pushed){
      p2p = opts.pushed;
      if(cfg.p2p > 0 && Math.abs(p2p.avg - cfg.p2p)/cfg.p2p > 0.25) throw new Error('السعر الجديد '+p2p.avg+' بعيد جدًا عن الأخير '+cfg.p2p+' — ما طبّقته');
    } else if(man){
      p2p = {avg:Number(man.v), top:[Number(man.v)], source:'يدوي'};
    } else {
      try{ p2p = await getP2P(); }
      catch(e){
        const last = cfg.p2p > 0 && cfg.p2pAt && (Date.now() - new Date(cfg.p2pAt).getTime()) < 12*3600e3;
        if(last){ p2p = {avg:+cfg.p2p, top:cfg.top||[+cfg.p2p], source:cfg.src||'Binance'}; fresh = false; }
        else {
          const msg = 'ما وصل سعر Binance من اختصار الجوال من أكثر من 12 ساعة';
          d.autoFx = Object.assign({}, cfg, {err:msg, errAt:new Date().toISOString()});
          if(!opts.quiet || !cfg.err) try{ await putDoc('private', token, d, priv.updateTime); }catch(_){}
          throw new Error(msg);
        }
      }
    }
    const p2pAt = fresh ? new Date().toISOString() : cfg.p2pAt;
    const minSell = Number(d.buy) > 0 ? Math.round((Number(d.buy) + 0.15)*1000)/1000 : 0;   // ما ينزل تحت التكلفة + 0.15
    const target = Math.max(Math.round((p2p.avg + diff)*1000)/1000, minSell);
    const old = Number(d.sell)||0;
    const buyChanged = Number(cfg.buy||0) !== Number(d.buy||0);
    const usdtCfg = cfg.usdt || {on:true, diffs:[0.5, 0.35, 0.2]};
    const usdtChanged = JSON.stringify(usdtCfg) !== JSON.stringify(cfg.usdtApplied||null);
    const wdDiff = (cfg.wdDiff===0 || cfg.wdDiff) ? Number(cfg.wdDiff) : 0.3;
    const wdChanged = wdDiff !== (cfg.wdApplied===undefined ? null : cfg.wdApplied);
    // سعر البيع في P2P (اللي يبيع فيه الـUSDT) — يجي من الجوال مع سعر الشراء
    let sellP = null;
    if(opts.sell){ sellP = opts.sell; if(cfg.p2pSell > 0 && Math.abs(sellP.avg - cfg.p2pSell)/cfg.p2pSell > 0.25) sellP = null; }
    const sellAvg = sellP ? sellP.avg : (Number(cfg.p2pSell)||0);
    const sellAt = sellP ? new Date().toISOString() : (cfg.p2pSellAt||null);
    const sellChanged = !!sellP && Math.abs(sellP.avg - (Number(cfg.p2pSell)||0)) > 0.0005;
    const wdBase = sellAvg > 0 ? sellAvg : p2p.avg;
    const sellFields = {p2pSell: sellAvg||null, sellTop: sellP ? sellP.top : (cfg.sellTop||null), p2pSellAt: sellAt};
    if(Math.abs(old-target) < 0.0005 && !buyChanged && !usdtChanged && !wdChanged && !sellChanged && !opts.force){
      if(cfg.err || fresh){
        d.autoFx = Object.assign({}, cfg, sellFields, {p2p:p2p.avg, top:p2p.top, src:p2p.source, p2pAt, err:null, at:new Date().toISOString()});
        try{ await putDoc('private', token, d, priv.updateTime); }catch(_){}
      }
      return {unchanged:true, p2p:p2p.avg, sell:old, src:p2p.source};
    }
    if(!(Number(d.buy)>0)) throw new Error('سعر شراء الدولار في الموقع فاضي');
    linkFixed(d, old, target);
    d.sell = target;
    // 1) أسعار الموقع العامة
    const main = await getDoc('main', null);
    const state = main.obj;
    if(!Array.isArray(state.products) || !state.products.length) throw new Error('بيانات الموقع فاضية — ما تطبّق شي');
    // لو إعدادات السحب ضاعت من الموقع (حفظ من نسخة لوحة قديمة) نرجّعها من النسخة المحفوظة
    if((!state.wd || typeof state.wd!=='object') && cfg.wdCfg && typeof cfg.wdCfg==='object') state.wd = JSON.parse(JSON.stringify(cfg.wdCfg));
    pricing(state).prApplyRates(d);
    const usdtTiers = applyUsdt(state, p2p.avg, Number(d.buy)||0, usdtCfg);
    if(state.wd && typeof state.wd==='object'){ state.wd.rate = Math.round((wdBase - wdDiff)*1000)/1000; }   // سعر السحب = سعر البيع في P2P − الفرق
    // سعر الدفع بـ USDT في الموقع = نفس سعر السحب (نشتري الـ USDT من الزبون بنفس الشروط)
    const payRate = Math.round((wdBase - wdDiff)*1000)/1000;
    if(payRate>0 && Array.isArray(state.paymentMethods)) state.paymentMethods.forEach(pm=>{ if(pm && pm.kind==='usdt') pm.usdtRate = payRate; });
    const pub = {}; PUB_KEYS.forEach(k=>{ if(state[k]!==undefined) pub[k] = state[k]; });
    try{ await putDoc('main', token, pub, main.updateTime); }
    catch(e){ if(e.conflict) continue; throw e; }
    // 2) لوحة الأسعار الخاصة
    const jump = old>0 ? (target-old)/old*100 : 0;
    d.autoFx = {on: cfg.on!==false, diff, usdt:usdtCfg, usdtApplied:usdtCfg, usdtTiers, wdDiff, wdApplied:wdDiff, wdRate: state.wd ? state.wd.rate : null, usdtPayRate: payRate>0 ? payRate : null, wdCfg: state.wd ? {on:!!state.wd.on, min:state.wd.min||0, max:state.wd.max||0, nets:state.wd.nets||[]} : (cfg.wdCfg||null), ...sellFields, p2p:p2p.avg, top:p2p.top, src:p2p.source, p2pAt, sell:target, prev:old, buy:Number(d.buy)||0,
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
      return json({secrets: !!(env.SITE_EMAIL && env.SITE_PASSWORD), push: !!env.FX_PUSH_KEY, worker:'ok', at:new Date().toISOString()});
    }
    if(u.pathname==='/api/cfg'){
      /* بيانات ربط المنظومة: الرابط والمفتاح العام فقط. أي مفتاح سري ينرفض وما يطلعش أبداً */
      const raw = (env.SUPA_URL||'').trim(), m = raw.match(/([a-z0-9]{15,})\.supabase\.co/i), url = m ? 'https://'+m[1].toLowerCase()+'.supabase.co' : raw, key = (env.SUPA_KEY||'').trim();
      let pub = /^sb_publishable_/.test(key);
      if(!pub) try{ pub = JSON.parse(atob(key.split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).role==='anon'; }catch(e){}
      const ok = pub && /^https:\/\/[a-z0-9]+\.supabase\.co$/i.test(url);
      return new Response(JSON.stringify(ok ? {url, anonKey:key} : {error: !url||!key ? 'missing' : !pub ? 'not_public_key' : 'bad_url'}),
        {headers:{'content-type':'application/json','cache-control':'no-store'}});
    }
    if(u.pathname==='/api/p2p'){
      try{ return json(await getP2P()); }catch(e){ return json({error:e.message}, 502); }
    }
    if(u.pathname==='/api/fx-run'){
      try{ return json(await runFx(env, {force: u.searchParams.get('force')==='1'})); }catch(e){ return json({error:e.message}, 500); }
    }
    if(u.pathname==='/api/fx-push'){
      // اختصار الآيفون يرسل رد Binance P2P كما هو
      const say = (ok, msg, s) => new Response((ok?'✅ ':'⚠️ ')+msg, {status:s||200, headers:{'content-type':'text/plain; charset=utf-8', ...CORS}});
      if(!env.FX_PUSH_KEY) return say(false, 'FX_PUSH_KEY مش مضاف في Cloudflare', 500);
      if((u.searchParams.get('k')||'') !== env.FX_PUSH_KEY) return say(false, 'الرمز غلط', 403);
      try{
        const raw = (u.searchParams.get('p')||'') + ' ' + (req.headers.get('x-buy')||'') + ' ' + (req.method==='POST' ? await req.text() : '');
        let prices = [];
        try{ const j = JSON.parse(raw); prices = (j.data||[]).map(a=>Number(a && a.adv && a.adv.price)); }catch(_){}
        if(prices.filter(x=>x>0).length < 3) prices = [...raw.matchAll(/"price"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)/g)].map(m=>Number(m[1]));
        if(prices.filter(x=>x>0).length < 3) prices = (raw.match(/[0-9]+\.[0-9]+/g)||[]).map(Number);
        const p2p = topAvg(prices, 'Binance (الجوال)');
        let sell = null;   // s = أسعار إعلانات البيع (أعلى 5 = أفضل سعر تبيع فيه)
        const sp = (((u.searchParams.get('s')||'')+' '+(req.headers.get('x-sell')||'')).match(/[0-9]+\.[0-9]+|[0-9]+/g)||[]).map(Number).filter(x=>x>3 && x<40).sort((a,b)=>b-a);
        if(sp.length >= 3){ const tp = sp.slice(0,5); sell = {avg: Math.round(tp.reduce((a,x)=>a+x,0)/tp.length*1000)/1000, top: tp}; }
        const r = await runFx(env, {force:true, pushed:p2p, sell});
        if(r.skipped) return say(true, 'التحديث متوقف من المنظومة');
        return say(true, 'سعر الموقع '+r.sell+' (P2P '+p2p.avg+')'+(sell?' · بيع '+sell.avg:''));
      }catch(e){ return say(false, e.message, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx){
    ctx.waitUntil(runFx(env, {quiet:true}).catch(e=>console.log('fx error', e.message)));
  }
};
