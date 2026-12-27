const enc=new TextEncoder();
async function hmac(secret,data){const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const s=await crypto.subtle.sign('HMAC',k,enc.encode(data));return btoa(String.fromCharCode(...new Uint8Array(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function b64u(s){return btoa(unescape(encodeURIComponent(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function unb64u(s){return decodeURIComponent(escape(atob(s.replace(/-/g,'+').replace(/_/g,'/'))))}
async function makeSession(env,user){const p=b64u(JSON.stringify({...user,exp:Date.now()+1000*60*60*24*30}));return p+'.'+await hmac(env.SESSION_SECRET||'dev',p)}
async function readSession(env,req){const c=(req.headers.get('cookie')||'').match(/session=([^;]+)/);if(!c)return null;const[p,s]=c[1].split('.');if(!p||s!==await hmac(env.SESSION_SECRET||'dev',p))return null;try{const u=JSON.parse(unb64u(p));return u.exp>Date.now()?u:null}catch{return null}}

async function ensureTables(env){if(!env.DB)return;await env.DB.batch([
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS members(provider TEXT,id TEXT,nickname TEXT,created_at TEXT,last_login_at TEXT,login_count INTEGER DEFAULT 0,PRIMARY KEY(provider,id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS participations(provider TEXT,member_id TEXT,event_id TEXT,title TEXT,announcement_date TEXT,winner_url TEXT,notified_at TEXT,PRIMARY KEY(provider,member_id,event_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS profiles(provider TEXT,member_id TEXT,profile_json TEXT,updated_at TEXT,PRIMARY KEY(provider,member_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS classifications(provider TEXT,member_id TEXT,event_id TEXT,state TEXT,updated_at TEXT,PRIMARY KEY(provider,member_id,event_id))`),
 env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_subscriptions(provider TEXT,member_id TEXT,endpoint TEXT PRIMARY KEY,p256dh TEXT,auth TEXT,created_at TEXT)`)
])}
async function recordMember(env,u){if(!env.DB)return;await ensureTables(env);const now=new Date().toISOString();
 await env.DB.prepare(`INSERT INTO members VALUES(?,?,?,?,?,1) ON CONFLICT(provider,id) DO UPDATE SET nickname=excluded.nickname,last_login_at=excluded.last_login_at,login_count=login_count+1`).bind(u.provider,u.id,u.nickname,now,now).run()}
export default{async fetch(req,env){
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

 if(url.pathname==='/api/participations'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const items=await req.json();
  for(const it of items){await env.DB.prepare(`INSERT INTO participations(provider,member_id,event_id,title,announcement_date,winner_url) VALUES(?,?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET title=excluded.title,announcement_date=excluded.announcement_date,winner_url=excluded.winner_url`).bind(u.provider,u.id,String(it.id),it.title||'',it.announcement_date||null,it.winner_url||null).run()}
  return Response.json({ok:true,count:items.length})}
 if(url.pathname==='/api/push-subscribe'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const sub=await req.json();
  await env.DB.prepare(`INSERT INTO push_subscriptions VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET provider=excluded.provider,member_id=excluded.member_id`).bind(u.provider,u.id,sub.endpoint,sub.keys?.p256dh||'',sub.keys?.auth||'',new Date().toISOString()).run();
  return Response.json({ok:true})}
 if(url.pathname==='/api/db-check'){if(!env.DB)return Response.json({db:false});await ensureTables(env);const r=await env.DB.prepare('SELECT COUNT(*) c FROM members').first();return Response.json({db:true,members:r.c})}

 if(url.pathname==='/api/profile'&&req.method==='POST'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const prof=await req.json();const now=new Date().toISOString();
  await env.DB.prepare(`INSERT INTO profiles VALUES(?,?,?,?) ON CONFLICT(provider,member_id) DO UPDATE SET profile_json=excluded.profile_json,updated_at=excluded.updated_at`).bind(u.provider,u.id,JSON.stringify(prof),now).run();
  const states=prof.states||{};for(const [eid,st] of Object.entries(states)){await env.DB.prepare(`INSERT INTO classifications VALUES(?,?,?,?,?) ON CONFLICT(provider,member_id,event_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(u.provider,u.id,String(eid),String(st),now).run()}
  return Response.json({ok:true,classifications:Object.keys(states).length})}
 if(url.pathname==='/api/profile'&&req.method==='GET'){const u=await readSession(env,req);if(!u||!env.DB)return Response.json({ok:false},{status:401});await ensureTables(env);const r=await env.DB.prepare('SELECT profile_json FROM profiles WHERE provider=? AND member_id=?').bind(u.provider,u.id).first();return Response.json(r?JSON.parse(r.profile_json):null)}

 if(url.pathname==='/api/admin/stats'){if(!env.ADMIN_TOKEN||req.headers.get('x-admin-token')!==env.ADMIN_TOKEN)return Response.json({ok:false},{status:403});await ensureTables(env);
  const q=async sql=>(await env.DB.prepare(sql).all()).results;
  return Response.json({members:await q('SELECT * FROM members ORDER BY last_login_at DESC LIMIT 200'),
   profiles:await q('SELECT provider,member_id,profile_json,updated_at FROM profiles LIMIT 200'),
   classifications:await q('SELECT state,COUNT(*) c FROM classifications GROUP BY state'),
   participations:await q('SELECT event_id,title,COUNT(*) c FROM participations GROUP BY event_id,title ORDER BY c DESC LIMIT 50')})}
 return env.ASSETS.fetch(req);
}}

// redeploy

// redeploy admin

// redeploy2
