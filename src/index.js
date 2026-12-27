const enc=new TextEncoder();
async function hmac(secret,data){const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const s=await crypto.subtle.sign('HMAC',k,enc.encode(data));return btoa(String.fromCharCode(...new Uint8Array(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function b64u(s){return btoa(unescape(encodeURIComponent(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function unb64u(s){return decodeURIComponent(escape(atob(s.replace(/-/g,'+').replace(/_/g,'/'))))}
async function makeSession(env,user){const p=b64u(JSON.stringify({...user,exp:Date.now()+1000*60*60*24*30}));return p+'.'+await hmac(env.SESSION_SECRET||'dev',p)}
async function readSession(env,req){const c=(req.headers.get('cookie')||'').match(/session=([^;]+)/);if(!c)return null;const[p,s]=c[1].split('.');if(!p||s!==await hmac(env.SESSION_SECRET||'dev',p))return null;try{const u=JSON.parse(unb64u(p));return u.exp>Date.now()?u:null}catch{return null}}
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
   const nickname=u.kakao_account?.profile?.nickname||u.properties?.nickname||'카카오 사용자';
   const session=await makeSession(env,{provider:'kakao',id:String(u.id),nickname});
   return new Response(null,{status:302,headers:{Location:url.origin+'/', 'Set-Cookie':`session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60*60*24*30}`}});
 }
 if(url.pathname==='/auth/logout'){return new Response(null,{status:302,headers:{Location:url.origin+'/', 'Set-Cookie':'session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'}})}
 if(url.pathname==='/api/me'){const u=await readSession(env,req);return Response.json(u?{loggedIn:true,nickname:u.nickname,provider:u.provider}:{loggedIn:false})}
 return env.ASSETS.fetch(req);
}}

// redeploy
