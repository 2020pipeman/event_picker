
(function(){
 const style=document.createElement('style');style.textContent='.login-modal{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999}.login-box{background:var(--surface);color:var(--text);border:1px solid var(--line);border-radius:16px;padding:24px;width:min(320px,90vw);display:flex;flex-direction:column;gap:12px}.login-box h2{margin:0 0 4px;font-size:18px;text-align:center}.login-btn{border:0;border-radius:10px;padding:14px;font-size:16px;font-weight:700;cursor:pointer}.login-kakao{background:#FEE500;color:#191919}.login-google{background:#fff;border:1px solid #dadce0;color:#3c4043}.menu-btn{background:transparent;border:1px solid var(--line);color:var(--text);padding:12px;font-size:15px}.login-close{background:none;border:0;color:#888;cursor:pointer}.login-btn{position:relative}.login-recent{position:absolute;right:12px;top:50%;transform:translateY(-50%);background:var(--accent);color:#fff;font-size:11px;font-weight:700;line-height:1;padding:4px 7px;border-radius:999px}';
 document.head.appendChild(style);
 const LAST_LOGIN_KEY='rudolppu-last-login-provider';
 function popup(){const last=localStorage.getItem(LAST_LOGIN_KEY);const badge='<span class="login-recent">최근 로그인</span>';const m=document.createElement('div');m.className='login-modal';m.innerHTML='<div class="login-box"><h2>로그인</h2><button class="login-btn login-kakao"><svg width="18" height="18" viewBox="0 0 24 24" style="vertical-align:-3px;margin-right:8px"><path fill="#000" d="M12 3C6.5 3 2 6.6 2 11c0 2.9 1.9 5.4 4.8 6.8L5.6 22l4.6-2.4c.6.1 1.2.1 1.8.1 5.5 0 10-3.6 10-8S17.5 3 12 3z"/></svg>카카오 로그인'+(last==='kakao'?badge:'')+'</button><button class="login-btn login-google"><svg width="18" height="18" viewBox="0 0 48 48" style="vertical-align:-3px;margin-right:8px"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>Google 계정으로 로그인'+(last==='google'?badge:'')+'</button><button class="login-close">닫기</button></div>';document.body.appendChild(m);
  m.querySelector('.login-kakao').onclick=()=>location.href='/auth/kakao';
  m.querySelector('.login-google').onclick=()=>location.href='/auth/google';
  m.querySelector('.login-close').onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()};}
 fetch('/api/me').then(r=>r.json()).then(me=>{const b=document.getElementById('userName');if(!b)return;
  if(me.loggedIn){if(me.provider==='kakao'||me.provider==='google')localStorage.setItem(LAST_LOGIN_KEY,me.provider);
   b.textContent=localStorage.getItem('rudolppu-nickname')||me.nickname;
   // migrate guest profile: local data is kept as-is and bound to this account on this device
   try{const key='event-service-v1';const raw=localStorage.getItem(key);if(raw){const prof=JSON.parse(raw);prof.account=me.provider+':'+me.nickname;localStorage.setItem(key,JSON.stringify(prof));localStorage.setItem(key+'-backup',JSON.stringify(prof));}}catch(e){}
   if(new URLSearchParams(location.search).get('migrate')){history.replaceState(null,'',location.pathname);}
   

   // 분류 동기화: 서버가 원본이다. 바뀐 이벤트만 보내고(오프라인 큐
   // 재전송 포함), 로드·포커스 복귀·주기 동기화 때 서버 분류를 받아
   // 이벤트별 수정 시각으로 병합한다. 설정은 분리해 최신 수정 쪽을 택한다.
   let eventsCache=null,syncing=false,syncQueued=false;
   const QUEUE_KEY='rudolppu-classification-queue';
   const readLocal=()=>{try{return JSON.parse(localStorage.getItem('event-service-v1')||'{}')}catch(e){return{}}};
   const writeLocal=prof=>{localStorage.setItem('event-service-v1',JSON.stringify(prof));localStorage.setItem('event-service-v1-backup',JSON.stringify(prof));window.dispatchEvent(new CustomEvent('rudolppu-profile-merged',{detail:prof}));};
   function mergeServerClassifications(prof,data){
    prof.states=prof.states||{};prof.stateMeta=prof.stateMeta||{};prof.joinedCards=prof.joinedCards||{};
    prof.learning=prof.learning||{};prof.learning.classifications=prof.learning.classifications||{};
    const serverMeta=data.stateMeta||{};
    // 로컬에만 있거나 로컬이 더 최신인 분류는 서버로 올릴 대상으로 남긴다.
    const toPush=[];
    for(const[id,meta]of Object.entries(prof.stateMeta)){
     const sm=serverMeta[id];
     if(!sm||meta.updatedAt>sm.updatedAt)toPush.push(id);
    }
    for(const[id,sm]of Object.entries(serverMeta)){
     const lm=prof.stateMeta[id];
     if(lm&&lm.updatedAt>sm.updatedAt)continue;
     if(lm&&lm.updatedAt===sm.updatedAt&&lm.state&&!sm.state)continue;
     prof.stateMeta[id]=sm;
     if(sm.state){prof.states[id]=sm.state;
      if(data.classifications&&data.classifications[id])prof.learning.classifications[id]=data.classifications[id];
      if(sm.state==='joined'&&data.joinedCards&&data.joinedCards[id])prof.joinedCards[id]=data.joinedCards[id];
      if(sm.state!=='joined')delete prof.joinedCards[id];
     }else{delete prof.states[id];delete prof.joinedCards[id];delete prof.learning.classifications[id];}
    }
    return toPush;
   }
   async function flushQueue(){
    let queue=[];try{queue=JSON.parse(localStorage.getItem(QUEUE_KEY)||'[]')}catch(e){}
    if(!queue.length)return true;
    try{const res=await fetch('/api/classifications',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({changes:queue})});
     if(!res.ok)return false;
     const sent=new Set(queue.map(c=>c.event_id+':'+c.updatedAt));
     let rest=[];try{rest=JSON.parse(localStorage.getItem(QUEUE_KEY)||'[]')}catch(e){}
     localStorage.setItem(QUEUE_KEY,JSON.stringify(rest.filter(c=>!sent.has(c.event_id+':'+c.updatedAt))));
     return true;
    }catch(e){return false}
   }
   async function syncSettings(prof){
    try{
     const localT=Number(prof.settingsUpdatedAt)||0;
     const syncedT=Number(localStorage.getItem('rudolppu-settings-synced-at'))||0;
     if(localT>syncedT){
      const res=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({interests:prof.interests||[],cash:prof.cash,tasteText:prof.tasteText||'',tasteAutoText:prof.learning?.tasteAutoText||'',personalFeatures:prof.learning?.personalFeatures||[],settingsUpdatedAt:localT})});
      const data=await res.json().catch(()=>null);
      if(data&&data.ok){localStorage.setItem('rudolppu-settings-synced-at',String(data.settingsUpdatedAt||localT));return data;}
      return null;
     }
     const res=await fetch('/api/settings');const data=await res.json().catch(()=>null);
     return data&&data.ok?data:null;
    }catch(e){return null}
   }
   async function syncToServer(){if(syncing){syncQueued=true;return;}syncing=true;
    try{
     await flushQueue();
     let prof=readLocal();const before=JSON.stringify(prof);
     // 서버 분류 받아 병합. 로컬에만 있는 기존 분류(첫 병합)는 큐에
     // 넣어 올려 합집합이 되게 한다.
     try{const res=await fetch('/api/classifications');const data=await res.json().catch(()=>null);
      if(data&&data.ok){
       const toPush=mergeServerClassifications(prof,data);
       if(toPush.length){
        let queue=[];try{queue=JSON.parse(localStorage.getItem(QUEUE_KEY)||'[]')}catch(e){}
        const queued=new Set(queue.map(c=>c.event_id));
        toPush.filter(id=>!queued.has(id)).forEach(id=>queue.push({event_id:id,state:prof.stateMeta[id].state,updatedAt:prof.stateMeta[id].updatedAt,card:prof.stateMeta[id].state==='joined'?(prof.joinedCards[id]||null):null,snapshot:prof.learning.classifications[id]||null}));
        localStorage.setItem(QUEUE_KEY,JSON.stringify(queue));
        await flushQueue();
       }
      }}catch(e){}
     const settings=await syncSettings(prof);
     if(settings&&(Number(settings.settingsUpdatedAt)||0)>(Number(prof.settingsUpdatedAt)||0)){
      prof.interests=settings.interests;prof.cash=settings.cash;prof.tasteText=settings.tasteText;
      prof.settingsUpdatedAt=settings.settingsUpdatedAt;
      prof.learning=prof.learning||{};prof.learning.tasteAutoText=settings.tasteAutoText;
      prof.learning.personalFeatures=settings.personalFeatures;
      localStorage.setItem('rudolppu-settings-synced-at',String(settings.settingsUpdatedAt));
     }
     if(JSON.stringify(prof)!==before)writeLocal(prof);
     // 참여완료 기록은 병합된 분류 기준으로 맞춘다. 마감 지난
     // 참여완료 카드 스냅샷·기존 서버 기록은 카드 정보로만 쓴다.
     const ids=Object.keys(prof.states||{}).filter(id=>prof.states[id]==='joined');
     if(!eventsCache){const data=await (await fetch('./data/events.json')).json();eventsCache=data.events||data;}
     const byId={};
     eventsCache.forEach(ev=>{byId[String(ev.dedupe_key||ev.id)]=ev;});
     Object.entries(prof.joinedCards||{}).forEach(([id,card])=>{if(card&&typeof card==='object'&&!byId[id])byId[id]=card;});
     try{const res=await (await fetch('/api/participations')).json();
      (res.items||[]).forEach(it=>{const id=String(it.id||'');if(id&&!byId[id])byId[id]={title:it.title,organizer:it.organizer,announcement_at:it.announcement_date,winner_url:it.winner_url};});}catch(e){}
     const items=ids.filter(id=>byId[id]).map(id=>{const ev=byId[id];return{id:id,title:ev.title,organizer:ev.organizer||null,announcement_date:ev.announcement_at||null,winner_url:ev.winner_url||null};});
     await fetch('/api/participations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:items,replace:true})});
    }catch(e){}finally{syncing=false;if(syncQueued){syncQueued=false;syncToServer();}}}
   window.addEventListener('rudolppu-classification-changed',()=>{flushQueue().then(ok=>{if(ok)syncToServer();});});
   window.addEventListener('rudolppu-settings-changed',()=>{syncToServer();});
   document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')syncToServer();});
   window.addEventListener('focus',()=>{syncToServer();});
   syncToServer();

   const notifBtn=document.getElementById('openNotificationSettings');
   if(notifBtn)notifBtn.onclick=async()=>{
    document.getElementById('settingsMenu').hidden=true;
    const m=document.createElement('div');m.className='login-modal';
    let on=false;try{const reg=await navigator.serviceWorker.getRegistration();on=!!(reg&&await reg.pushManager.getSubscription())}catch(e){}
    m.innerHTML='<div style="position:fixed;top:0;right:0;height:100%;width:min(360px,92vw);background:var(--surface);color:var(--text);border-left:1px solid var(--line);padding:20px;box-sizing:border-box"><div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:18px">알림 설정</h2><button class="login-close" style="font-size:20px">×</button></div><label style="display:flex;justify-content:space-between;align-items:center;margin-top:24px">발표일에 알림 받기 <span style="position:relative;display:inline-block;width:52px;height:30px"><input type="checkbox" id="notifToggle" '+(on?'checked':'')+' style="opacity:0;width:0;height:0"><span id="notifTrack" style="position:absolute;inset:0;border-radius:999px;background:'+(on?'var(--accent)':'#888')+';transition:.2s"></span><span id="notifKnob" style="position:absolute;top:3px;left:'+(on?'25px':'3px')+';width:24px;height:24px;border-radius:50%;background:#fff;transition:.2s"></span></span></label></div>';
    document.body.appendChild(m);
    m.querySelector('.login-close').onclick=()=>m.remove();
    m.querySelector('#notifToggle').onchange=async e=>{m.querySelector('#notifTrack').style.background=e.target.checked?'var(--accent)':'#888';m.querySelector('#notifKnob').style.left=e.target.checked?'25px':'3px';
     try{
      if(e.target.checked){
       const perm=await Notification.requestPermission();if(perm!=='granted')throw new Error('알림 권한이 필요해요');
       await navigator.serviceWorker.register('/sw.js');const reg=await navigator.serviceWorker.ready;
       const key='BHJdWiRHuB_KxDis-6QhUheZxNKOEnzNS5SGt8XTnZqmYECfLsLP30kucrQqBAGPMnBj-w65k7lcxbA9q23pUhU';
       const raw=atob(key.replace(/-/g,'+').replace(/_/g,'/'));const arr=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)arr[i]=raw.charCodeAt(i);
       const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:arr});
       await fetch('/api/push-subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sub)});
      }else{
       const reg=await navigator.serviceWorker.getRegistration();const sub=reg&&await reg.pushManager.getSubscription();if(sub)await sub.unsubscribe();
      }
     }catch(err){e.target.checked=!e.target.checked;alert('알림 설정 실패: '+err.message)}
    };
   };
   setInterval(syncToServer,15000); // periodic sync (profile + participations)
   b.onclick=()=>{const m=document.createElement('div');m.className='login-modal';m.innerHTML='<div class="login-box"><button class="login-btn menu-btn" id="nickEdit">별명 수정</button><button class="login-btn menu-btn" id="logoutBtn">로그아웃</button><button class="login-close">닫기</button></div>';document.body.appendChild(m);
   m.querySelector('#logoutBtn').onclick=()=>location.href='/auth/logout';
   m.querySelector('.login-close').onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()};
   m.querySelector('#nickEdit').onclick=()=>{m.innerHTML='<div class="login-box"><h2>별명 수정</h2><input id="nickInput" maxlength="20" style="padding:12px;border:1px solid var(--line);border-radius:10px;font-size:16px;background:var(--bg);color:var(--text)"><button class="login-btn" id="nickSave" style="background:var(--accent);color:#fff">저장</button><button class="login-close">닫기</button></div>';
    const inp=m.querySelector('#nickInput');inp.value=localStorage.getItem('rudolppu-nickname')||me.nickname;inp.focus();
    m.querySelector('.login-close').onclick=()=>m.remove();
    m.querySelector('#nickSave').onclick=()=>{const v=inp.value.trim();if(v){localStorage.setItem('rudolppu-nickname',v);b.textContent=v;}m.remove();};};};
  }else{b.onclick=popup;}
 }).catch(()=>{const b=document.getElementById('userName');if(b)b.onclick=popup;});
})();
