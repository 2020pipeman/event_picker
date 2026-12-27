
(function(){
 const style=document.createElement('style');style.textContent='.login-modal{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999}.login-box{background:#fff;color:#111;border-radius:16px;padding:24px;width:min(320px,90vw);display:flex;flex-direction:column;gap:12px}.login-box h2{margin:0 0 4px;font-size:18px;text-align:center}.login-btn{border:0;border-radius:10px;padding:14px;font-size:16px;font-weight:700;cursor:pointer}.login-kakao{background:#FEE500;color:#191919}.login-google{background:#fff;border:1px solid #ddd;color:#111}.login-close{background:none;border:0;color:#888;cursor:pointer}';
 document.head.appendChild(style);
 function popup(){const m=document.createElement('div');m.className='login-modal';m.innerHTML='<div class="login-box"><h2>로그인</h2><button class="login-btn login-kakao"><span style="margin-right:8px">💬</span>카카오 로그인</button><button class="login-btn login-google"><span style="font-weight:900;margin-right:8px"><span style="color:#4285F4">G</span></span>Google 계정으로 로그인</button><button class="login-close">닫기</button></div>';document.body.appendChild(m);
  m.querySelector('.login-kakao').onclick=()=>location.href='/auth/kakao';
  m.querySelector('.login-google').onclick=()=>location.href='/auth/google';
  m.querySelector('.login-close').onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()};}
 fetch('/api/me').then(r=>r.json()).then(me=>{const b=document.getElementById('userName');if(!b)return;
  if(me.loggedIn){b.textContent=localStorage.getItem('rudolppu-nickname')||me.nickname;
   // migrate guest profile: local data is kept as-is and bound to this account on this device
   try{const key='event-service-v1';const raw=localStorage.getItem(key);if(raw){const prof=JSON.parse(raw);prof.account=me.provider+':'+me.nickname;localStorage.setItem(key,JSON.stringify(prof));localStorage.setItem(key+'-backup',JSON.stringify(prof));}}catch(e){}
   if(new URLSearchParams(location.search).get('migrate')){history.replaceState(null,'',location.pathname);}
   b.onclick=()=>{const m=document.createElement('div');m.className='login-modal';m.innerHTML='<div class="login-box"><button class="login-btn login-google" id="nickEdit">별명 수정</button><button class="login-btn login-google" id="logoutBtn">로그아웃</button><button class="login-close">닫기</button></div>';document.body.appendChild(m);
   m.querySelector('#logoutBtn').onclick=()=>location.href='/auth/logout';
   m.querySelector('.login-close').onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()};
   m.querySelector('#nickEdit').onclick=()=>{m.innerHTML='<div class="login-box"><h2>별명 수정</h2><input id="nickInput" maxlength="20" style="padding:12px;border:1px solid #ddd;border-radius:10px;font-size:16px"><button class="login-btn login-kakao" id="nickSave">저장</button><button class="login-close">닫기</button></div>';
    const inp=m.querySelector('#nickInput');inp.value=localStorage.getItem('rudolppu-nickname')||me.nickname;inp.focus();
    m.querySelector('.login-close').onclick=()=>m.remove();
    m.querySelector('#nickSave').onclick=()=>{const v=inp.value.trim();if(v){localStorage.setItem('rudolppu-nickname',v);b.textContent=v;}m.remove();};};};
  }else{b.onclick=popup;}
 }).catch(()=>{const b=document.getElementById('userName');if(b)b.onclick=popup;});
})();
