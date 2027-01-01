const enc=new TextEncoder();
async function hmac(secret,data){const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const s=await crypto.subtle.sign('HMAC',k,enc.encode(data));return btoa(String.fromCharCode(...new Uint8Array(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function b64u(s){return btoa(unescape(encodeURIComponent(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function unb64u(s){return decodeURIComponent(escape(atob(s.replace(/-/g,'+').replace(/_/g,'/'))))}
async function makeSession(env,user){const p=b64u(JSON.stringify({...user,exp:Date.now()+1000*60*60*24*30}));return p+'.'+await hmac(env.SESSION_SECRET||'dev',p)}
async function readSession(env,req){const c=(req.headers.get('cookie')||'').match(/session=([^;]+)/);if(!c)return null;const[p,s]=c[1].split('.');if(!p||s!==await hmac(env.SESSION_SECRET||'dev',p))return null;try{const u=JSON.parse(unb64u(p));return u.exp>Date.now()?u:null}catch{return null}}

async function ensureTables(env){if(!env.DB)return;await env.DB.batch([
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS members(provider TEXT,id TEXT,nickname TEXT,created_at TEXT,last_login_at TEXT,login_count INTEGER DEFAULT 0,PRIMARY KEY(provider,id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS participations(provider TEXT,member_id TEXT,event_id TEXT,title TEXT,organizer TEXT,announcement_date TEXT,winner_url TEXT,notified_at TEXT,PRIMARY KEY(provider,member_id,event_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS profiles(provider TEXT,member_id TEXT,profile_json TEXT,updated_at TEXT,PRIMARY KEY(provider,member_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS classifications(provider TEXT,member_id TEXT,event_id TEXT,state TEXT,updated_at TEXT,PRIMARY KEY(provider,member_id,event_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_subscriptions(provider TEXT,member_id TEXT,endpoint TEXT PRIMARY KEY,p256dh TEXT,auth TEXT,created_at TEXT)`),
 // 관리자 '가중치 관리' 설정과 기존 분류 이력 시드. 설정은 관리자가
 // POST /api/admin/weight-settings로 밀어 넣고 클라이언트가 읽어
 // 분류 스냅샷을 재생한다. 시드는 회원 본인이 로그인 후 1회 받아
 // 프로필 스냅샷에 병합한다(가중치 계산은 클라이언트 한곳).
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS member_history_seed(provider TEXT,member_id TEXT,event_key TEXT,state TEXT,inputs_json TEXT,first_seen_at INTEGER,PRIMARY KEY(provider,member_id,event_key))`)
] );try{await env.DB.prepare(`ALTER TABLE participations ADD COLUMN organizer TEXT`).run()}catch(e){}}
async function recordMember(env,u){if(!env.DB)return;await ensureTables(env);const now=new Date().toISOString();
 await env.DB.prepare(`INSERT INTO members VALUES(?,?,?,?,?,1) ON CONFLICT(provider,id) DO UPDATE SET nickname=excluded.nickname,last_login_at=excluded.last_login_at,login_count=login_count+1`).bind(u.provider,u.id,u.nickname,now,now).run()}
const b64ub=b=>{let s='';new Uint8Array(b).forEach(c=>s+=String.fromCharCode(c));return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'')};
const ub64=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(s.length/4)*4,'=')),c=>c.charCodeAt(0));
const concat=(...a)=>{let n=a.reduce((x,y)=>x+y.length,0),o=new Uint8Array(n),i=0;for(const x of a){o.set(x,i);i+=x.length}return o};
async function hkdf(salt,ikm,info,len){const k=await crypto.subtle.importKey('raw',ikm,'HKDF',false,['deriveBits']);return new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt,info},k,len*8))}
async function sendPush(env,sub,payload){
 const aud=new URL(sub.endpoint).origin;
 const h=b64ub(new TextEncoder().encode(JSON.stringify({typ:'JWT',alg:'ES256'})));
 const c=b64ub(new TextEncoder().encode(JSON.stringify({aud,exp:Math.floor(Date.now()/1000)+3600,sub:'https://event-picker.2020pipeman.workers.dev/'})));
 const pub=ub64(env.VAPID_PUBLIC_KEY);
 const key=await crypto.subtle.importKey('jwk',{kty:'EC',crv:'P-256',x:b64ub(pub.slice(1,33)),y:b64ub(pub.slice(33,65)),d:env.VAPID_PRIVATE_KEY},{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
 const sig=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,new TextEncoder().encode(h+'.'+c));
 try{const verifyKey=await crypto.subtle.importKey('raw',pub,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);const pairValid=await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},verifyKey,sig,new TextEncoder().encode(h+'.'+c));console.log('push vapid jwt check',{aud,sub:'https://event-picker.2020pipeman.workers.dev/',pairValid,publicMatchesClient:env.VAPID_PUBLIC_KEY==='BHJdWiRHuB_KxDis-6QhUheZxNKOEnzNS5SGt8XTnZqmYECfLsLP30kucrQqBAGPMnBj-w65k7lcxbA9q23pUhU',privateKeyLength:(env.VAPID_PRIVATE_KEY||'').length})}catch(e){console.error('push vapid jwt check failed',e&&e.stack||e)}
 const jwt=h+'.'+c+'.'+b64ub(sig);
 const salt=crypto.getRandomValues(new Uint8Array(16));
 const server=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
 const serverPub=new Uint8Array(await crypto.subtle.exportKey('raw',server.publicKey));
 const clientPub=ub64(sub.p256dh);
 const clientKey=await crypto.subtle.importKey('raw',clientPub,{name:'ECDH',namedCurve:'P-256'},false,[]);
 const secret=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:clientKey},server.privateKey,256));
 const info=concat(new TextEncoder().encode('WebPush: info\0'),clientPub,serverPub);
 const ikm=await hkdf(ub64(sub.auth),secret,info,32);
 const cek=await hkdf(salt,ikm,new TextEncoder().encode('Content-Encoding: aes128gcm\0'),16);
 const nonce=await hkdf(salt,ikm,new TextEncoder().encode('Content-Encoding: nonce\0'),12);
 const aes=await crypto.subtle.importKey('raw',cek,'AES-GCM',false,['encrypt']);
 const plain=concat(new TextEncoder().encode(JSON.stringify(payload)),new Uint8Array([2]));
 const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce},aes,plain));
 const header=concat(salt,new Uint8Array([0,0,16,0,65]),serverPub);
 const body=concat(header,cipher);
 return fetch(sub.endpoint,{method:'POST',headers:{Authorization:'vapid t='+jwt+', k='+env.VAPID_PUBLIC_KEY,'Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream',TTL:'86400'},body});
}
async function scheduled(env){
 console.log('push scheduled start',new Date().toISOString(),{db:!!env.DB,vapid:!!env.VAPID_PUBLIC_KEY,vapidPublicKeyLength:(env.VAPID_PUBLIC_KEY||'').length,vapidPublicKeyMatchesClient:env.VAPID_PUBLIC_KEY==='BHJdWiRHuB_KxDis-6QhUheZxNKOEnzNS5SGt8XTnZqmYECfLsLP30kucrQqBAGPMnBj-w65k7lcxbA9q23pUhU',vapidPrivateKeyLength:(env.VAPID_PRIVATE_KEY||'').length});
 if(!env.DB||!env.VAPID_PUBLIC_KEY){console.error('push scheduled missing binding');return}await ensureTables(env);
 const today=new Date(Date.now()+9*3600*1000).toISOString().slice(0,10);
 const rows=(await env.DB.prepare(`SELECT p.*,s.endpoint,s.p256dh,s.auth FROM participations p JOIN push_subscriptions s ON s.provider=p.provider AND s.member_id=p.member_id WHERE p.announcement_date=? AND p.notified_at IS NULL`).bind(today).all()).results;
 console.log('push scheduled rows',today,rows.length,rows.map(r=>({event_id:r.event_id,title:r.title,announcement_date:r.announcement_date})));
 for(const r of rows){try{const res=await sendPush(env,r,{title:'오늘 당첨자 발표일이에요',body:(r.organizer?'['+r.organizer+'] ':'')+r.title,url:r.winner_url||'/'});
  const responseBody=await res.text().catch(()=> '');console.log('push send result',r.event_id,res.status,new URL(r.endpoint).origin,responseBody.slice(0,1000));if(res.ok||res.status===201)await env.DB.prepare(`UPDATE participations SET notified_at=? WHERE provider=? AND member_id=? AND event_id=?`).bind(new Date().toISOString(),r.provider,r.member_id,r.event_id).run();}catch(e){console.error('push send failed',r.event_id,e&&e.stack||e)}}
 console.log('push scheduled done');
}
// ---- 기기 간 프로필 병합 -------------------------------------------------
// 분류는 이벤트 단위로 수정 시각(stateMeta.updatedAt)이 최신인 쪽이
// 이기고, 분류 해제(state:null, tombstone)도 같은 규칙으로 전파된다.
// 메타가 없는 기존 데이터는 updatedAt 0이라 첫 병합 때 합집합이 된다.
// 설정(관심 경품·현금성·취향)은 settingsUpdatedAt이 최신인 쪽을 택한다.
const VALID_STATES=['joined','thinking','not_interested','cannot_join'];
function profileMeta(prof){
 const meta={};
 if(prof&&typeof prof==='object'){
  for(const[id,row]of Object.entries(prof.stateMeta||{})){
   if(row&&typeof row==='object')meta[id]={state:VALID_STATES.includes(row.state)?row.state:null,updatedAt:Number(row.updatedAt)||0};
  }
  for(const[id,st]of Object.entries(prof.states||{})){
   if(VALID_STATES.includes(st)&&!meta[id])meta[id]={state:st,updatedAt:0};
  }
 }
 return meta;
}
export function mergeProfiles(existing,incoming,classificationRows=[]){
 const a=existing&&typeof existing==='object'?existing:{};
 const b=incoming&&typeof incoming==='object'?incoming:{};
 const metaA=profileMeta(a),metaB=profileMeta(b);
 // classifications 테이블에만 남은 기존 분류(옛 덮어쓰기로 프로필에서
 // 사라진 건)를 복구 후보로 넣는다. 메타가 이미 있는 건은 건드리지
 // 않아 tombstone이 되살아나지 않는다.
 for(const r of classificationRows){
  const id=String(r.event_id||'');
  if(!id||metaA[id]||metaB[id])continue;
  if(VALID_STATES.includes(r.state))metaA[id]={state:r.state,updatedAt:Date.parse(r.updated_at||'')||0};
  else if(r.state===''||r.state==null)metaA[id]={state:null,updatedAt:Date.parse(r.updated_at||'')||0};
 }
 const stateMeta={},states={};
 for(const id of new Set([...Object.keys(metaA),...Object.keys(metaB)])){
  const x=metaA[id],y=metaB[id];
  let win;
  if(!x)win=y;else if(!y)win=x;
  else if(y.updatedAt>x.updatedAt)win=y;
  else if(x.updatedAt>y.updatedAt)win=x;
  else win=y.state?y:x; // 동시각이면 분류 있는 쪽(합집합 방향)
  stateMeta[id]=win;
  if(win.state)states[id]=win.state;
 }
 // 설정: 최신 수정 쪽. 둘 다 시각이 없으면(기존 데이터) 비어 있지
 // 않은 쪽을 살리고 관심 경품은 합친다.
 const tA=Number(a.settingsUpdatedAt)||0,tB=Number(b.settingsUpdatedAt)||0;
 let settings,settingsUpdatedAt;
 if(tB>tA){settings=b;settingsUpdatedAt=tB}
 else if(tA>tB){settings=a;settingsUpdatedAt=tA}
 else{
  settings={...a,...b,
   interests:[...new Set([...(a.interests||[]),...(b.interests||[])])],
   tasteText:(b.tasteText||'').length>=(a.tasteText||'').length?(b.tasteText||''):(a.tasteText||''),
   cash:(b.cash&&b.cash.enabled)?b.cash:(a.cash||b.cash)};
  settingsUpdatedAt=tA;
 }
 // 학습 스냅샷: 이긴 분류 기준으로 합치고 입력이 있는 쪽을 살린다.
 const clsA=a.learning?.classifications||{},clsB=b.learning?.classifications||{};
 const classifications={};
 for(const[id,st]of Object.entries(states)){
  const x=clsA[id],y=clsB[id];
  const pick=(y?.inputs?.length?y:null)||(x?.inputs?.length?x:null)||y||x||{};
  classifications[id]={state:st,inputs:pick.inputs||[],
   eligibilityTags:st==='cannot_join'?[...new Set([...(x?.eligibilityTags||[]),...(y?.eligibilityTags||[])])]:[],
   order:[x?.order,y?.order].filter(n=>Number(n)>0).sort((m,n)=>m-n)[0]||0};
 }
 const joinedCards={};
 for(const[id,st]of Object.entries(states)){
  if(st!=='joined')continue;
  const card=b.joinedCards?.[id]||a.joinedCards?.[id];
  if(card)joinedCards[id]=card;
 }
 const seeded=[a.learning?.historySeededAt,b.learning?.historySeededAt].filter(Boolean).sort()[0]||null;
 return {...settings,states,stateMeta,settingsUpdatedAt,joinedCards,
  account:b.account||a.account,
  learning:{...(settings.learning||{}),version:2,classifications,
   eligibility:settings.learning?.eligibility||{},
   tasteAutoText:settings.learning?.tasteAutoText||'',
   personalFeatures:settings.learning?.personalFeatures||[],
   historySeededAt:seeded}};
}
export default{scheduled:async(e,env)=>scheduled(env),async fetch(req,env){
 const url=new URL(req.url);
 if(url.pathname==='/auth/kakao'){
   if(!env.KAKAO_REST_API_KEY)return new Response('Kakao login not configured',{status:503});
   const redirect=`${url.origin}/auth/kakao/callback`;
   return Response.redirect(`https://kauth.kakao.com/oauth/authorize?client_id=${env.KAKAO_REST_API_KEY}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code`,302);
 }
 if(url.pathname==='/auth/kakao/callback'){
   const code=url.searchParams.get('code');if(!code)return Response.redirect(url.origin+'/?login=failed',302);
   const body=new URLSearchParams({grant_type:'authorization_code',client_id:env.KAKAO_REST_API_KEY,redirect_uri:`${url.origin}/auth/kakao/callback`,code});
   if(env.KAKAO_CLIENT_SECRET)body.set('client_secret',env.KAKAO_CLIENT_SECRET);
   const tr=await fetch('https://kauth.kakao.com/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body});
   const tok=await tr.json();if(!tok.access_token)return Response.redirect(url.origin+'/?login=failed',302);
   const ur=await fetch('https://kapi.kakao.com/v2/user/me',{headers:{Authorization:`Bearer ${tok.access_token}`}});
   const u=await ur.json();
   const animals=['돌고래','고양이','강아지','토끼','여우','곰','판다','펭귄','부엉이','다람쥐','고슴도치','수달','라쿤','알파카','코알라','해바라기','민들레','튤립','장미','벚꽃','소나무','대나무','선인장','라벤더','데이지'];const nickname=u.kakao_account?.profile?.nickname||u.properties?.nickname||('익명의'+animals[Math.floor(Math.random()*animals.length)]+Math.floor(10+Math.random()*90));
   const session=await makeSession(env,{provider:'kakao',id:String(u.id),nickname});await recordMember(env,{provider:'kakao',id:String(u.id),nickname});
   return new Response(null,{status:302,headers:{Location:url.origin+'/?migrate=1', 'Set-Cookie':`session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60*60*24*30}`}});
 }

 if(url.pathname==='/auth/google'){
   if(!env.GOOGLE_CLIENT_ID)return new Response('Google login not configured',{status:503});
   const q=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:`${url.origin}/auth/google/callback`,response_type:'code',scope:'openid profile',access_type:'online',prompt:'select_account'});
   return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?'+q,302);
 }
 if(url.pathname==='/auth/google/callback'){
   const code=url.searchParams.get('code');if(!code)return Response.redirect(url.origin+'/?login=failed',302);
   const tr=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code,client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,redirect_uri:`${url.origin}/auth/google/callback`,grant_type:'authorization_code'})});
   const tok=await tr.json();if(!tok.access_token)return Response.redirect(url.origin+'/?login=failed',302);
   const ur=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:`Bearer ${tok.access_token}`}});
   const u=await ur.json();
   const gn=u.name||'구글 사용자';const session=await makeSession(env,{provider:'google',id:String(u.sub),nickname:gn});await recordMember(env,{provider:'google',id:String(u.sub),nickname:gn});
   return new Response(null,{status:302,headers:{Location:url.origin+'/?migrate=1','Set-Cookie':`session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60*60*24*30}`}});
 }
 if(url.pathname==='/auth/logout'){return new Response(null,{status:302,headers:{Location:url.origin+'/', 'Set-Cookie':'session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'}})}
 if(url.pathname==='/api/me'){const u=await readSession(env,req);return Response.json(u?{loggedIn:true,nickname:u.nickname,provider:u.provider}:{loggedIn:false})}

 if(url.pathname==='/api/participations'&&req.method==='GET'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);
  const rows=(await env.DB.prepare('SELECT event_id,title,organizer,announcement_date,winner_url FROM participations WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  return Response.json({ok:true,items:rows.map(r=>({id:r.event_id,title:r.title,organizer:r.organizer,announcement_date:r.announcement_date,winner_url:r.winner_url}))})}
 if(url.pathname==='/api/participations'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const payload=await req.json();const items=Array.isArray(payload)?payload:(payload.items||[]);if(!Array.isArray(payload)&&payload.replace){const keep=items.map(it=>String(it.id));if(keep.length)await env.DB.prepare(`DELETE FROM participations WHERE provider=? AND member_id=? AND event_id NOT IN (${keep.map(()=>'?').join(',')})`).bind(u.provider,u.id,...keep).run();else await env.DB.prepare(`DELETE FROM participations WHERE provider=? AND member_id=?`).bind(u.provider,u.id).run();}
  for(const it of items){await env.DB.prepare(`INSERT INTO participations(provider,member_id,event_id,title,organizer,announcement_date,winner_url) VALUES(?,?,?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET title=excluded.title,organizer=excluded.organizer,announcement_date=excluded.announcement_date,winner_url=excluded.winner_url`).bind(u.provider,u.id,String(it.id),it.title||'',it.organizer||null,it.announcement_date||null,it.winner_url||null).run()}
  return Response.json({ok:true,count:items.length})}
 if(url.pathname==='/api/push-subscribe'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const sub=await req.json();
  await env.DB.prepare(`INSERT INTO push_subscriptions VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET provider=excluded.provider,member_id=excluded.member_id`).bind(u.provider,u.id,sub.endpoint,sub.keys?.p256dh||'',sub.keys?.auth||'',new Date().toISOString()).run();
  return Response.json({ok:true})}
 if(url.pathname==='/api/db-check'){if(!env.DB)return Response.json({db:false});await ensureTables(env);const r=await env.DB.prepare('SELECT COUNT(*) c FROM members').first();return Response.json({db:true,members:r.c})}

 // 분류 동기화: 서버가 원본이다. 클라이언트는 바뀐 이벤트만 보내고
 // (단건 또는 오프라인 큐 배치), 다른 기기는 GET으로 받아 병합한다.
 if(url.pathname==='/api/classifications'&&req.method==='GET'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);
  const r=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();
  let prof=null;try{prof=r?JSON.parse(r.profile_json):null}catch(e){}
  const rows=(await env.DB.prepare('SELECT event_id,state,updated_at FROM classifications WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  const merged=mergeProfiles(prof,{},rows);
  return Response.json({ok:true,states:merged.states,stateMeta:merged.stateMeta,joinedCards:merged.joinedCards,classifications:merged.learning.classifications})}
 if(url.pathname==='/api/classifications'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);
  const body=await req.json().catch(()=>null);
  const changes=Array.isArray(body?.changes)?body.changes:(body?.event_id?[body]:[]);
  const cur=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();
  let prof=null;try{prof=cur?JSON.parse(cur.profile_json):null}catch(e){}
  const rows=(await env.DB.prepare('SELECT event_id,state,updated_at FROM classifications WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  prof=mergeProfiles(prof,{},rows);
  let applied=0;
  for(const ch of changes){
   const id=String(ch?.event_id||'');if(!id)continue;
   const state=VALID_STATES.includes(ch.state)?ch.state:null;
   const updatedAt=Number(ch.updatedAt)||Date.now();
   const existing=prof.stateMeta[id];
   if(existing&&(existing.updatedAt>updatedAt||(existing.updatedAt===updatedAt&&!state&&existing.state)))continue;
   prof.stateMeta[id]={state,updatedAt};applied++;
   if(state)prof.states[id]=state;else delete prof.states[id];
   if(state==='joined'&&ch.card)prof.joinedCards[id]=ch.card;
   if(state!=='joined')delete prof.joinedCards[id];
   if(state)prof.learning.classifications[id]={state,inputs:ch.snapshot?.inputs||prof.learning.classifications[id]?.inputs||[],
    eligibilityTags:state==='cannot_join'?(ch.snapshot?.eligibilityTags||[]):[],
    order:ch.snapshot?.order||prof.learning.classifications[id]?.order||updatedAt};
   else delete prof.learning.classifications[id];
   await env.DB.prepare(`INSERT INTO classifications VALUES(?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(u.provider,u.id,id,state||'',new Date(updatedAt).toISOString()).run();
   if(state==='joined'&&ch.card)await env.DB.prepare(`INSERT INTO participations(provider,member_id,event_id,title,organizer,announcement_date,winner_url) VALUES(?,?,?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET title=excluded.title,organizer=excluded.organizer,announcement_date=excluded.announcement_date,winner_url=excluded.winner_url`).bind(u.provider,u.id,id,ch.card.title||'',ch.card.organizer||null,ch.card.announcement_at||null,ch.card.winner_url||null).run();
   else if(state!=='joined')await env.DB.prepare(`DELETE FROM participations WHERE provider=? AND member_id=? AND event_id=?`).bind(u.provider,u.id,id).run();
  }
  await env.DB.prepare(`INSERT INTO profiles VALUES(?,?,?,?) ON CONFLICT(provider,member_id) DO UPDATE SET profile_json=excluded.profile_json,updated_at=excluded.updated_at`).bind(u.provider,u.id,JSON.stringify(prof),new Date().toISOString()).run();
  return Response.json({ok:true,applied,states:prof.states,stateMeta:prof.stateMeta,joinedCards:prof.joinedCards,classifications:prof.learning.classifications})}
 // 설정 동기화: 분류와 분리해 프로필 단위 최신 수정 시각으로 맞춘다.
 if(url.pathname==='/api/settings'&&(req.method==='GET'||req.method==='POST')){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);
  const cur=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();
  let prof=null;try{prof=cur?JSON.parse(cur.profile_json):null}catch(e){}
  prof=mergeProfiles(prof,{},[]);
  if(req.method==='POST'){
   const body=await req.json().catch(()=>null)||{};
   const incoming={interests:Array.isArray(body.interests)?body.interests:[],cash:body.cash||prof.cash,
    tasteText:typeof body.tasteText==='string'?body.tasteText:'',
    settingsUpdatedAt:Number(body.settingsUpdatedAt)||0,
    learning:{...prof.learning,tasteAutoText:body.tasteAutoText||'',personalFeatures:Array.isArray(body.personalFeatures)?body.personalFeatures:[]}};
   const merged=mergeProfiles(prof,incoming,[]);
   prof={...merged,states:prof.states,stateMeta:prof.stateMeta,joinedCards:prof.joinedCards,
    learning:{...merged.learning,classifications:prof.learning.classifications,historySeededAt:prof.learning.historySeededAt}};
   await env.DB.prepare(`INSERT INTO profiles VALUES(?,?,?,?) ON CONFLICT(provider,member_id) DO UPDATE SET profile_json=excluded.profile_json,updated_at=excluded.updated_at`).bind(u.provider,u.id,JSON.stringify(prof),new Date().toISOString()).run();
  }
  return Response.json({ok:true,interests:prof.interests||[],cash:prof.cash,tasteText:prof.tasteText||'',
   tasteAutoText:prof.learning?.tasteAutoText||'',personalFeatures:prof.learning?.personalFeatures||[],
   settingsUpdatedAt:prof.settingsUpdatedAt||0})}
 if(url.pathname==='/api/profile'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const prof=await req.json();const now=new Date().toISOString();
  // 덮어쓰지 않고 기존 프로필·분류 테이블과 이벤트 단위로 병합한다.
  const cur=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();
  let existing=null;try{existing=cur?JSON.parse(cur.profile_json):null}catch(e){}
  const rows=(await env.DB.prepare('SELECT event_id,state,updated_at FROM classifications WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  const merged=mergeProfiles(existing,prof,rows);
  await env.DB.prepare(`INSERT INTO profiles VALUES(?,?,?,?) ON CONFLICT(provider,member_id) DO UPDATE SET profile_json=excluded.profile_json,updated_at=excluded.updated_at`).bind(u.provider,u.id,JSON.stringify(merged),now).run();
  // tombstone은 state=''로 남겨 다른 기기의 옛 분류가 되살아나지 않게 한다.
  for(const [eid,row] of Object.entries(merged.stateMeta)){await env.DB.prepare(`INSERT INTO classifications VALUES(?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(u.provider,u.id,String(eid),row.state||'',row.updatedAt?new Date(row.updatedAt).toISOString():now).run()}
  return Response.json({ok:true,classifications:Object.keys(merged.states).length,profile:merged})}
 if(url.pathname==='/api/profile'&&req.method==='GET'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const r=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();
  if(!r)return Response.json(null);
  let prof=null;try{prof=JSON.parse(r.profile_json)}catch(e){}
  const rows=(await env.DB.prepare('SELECT event_id,state,updated_at FROM classifications WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  return Response.json(mergeProfiles(prof,{},rows))}

 if(url.pathname==='/api/admin/stats'){if(!env.ADMIN_TOKEN||req.headers.get('x-admin-token')!==env.ADMIN_TOKEN)return Response.json({ok:false},{status:403});await ensureTables(env);
  const q=async sql=>(await env.DB.prepare(sql).all()).results;
  return Response.json({members:await q('SELECT m.*,EXISTS(SELECT 1 FROM push_subscriptions s WHERE s.provider=m.provider AND s.member_id=m.id) AS push_enabled FROM members m ORDER BY m.last_login_at DESC'),
   profiles:await q('SELECT provider,member_id,profile_json,updated_at FROM profiles'),
   classifications:await q("SELECT state,COUNT(*) c FROM classifications WHERE state<>'' GROUP BY state"),
   participations:await q('SELECT event_id,title,COUNT(*) c FROM participations GROUP BY event_id,title ORDER BY c DESC LIMIT 50')})}

 if(url.pathname==='/api/push-test'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);
  const subs=(await env.DB.prepare('SELECT * FROM push_subscriptions WHERE provider=? AND member_id=?').bind(u.provider,u.id).all()).results;
  let sent=0;for(const sub of subs){const r=await sendPush(env,sub,{title:'루돌뿌 테스트 알림',body:'푸시 알림이 정상 동작합니다.',url:'/'});if(r.ok||r.status===201)sent++}
  return Response.json({ok:true,subscriptions:subs.length,sent})}

 // ---- 특성 가중치 설정·분류 이력 시드 -----------------------------------
 // 기본값은 관리자 DB weight_learning_settings_v1 현재 값과 같다.
 // 관리자에서 설정을 바꾸면 그쪽이 POST /api/admin/weight-settings로
 // 새 설정을 밀어 넣어야 상용에 반영된다(반영 경로는 이 엔드포인트뿐).
 const DEFAULT_WEIGHT_SETTINGS={joined_target:1,thinking_target:0.5,not_interested_target:0,thinking_strength:0.4,base_learning_rate:0.5,decay_base:10,weight_cap:3,regularization:0.01};
 const WEIGHT_SETTING_RANGES={joined_target:[0,1],thinking_target:[0,1],not_interested_target:[0,1],thinking_strength:[0,1],base_learning_rate:[0.01,2],decay_base:[1,1000],weight_cap:[0.1,10],regularization:[0,0.1]};
 const validWeightSettings=(raw)=>{if(!raw||typeof raw!=='object')return null;const out={};for(const[k,[min,max]]of Object.entries(WEIGHT_SETTING_RANGES)){const v=Number(raw[k]);if(!Number.isFinite(v)||v<min||v>max)return null;out[k]=v}return out};
 if(url.pathname==='/api/weight-settings'&&req.method==='GET'){
  if(!env.DB)return Response.json({ok:true,settings:DEFAULT_WEIGHT_SETTINGS,source:'default',updated_at:null});
  await ensureTables(env);
  const r=await env.DB.prepare("SELECT value,updated_at FROM app_settings WHERE key='weight_learning_settings'").first();
  let settings=null;try{settings=r?validWeightSettings(JSON.parse(r.value)):null}catch(e){}
  return Response.json({ok:true,settings:settings||DEFAULT_WEIGHT_SETTINGS,source:settings?'db':'default',updated_at:r?.updated_at||null});
 }
 if(url.pathname==='/api/admin/weight-settings'&&req.method==='POST'){
  if(!env.ADMIN_TOKEN||req.headers.get('x-admin-token')!==env.ADMIN_TOKEN)return Response.json({ok:false},{status:403});
  if(!env.DB)return Response.json({ok:false,error:'no db'},{status:503});
  const body=await req.json().catch(()=>null);
  const settings=validWeightSettings(body?.settings||body);
  if(!settings)return Response.json({ok:false,error:'invalid settings'},{status:400});
  await ensureTables(env);
  const now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO app_settings VALUES('weight_learning_settings',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(JSON.stringify(settings),now).run();
  return Response.json({ok:true,settings,updated_at:now});
 }
 // 기존 분류 이력 시드 적재(관리자 전용). 회원 단위로 통째로 교체한다.
 // body: {members:[{provider,member_id,classifications:[{event_key,state,
 // inputs:[{key,value}],first_seen_at}]}]}
 if(url.pathname==='/api/admin/member-history'&&req.method==='POST'){
  if(!env.ADMIN_TOKEN||req.headers.get('x-admin-token')!==env.ADMIN_TOKEN)return Response.json({ok:false},{status:403});
  if(!env.DB)return Response.json({ok:false,error:'no db'},{status:503});
  const body=await req.json().catch(()=>null);
  const members=Array.isArray(body?.members)?body.members:[];
  await ensureTables(env);
  let written=0;
  for(const m of members){
   const provider=String(m?.provider||''),memberId=String(m?.member_id||'');
   if(!provider||!memberId)continue;
   await env.DB.prepare('DELETE FROM member_history_seed WHERE provider=? AND member_id=?').bind(provider,memberId).run();
   for(const c of Array.isArray(m.classifications)?m.classifications:[]){
    const eventKey=String(c?.event_key||''),state=String(c?.state||'');
    if(!eventKey||!['joined','thinking','not_interested','cannot_join'].includes(state))continue;
    const inputs=(Array.isArray(c.inputs)?c.inputs:[]).filter(i=>i&&typeof i.key==='string'&&Number.isFinite(Number(i.value))).map(i=>({key:i.key,value:Number(i.value)}));
    await env.DB.prepare('INSERT INTO member_history_seed VALUES(?,?,?,?,?,?)').bind(provider,memberId,eventKey,state,JSON.stringify(inputs),Number(c.first_seen_at)||0).run();
    written++;
   }
  }
  return Response.json({ok:true,members:members.length,written});
 }
 if(url.pathname==='/api/me/history-seed'&&req.method==='GET'){
  const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});
  await ensureTables(env);
  const rows=(await env.DB.prepare('SELECT event_key,state,inputs_json,first_seen_at FROM member_history_seed WHERE provider=? AND member_id=? ORDER BY first_seen_at,event_key').bind(u.provider,u.id).all()).results;
  return Response.json({ok:true,items:rows.map(r=>({event_key:r.event_key,state:r.state,inputs:JSON.parse(r.inputs_json||'[]'),first_seen_at:r.first_seen_at}))});
 }
 return env.ASSETS.fetch(req);
}}

// redeploy

// redeploy admin

// redeploy2
