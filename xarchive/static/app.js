'use strict';
const $=id=>document.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths={home:'M3 10.5 12 3l9 7.5V21h-6v-7H9v7H3z',bookmark:'M6 3h12v18l-6-4-6 4z',users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 4a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',calendar:'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M8 14h3M8 18h6',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',settings:'m9 3-.6 2.3-2 .9-2.1-.7-2 3.5 1.7 1.6v2.8l-1.7 1.6 2 3.5 2.1-.7 2 .9L9 21h6l.6-2.3 2-.9 2.1.7 2-3.5-1.7-1.6v-2.8l1.7-1.6-2-3.5-2.1.7-2-.9L15 3z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',plus:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',search:'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',refresh:'M21 5v5h-5M3 19v-5h5M5 8a8 8 0 0 1 13-3l3 5M3 14l3 5a8 8 0 0 0 13-3',logout:'M9 4H4v16h5M10 12h11m-4-4 4 4-4 4',more:'M5 12h.01M12 12h.01M19 12h.01',comment:'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l1.8-4A8.5 8.5 0 1 1 21 11.5z',external:'M14 3h7v7M21 3 10 14M10 3H3v18h18v-7',check:'m5 12 4 4L20 5',chevron:'m9 5 7 7-7 7',image:'M3 3h18v18H3zM3 17l6-7 4 4 3-3 5 6M7 7h.01'};
function icon(name){return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]||paths.more}"/></svg>`;}
paths.star='m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z';
paths.collection='M3 7h18v4H3z M5 11v9h14v-9 M9 15h6 M5 4h14';
paths.shuffle='M3 6h2c5 0 7 12 12 12h4m-3-3 3 3-3 3M3 18h2c2 0 4-3 5-5m3-4c1-2 3-3 5-3h3m-3-3 3 3-3 3';
paths.expand='M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5';
paths.edit='M4 20h4l12-12-4-4L4 16v4zM14 6l4 4';
paths.share='M12 15V3m-4 4 4-4 4 4M5 12v8h14v-8';
document.querySelectorAll('[data-icon]').forEach(n=>n.innerHTML=icon(n.dataset.icon));
function avatar(user,name=''){return `<span class="avatar"><img src="/api/v1/avatars/${encodeURIComponent(user)}" alt="${esc(name||user)} 的头像" loading="lazy" decoding="async"></span>`;}
function xLink(user,post){
  const identifier=post==null?'':String(post);
  if(typeof user!=='string'||!/^[A-Za-z0-9_]{1,15}$/.test(user)||identifier&&!/^[0-9]{1,25}$/.test(identifier))return '';
  const url='https://x.com/'+user+(identifier?'/status/'+identifier:'');
  return `<a class="x-link" href="${url}" target="_blank" rel="noopener noreferrer">${identifier?'X 原帖':'X 博主'} ${icon('external')}</a>`;
}
let feedSeed=Math.random().toString(36).slice(2),feedSnapshot=0;
const feedOrders={random:'随机浏览',timeline:'时间：新到旧',oldest:'时间：旧到新'};
const labels={archive:'归档动态',favorites:'我的书签',bloggers:'博主',subscriptions:'订阅计划',tasks:'下载任务',settings:'设置'};
const cadence={three_days:'每三天一次',weekly:'每七天一次',monthly:'每月一次',quarterly:'每季度一次',yearly:'每年一次',once:'仅下载这一次'};
const statuses={queued:'排队中',running:'正在下载',retry:'等待重试',awaiting_confirmation:'待确认',succeeded:'已完成',failed:'失败',cancelled:'已取消'};
let state={},settings={},posts=new Map(),rows=new Map(),editSave,setupRequired=false,toastTimer,renderSequence=0,total=0,routeController;
let taskItems=[],taskFilter='all',taskQuery='',selectedTask='',taskLoadError='',taskCounts={all:0,active:0,confirmation:0,attention:0,done:0},taskMutationBusy=false,taskSelectionReady=true,taskSearchTimer,taskCooldownUntil=0;
const planMutationBusy=new Set();
// Only explicit pagination can reuse the rows belonging to a completed route.
let directoryOwner;
const date=v=>v?new Date(typeof v==='number'?v*1000:v.replace(' ','T')).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'—';
const scheduleOptions=(value='quarterly')=>(value==='daily'?'<option value="daily" selected>每天（旧计划）</option>':'')+Object.entries(cadence).map(([k,v])=>`<option value="${k}" ${value===k?'selected':''}>${v}</option>`).join('');
function toast(message){$('toast').textContent=message;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,4500);}
function handleError(error){if(error.name!=='AbortError')toast(error.message||'暂时无法连接服务');}
async function api(path,method='GET',body,signal){
  const response=await fetch('/api/v1'+path,{method,credentials:'same-origin',signal,headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const data=await response.json();
  if(!response.ok){if(response.status===401&&!path.startsWith('/auth'))showAuth(false);throw Error(data.error||'请求未成功');}
  return data;
}
function empty(title,text,add=false){return `<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${add?'<button class="primary" data-action="add">添加内容</button>':''}</div>`;}
function showAuth(setup){
  setupRequired=setup;
  $('startup').hidden=true;
  $('shell').hidden=true;
  $('auth-screen').hidden=false;
  $('auth-title').textContent=setup?'创建私人归档':'登录归档';
  $('auth-description').textContent=setup?'设置至少 8 位的网站密码。':'输入网站密码，查看你的私人归档。';
  $('auth-submit').textContent=setup?'创建并进入':'登录';
  $('password').autocomplete=setup?'new-password':'current-password';
}
async function enter(){
  settings=await api('/settings');
  $('startup').hidden=true;
  $('auth-screen').hidden=true;
  $('shell').hidden=false;
  $('password').value='';
  await Promise.all([route(),overview()]);
}
async function overview(){
  const data=await api('/stats');
  const waiting=data.active_tasks+(data.confirmation_tasks||0);
  $('queue-badge').textContent=waiting;
  $('queue-badge').hidden=!waiting;
  const metrics=[['帖子',data.posts],['媒体',data.media],['博主',data.bloggers],['订阅计划',data.subscriptions]];
  const summary=metrics.map(([label,value])=>
    `<div><dt>${label}</dt><dd>${value==null?'—':Number(value).toLocaleString('zh-CN')}</dd></div>`
  ).join('');
  const featured=data.featured_bloggers.map(b=>
    `<button class="side-person" data-action="user" data-user="${esc(b.user)}">${avatar(b.user,b.display_name)}<span class="side-person-info"><strong>${esc(b.display_name||b.user)}</strong><small>@${esc(b.user)}</small></span>${icon('chevron')}</button>`
  ).join('')||'<p class="rail-empty">在博主页点亮星标，即可在这里快速打开。</p>';
  // Polling should preserve the focused author link and already decoded avatars.
  if($('side-bloggers').dataset.rendered!==featured){
    $('side-bloggers').innerHTML=featured;
    $('side-bloggers').dataset.rendered=featured;
  }
  if($('side-summary').dataset.rendered!==summary){
    $('side-summary').innerHTML=summary;
    $('side-summary').dataset.rendered=summary;
  }
}
function readRoute(){const p=new URLSearchParams(location.search),view=p.get('view')||'archive';return {view:labels[view]?view:'archive',user:p.get('user')||'',post:p.get('post')||'',q:p.get('q')||'',tag:p.get('tag')||'',kind:p.get('kind')||'',section:p.get('section')||'account',featured:p.get('featured')==='1',order:Object.hasOwn(feedOrders,p.get('order'))?p.get('order'):'random',plan_order:['featured','next','name'].includes(p.get('plan_order'))?p.get('plan_order'):'featured',offset:Math.max(0,Number(p.get('offset'))||0)};}
function navigate(view,values={},directoryRows){
  const params=new URLSearchParams();
  if(view!=='archive')params.set('view',view);
  for(const [key,value] of Object.entries(values))if(value)params.set(key,String(value));
  history.pushState(null,'','/'+(params.size?'?'+params:''));
  const loading=route(directoryRows).catch(handleError);
  window.scrollTo(0,0);
  return loading;
}
function filters(){return {q:$('search').value.trim(),kind:state.kind,user:state.user,post:state.post,tag:state.tag,order:state.order};}
async function route(directoryRows){
  const next=readRoute(),changingView=next.view!==state.view||next.section!==state.section,queryChanged=next.q!==state.q;
  if(next.view!=='tasks')clearTimeout(taskSearchTimer);
  routeController?.abort();routeController=new AbortController();const signal=routeController.signal;
  state=next;const sequence=++renderSequence,archive=['archive','favorites'].includes(state.view);
  if(changingView)$('content').innerHTML='<p class="loading-state" role="status">正在读取'+labels[state.view]+'…</p>';
  $('shell').classList.toggle('archive-view',archive);$('content').classList.toggle('archive-feed',archive);$('shell').classList.toggle('settings-view',state.view==='settings');$('page-title').textContent=labels[state.view];
  const captions={
    archive:'已保存的帖子、图片与视频',favorites:'你标记过的归档帖子',bloggers:'查看博主归档与精选名单',
    subscriptions:'管理更新频率和下次执行时间',tasks:'查看下载进度、重试和历史范围确认',settings:'管理账号、下载偏好与脚本连接'
  };
  $('overview').textContent=captions[state.view];
  $('shell').classList.toggle('tasks-view',state.view==='tasks');$('shell').classList.toggle('plans-view',state.view==='subscriptions');$('task-controls').hidden=state.view!=='tasks';
  if(state.view!=='tasks')$('task-dialog').close();
  document.querySelectorAll('[data-nav]').forEach(b=>{
    const current=b.dataset.nav===state.view;
    b.classList.toggle('active',current);
    b.setAttribute('aria-current',current?'page':'false');
  });
  $('archive-filters').hidden=!archive;$('pagination').hidden=true;$('filter-context').hidden=true;
  $('feed-order').value=state.order;$('shuffle-feed').hidden=state.order!=='random';
  if(changingView||queryChanged)$('search').value=state.q;
  document.querySelectorAll('[data-kind]').forEach(b=>{
    const current=b.dataset.kind===state.kind;
    b.classList.toggle('active',current);
    b.setAttribute('aria-pressed',String(current));
  });
  const clear=state.user||state.post||state.tag||state.q||state.kind;$('clear-filters').hidden=!clear;
  const context=[state.user&&'@'+state.user,state.post&&'单条帖子',state.tag&&'#'+state.tag,state.q&&'搜索：'+state.q].filter(Boolean).join(' · ');$('filter-context').hidden=!archive||!context;$('filter-context').textContent=context;
  let html;
  try{
    if(archive)html=await renderArchive(sequence,signal);
    else if(state.view==='tasks')html=await renderTasks(sequence,signal);
    else if(state.view==='bloggers')html=await renderBloggers(sequence,signal,directoryRows);
    else if(state.view==='subscriptions')html=await renderSubscriptions(sequence,signal,directoryRows);
    else html=await renderSettings(sequence,signal);
  }
  catch(error){if(sequence!==renderSequence||error.name==='AbortError')return;$('content').innerHTML=empty('暂时无法读取'+labels[state.view],error.message||'请稍后刷新重试。');throw error;}
  if(sequence!==renderSequence)return;
  $('content').innerHTML=html;
  if(archive||state.view==='bloggers'||state.view==='subscriptions')pagination(total,30);
  if(state.view==='tasks')pagination(total,50);
  if(state.view==='settings')bindSettings();
}
function pagination(count,size){$('pagination').hidden=count<=size&&!state.offset;$('previous').disabled=!state.offset;$('next').disabled=state.offset+size>=count;$('page-number').textContent=`第 ${Math.floor(state.offset/size)+1} 页`;}
function showEdit(title,fields,save){closeMedia();$('edit-title').textContent=title;$('edit-fields').innerHTML=fields;editSave=save;$('edit-dialog').showModal();}
async function copyLink(value){
  try{await navigator.clipboard.writeText(value);toast('链接已复制');return;}catch{}
  const input=document.createElement('textarea');input.value=value;$('share-dialog').append(input);input.select();
  const copied=document.execCommand('copy');input.remove();toast(copied?'链接已复制':'请选中显示的链接，按 Ctrl+C 复制');
}
function showAdd(){const schedule=settings.default_schedule||'quarterly';$('intake-schedule').innerHTML=scheduleOptions(schedule);$('intake-schedule').value=schedule;updateIntake();$('add-dialog').showModal();}
function updateIntake(){const post=/\/status\/\d+/.test($('intake-url').value);$('intake-schedule-label').hidden=post;$('intake-hint').textContent=post?'保存这条帖子的原文和全部媒体。':'先检查历史范围；超过 1000 条含媒体帖子时，需在下载页选择全部分批、最近 300 条或跳过。历史补齐和按计划增量更新独立排队，已有文件自动跳过。';}
async function action(button){
  const{action:a,id,user,tag}=button.dataset;
  if(a==='task-filter'){if(!['all','active','confirmation','attention','done'].includes(button.dataset.filter))return;taskFilter=button.dataset.filter;return navigate('tasks');}
  if(a==='task-clear'){taskFilter='all';taskQuery='';return navigate('tasks');}
  if(a==='task-refresh')return route();
  if(a==='task-select'){const task=taskItems.find(r=>r.id===id);if(!task)return;if(!filteredTasks().some(r=>r.id===id)){taskFilter='all';taskQuery='';renderTaskContent();}selectedTask=id;$('task-dialog-content').innerHTML=taskDetails(task);$('task-dialog').showModal();return;}
  if(a==='add')return showAdd();
  if(a==='share')return showShare(id);
  if(a==='share-original')return copyLink(posts.get(id).url);
  if(a==='share-archive'){const share=await api('/posts/'+id+'/share','POST');await showShare(id);await copyLink(share.url);return;}
  if(a==='stop-sharing'){await api('/posts/'+id+'/share','DELETE');await showShare(id);toast('分享已停止，原链接已失效');return;}
  if(a==='pick-featured')return navigate('bloggers',{featured:1});
  if(a==='all-bloggers')return navigate('bloggers');
  if(a==='feed-author')return navigate(state.view,{user,kind:state.kind,order:state.order});
  if(a==='feature-blogger'){const b=rows.get(user);await api('/bloggers/'+user,'PATCH',{featured:!b.featured});await route();await overview();return;}
  if(a==='user'){closeMedia();$('task-dialog').close();return navigate('archive',{user});}
  if(a==='user-favorites')return navigate('favorites',{user});
  if(a==='user-tasks'){taskQuery='@'+user;taskFilter='all';return navigate('tasks');}
  if(a==='tag'){closeMedia();return navigate(state.view==='favorites'?'favorites':'archive',{tag,order:state.order});}
  if(a==='detail')return showDetail(id,Number(button.dataset.index)||0);
  if(a==='favorite'){
    const post=posts.get(id);
    if(!post)return;
    const saved=!post.favorite;
    await api('/posts/'+id,'PATCH',{favorite:saved});
    if(posts.get(id)!==post)return;
    post.favorite=saved;
    if(state.view==='favorites'&&!saved){
      if(posts.size===1&&state.offset>=30)return navigate('favorites',{...filters(),offset:state.offset-30});
      return route();
    }
    button.innerHTML=bookmarkLabel(saved);
    button.setAttribute('aria-pressed',String(saved));
    button.setAttribute('aria-label',saved?'取消收藏':'收藏帖子');
    const author=rows.get(post.user);
    if(author){
      author.favorite_count=Math.max(0,(Number(author.favorite_count)||0)+(saved?1:-1));
      document.querySelectorAll('[data-author-favorites]').forEach(count=>{
        if(count.dataset.authorFavorites===post.user)count.textContent=String(author.favorite_count);
      });
    }
    return;
  }
  if(a==='confirm-history'){
    if(taskMutationBusy||!['all','recent300','skip'].includes(button.dataset.choice))return;
    taskMutationBusy=true;updateTaskControls();
    try{await api('/tasks/'+id+'/confirm','POST',{choice:button.dataset.choice});$('task-dialog').close();await navigate('tasks');await overview();toast(button.dataset.choice==='skip'?'已跳过历史，更新计划保留':'已加入下载队列');}
    finally{taskMutationBusy=false;if(state.view==='tasks')updateTaskControls();}
    return;
  }
  if(['cancel','retry','delete','task-bulk'].includes(a)){
    if(taskMutationBusy||a==='task-bulk'&&!taskSelectionReady)return;
    const operation=a==='task-bulk'?button.dataset.operation:a;
    if(!['delete','retry','cancel'].includes(operation))return;
    taskMutationBusy=true;if(state.view==='tasks')updateTaskControls();
    try{
      const result=await api(a==='task-bulk'?'/tasks/bulk':'/tasks/'+id+'/'+operation,'POST',a==='task-bulk'?{action:operation,filter:taskFilter,q:taskQuery.trim()}:undefined);
      $('task-dialog').close();
      if(state.view==='tasks')await navigate('tasks');
      await overview();
      const label={delete:'删除',retry:'重试',cancel:'取消'}[operation];
      toast(a==='task-bulk'?`已${label} ${result.affected} 项，跳过 ${result.skipped} 项。`:`已${label}任务。`);
    }finally{taskMutationBusy=false;if(state.view==='tasks')updateTaskControls();}
    return;
  }
  if(a==='download-user'||a==='download-task'){const url=a==='download-user'?'@'+user:taskItems.find(r=>r.id===id)?.url;if(!url)throw Error('任务已变化，请刷新后重试。');await api('/tasks','POST',{url,mode:a==='download-user'?'update':'download'});$('task-dialog').close();toast('已加入下载队列');await overview();if(['tasks','archive','favorites'].includes(state.view))await route();return;}
  if(a==='plan-user'){if(planMutationBusy.has(user))throw Error('此计划正在保存，请稍后重试');const b=rows.get(user);showEdit('@'+user+' 的计划',`<label>什么时候更新<select id="edit-schedule">${scheduleOptions(b.schedule||settings.default_schedule)}</select></label><p class="muted small">按计划增量更新；历史补齐单独排队，已有文件自动跳过。</p>`,async()=>{if(planMutationBusy.has(user))throw Error('此计划正在保存，请稍后重试');const select=$('edit-schedule'),schedule=select.value;if(!b.schedule)return api('/tasks','POST',{url:'@'+user,schedule});const enabled=b.schedule==='once'||!!b.enabled;setPlanBusy(user,select,true);try{await api('/subscriptions/'+user,'PATCH',{schedule,enabled});b.schedule=schedule;b.enabled=enabled&&schedule!=='once';}finally{setPlanBusy(user,select,false);}});return;}
  if(a==='toggle-plan'){if(planMutationBusy.has(user))return;const b=rows.get(user);setPlanBusy(user,button,true);try{await api('/subscriptions/'+user,'PATCH',{schedule:b.schedule,enabled:!b.enabled});b.enabled=!b.enabled;await route();}finally{setPlanBusy(user,button,false);}return;}
  if(a==='delete-sub'){if(confirm('移除此计划？已保存的内容会保留。')){await api('/subscriptions/'+user,'DELETE');await route();}return;}
  if(a==='revoke-client'){if(confirm('撤销此连接凭据？')){await api('/clients/'+id,'DELETE');await route();}return;}
  if(a==='edit-post'){const p=posts.get(id);showEdit('编辑帖子',`<label>标签，用逗号分隔<input id="edit-tags" maxlength="500" value="${esc(p.tags)}"></label><label>备注<textarea id="edit-note" maxlength="4000">${esc(p.note)}</textarea></label>`,()=>api('/posts/'+id,'PATCH',{tags:$('edit-tags').value,note:$('edit-note').value}));return;}
  if(a==='edit-blogger'){const b=rows.get(user);showEdit('编辑博主',`<label>显示名称<input id="edit-name" maxlength="100" value="${esc(b.display_name)}"></label><label>备注<textarea id="edit-note" maxlength="2000">${esc(b.note)}</textarea></label>`,()=>api('/bloggers/'+user,'PATCH',{display_name:$('edit-name').value,note:$('edit-note').value}));}
}
document.addEventListener('click',async event=>{
  const postLink=event.target.closest('[data-post-link]');
  if(postLink){
    if(event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
      event.preventDefault();
      return navigate('archive',{post:postLink.dataset.postLink});
    }
    return;
  }
  const nav=event.target.closest('[data-nav]'),setting=event.target.closest('[data-settings]'),kind=event.target.closest('[data-kind]'),close=event.target.closest('[data-close]'),button=event.target.closest('[data-action]');
  if(nav)return navigate(nav.dataset.nav);if(setting)return navigate('settings',{section:setting.dataset.settings});if(kind)return navigate(state.view,{...filters(),kind:kind.dataset.kind});if(close){$(close.dataset.close).close();return;}if(!button)return;
  if(button.dataset.action!=='task-select')button.disabled=true;
  try{await action(button);}catch(error){handleError(error);}finally{if(button.dataset.action==='task-bulk'&&state.view==='tasks')updateTaskControls();else button.disabled=false;}
});
document.addEventListener('input',event=>{if(event.target.id==='task-search'){taskQuery=event.target.value;taskSelectionReady=false;++renderSequence;routeController?.abort();updateTaskControls();clearTimeout(taskSearchTimer);taskSearchTimer=setTimeout(()=>navigate('tasks'),200);}});
document.addEventListener('change',async event=>{if(['plan-featured','plan-order'].includes(event.target.id))return navigate('subscriptions',{featured:$('plan-featured').checked?1:0,plan_order:$('plan-order').value});if(!event.target.matches('[data-plan]'))return;const select=event.target,user=select.dataset.plan,b=rows.get(user);if(planMutationBusy.has(user)){select.value=b.schedule;return;}const schedule=select.value,enabled=b.schedule==='once'||!!b.enabled;let saved=false;setPlanBusy(user,select,true);try{await api('/subscriptions/'+user,'PATCH',{schedule,enabled});saved=true;b.schedule=schedule;b.enabled=enabled&&schedule!=='once';toast('计划已保存');await route();}catch(error){if(!saved)select.value=b.schedule;handleError(error);}finally{setPlanBusy(user,select,false);}});
$('auth-form').onsubmit=async event=>{event.preventDefault();$('auth-submit').disabled=true;$('auth-error').textContent='';try{await api('/auth/'+(setupRequired?'setup':'login'),'POST',{password:$('password').value});await enter();}catch(error){$('auth-error').textContent=error.message;}finally{$('auth-submit').disabled=false;}};
$('intake-form').onsubmit=async event=>{event.preventDefault();const b=event.submitter;b.disabled=true;try{const post=/\/status\/\d+/.test($('intake-url').value);const data=await api('/tasks','POST',{url:$('intake-url').value,mode:post?'download':'subscribe',schedule:post?'once':$('intake-schedule').value});$('add-dialog').close();toast(data.duplicate?'已有任务，未重复添加':'已开始保存');navigate('tasks');await overview();}catch(error){handleError(error);}finally{b.disabled=false;}};
$('intake-url').oninput=updateIntake;
$('edit-form').onsubmit=async event=>{event.preventDefault();const b=event.submitter;b.disabled=true;try{await editSave();$('edit-dialog').close();toast('已保存');await route();await overview();}catch(error){handleError(error);}finally{b.disabled=false;}};
$('search-form').onsubmit=event=>{event.preventDefault();feedSnapshot=0;return navigate('archive',{q:$('search').value.trim(),order:state.order});};
$('clear-filters').onclick=()=>navigate(state.view,{order:state.order});$('sidebar-add').onclick=showAdd;
function shuffleFeed(){feedSeed=Math.random().toString(36).slice(2);feedSnapshot=0;navigate(state.view,{...filters(),offset:0});}
$('shuffle-feed').onclick=shuffleFeed;
$('feed-order').onchange=()=>{feedSnapshot=0;navigate(state.view,{...filters(),order:$('feed-order').value});overview().catch(handleError);};
$('refresh').onclick=()=>{if(['archive','favorites'].includes(state.view))shuffleFeed();else route().catch(handleError);overview().catch(handleError);};
$('logout').onclick=async()=>{try{await api('/auth/logout','POST');showAuth(false);}catch(error){handleError(error);}};
function turnPage(direction){
  const size=state.view==='tasks'?50:30;
  const params=state.view==='bloggers'||state.view==='subscriptions'
    ?{featured:state.featured?'1':'',plan_order:state.view==='subscriptions'?state.plan_order:''}
    :state.view==='tasks'?{}:filters();
  const pageRows=directoryOwner===state?rows:undefined;
  return navigate(state.view,{...params,offset:Math.max(0,state.offset+direction*size)},pageRows);
}
$('previous').onclick=()=>turnPage(-1);
$('next').onclick=()=>turnPage(1);
window.addEventListener('popstate',()=>route().catch(handleError));
// Keep the same rail controls available on phones without putting them before every post.
const compactLayout=matchMedia('(max-width: 850px)');
function sizeCollectionPanel(){ $('collection-panel').open=!compactLayout.matches; }
sizeCollectionPanel();
compactLayout.addEventListener?.('change',sizeCollectionPanel);
setInterval(async()=>{if($('shell').hidden||document.hidden)return;try{await overview();if(state.view==='tasks'&&!document.querySelector('dialog[open], #content :focus-visible'))await route();}catch{}},5000);
(async()=>{try{const auth=await api('/auth');if(auth.logged_in)await enter();else showAuth(auth.setup_required);}catch(error){showAuth(false);$('auth-error').textContent=error.message;}})();
