'use strict';
const $=id=>document.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths={home:'M3 10.5 12 3l9 7.5V21h-6v-7H9v7H3z',bookmark:'M6 3h12v18l-6-4-6 4z',users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 4a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',calendar:'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M8 14h3M8 18h6',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',settings:'m9 3-.6 2.3-2 .9-2.1-.7-2 3.5 1.7 1.6v2.8l-1.7 1.6 2 3.5 2.1-.7 2 .9L9 21h6l.6-2.3 2-.9 2.1.7 2-3.5-1.7-1.6v-2.8l1.7-1.6-2-3.5-2.1.7-2-.9L15 3z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',plus:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',search:'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',refresh:'M21 5v5h-5M3 19v-5h5M5 8a8 8 0 0 1 13-3l3 5M3 14l3 5a8 8 0 0 0 13-3',logout:'M9 4H4v16h5M10 12h11m-4-4 4 4-4 4',more:'M5 12h1m5 0h1m5 0h1',comment:'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l1.8-4A8.5 8.5 0 1 1 21 11.5z',external:'M14 3h7v7M21 3 10 14M10 3H3v18h18v-7',check:'m5 12 4 4L20 5',chevron:'m9 5 7 7-7 7',image:'M3 3h18v18H3zM3 17l6-7 4 4 3-3 5 6M7 7h.01'};
const xLogo='M18.9 2h3.7l-8.1 9.3L24 24h-7.4l-5.8-7.6L4.1 24H.4l8.7-10L0 2h7.6l5.3 7zM17.6 22h2.1L6.5 4H4.2z';
function icon(name){return name==='x-logo'
  ?'<svg class="icon" viewBox="0 0 24 26" aria-hidden="true"><path fill="currentColor" d="'+xLogo+'"/></svg>'
  :`<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]||paths.more}"/></svg>`;}
paths.code='m8 6-6 6 6 6m8-12 6 6-6 6m-2-14-4 16';
paths.info='M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zM12 11v6m0-10h.01';
paths.star='m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z';
paths.collection='M3 7h18v4H3z M5 11v9h14v-9 M9 15h6 M5 4h14';
paths.shuffle='M3 6h2c5 0 7 12 12 12h4m-3-3 3 3-3 3M3 18h2c2 0 4-3 5-5m3-4c1-2 3-3 5-3h3m-3-3 3 3-3 3';
paths.expand='M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5';
paths.edit='M4 20h4l12-12-4-4L4 16v4zM14 6l4 4';
paths.share='M12 15V3m-4 4 4-4 4 4M5 12v8h14v-8';
Object.assign(paths,{
  monitor:'M3 4h18v13H3zM8 21h8m-4-4v4',sun:'M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm0-5v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  moon:'M20.9 13.3A9 9 0 0 1 10.7 3.1a9 9 0 1 0 10.2 10.2z',list:'M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',filter:'M3 6h18M6 12h12m-9 6h6',back:'M20 12H4m7-7-7 7 7 7',
  sliders:'M3 6h7m4 0h7m-10-3v6M3 12h13m4 0h1m-4-3v6M3 18h4m4 0h10m-13-3v6',
  video:'M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z M10 8l6 4-6 4z',
  sparkle:'M10 2l2.35 5.65L18 10l-5.65 2.35L10 18l-2.35-5.65L2 10l5.65-2.35L10 2z M19 2v5m-2.5-2.5h5M19 15v5m-2.5-2.5h5',
  up:'M12 20V5m-6 6 6-6 6 6',play:'M8 5v14l11-7z',trash:'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5'
});
document.querySelectorAll('[data-icon]').forEach(n=>n.innerHTML=icon(n.dataset.icon));
function avatar(user,name=''){return `<span class="avatar"><img src="/api/v1/avatars/${encodeURIComponent(user)}" alt="${esc(name||user)} 的头像" loading="lazy" decoding="async"></span>`;}
function xLink(user,post){
  const identifier=post==null?'':String(post);
  if(typeof user!=='string'||!/^[A-Za-z0-9_]{1,15}$/.test(user)||identifier&&!/^[0-9]{1,25}$/.test(identifier))return '';
  const url='https://x.com/'+user+(identifier?'/status/'+identifier:'');
  return `<a class="x-link" href="${url}" target="_blank" rel="noopener noreferrer">${identifier?'X 原帖':'X 博主'} ${icon('external')}</a>`;
}
let feedSeed=Math.random().toString(36).slice(2),feedSnapshot=0;
function preference(key){try{return localStorage.getItem('shicun.'+key);}catch{return null;}}
function savePreference(key,value){try{localStorage.setItem('shicun.'+key,value);}catch{}}
let feedView=preference('feedView')==='gallery'?'gallery':'stream';
let feedLoadMode=preference('feedLoadMode')==='pages'?'pages':'infinite';
function setTheme(value,announce=true){
  const mode=['light','dark'].includes(value)?value:'system',root=document.documentElement;
  if(root?.dataset)root.dataset.theme=mode;
  try{localStorage.setItem('xarchive_theme',mode);}catch{}
  if(announce&&typeof CustomEvent==='function')window.dispatchEvent(new CustomEvent('xarchive:theme-change',{detail:{theme:mode}}));
}
let storedTheme;
try{storedTheme=localStorage.getItem('xarchive_theme');}catch{}
setTheme(storedTheme||preference('theme')||'light',false);
window.addEventListener('xarchive:set-theme',event=>setTheme(event.detail?.theme));
const feedOrders={random:'随机浏览',timeline:'时间：新到旧',oldest:'时间：旧到新'};
const labels={archive:'媒体库',search:'搜索',videos:'仅视频',images:'图片墙',long_quote:'长文与引用',favorites:'书签',bloggers:'博主',subscriptions:'订阅',tasks:'工作台',settings:'设置',exports:'导出'};
const shortLabels={archive:'归档',search:'搜索',videos:'视频',images:'图片墙',long_quote:'长文与引用',favorites:'书签',bloggers:'博主',subscriptions:'计划',tasks:'下载',settings:'设置',exports:'导出'};
const cadence={three_days:'每三天一次',weekly:'每七天一次',monthly:'每月一次',quarterly:'每季度一次',yearly:'每年一次',once:'仅下载这一次'};
const statuses={queued:'排队中',running:'正在下载',retry:'等待重试',awaiting_confirmation:'待确认',succeeded:'已完成',failed:'失败',cancelled:'已取消'};
let state={},settings={},posts=new Map(),rows=new Map(),editSave,setupRequired=false,toastTimer,renderSequence=0,total=0,routeController;
let authEpoch=0,authScreenActive=false;
let taskItems=[],taskFilter='all',taskQuery='',selectedTask='',taskLoadError='',taskCounts={all:0,active:0,confirmation:0,attention:0,done:0},taskMutationBusy=false,taskSelectionReady=true,taskSearchTimer,taskCooldownUntil=0;
let linkedTask,taskDetailSelection,intakeNotice;
const archiveRechecks=new Set();
const planMutationBusy=new Set();
// Only explicit pagination can reuse the rows belonging to a completed route.
let directoryOwner;
const date=v=>v?new Date(typeof v==='number'?v*1000:v.replace(' ','T')).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'—';
const scheduleOptions=(value='quarterly')=>(value==='daily'?'<option value="daily" selected>每天（旧计划）</option>':'')+Object.entries(cadence).map(([k,v])=>`<option value="${k}" ${value===k?'selected':''}>${v}</option>`).join('');
function toast(message){$('toast').textContent=message;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,4500);}
function handleError(error){if(error.name!=='AbortError')toast(error.message||'暂时无法连接服务');}
async function api(path,method='GET',body,signal,query){
  const epoch=authEpoch;
  const suffix=query?.toString();
  if(suffix)path+=(path.includes('?')?'&':'?')+suffix;
  const response=await fetch('/api/v1'+path,{method,credentials:'same-origin',signal,headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const data=await response.json().catch(error=>{if(response.ok)throw error;return null;});
  if(epoch!==authEpoch||signal?.aborted)throw Object.assign(Error('请求已过期'),{name:'AbortError'});
  if(!response.ok){if(response.status===401&&!path.startsWith('/auth'))showAuth(false);throw Object.assign(Error(data?.error||'请求未成功'),{status:response.status});}
  return data;
}
function empty(title,text,add=false){return `<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${add?'<button class="primary" data-action="add">添加内容</button>':''}</div>`;}
function showAuth(setup){
  authScreenActive=true;
  window.xarchiveQueue?.destroy();
  dismissIntakeNotice(false);
  clearTaskDetailSelection();
  routeController?.abort();
  clearReturnEntries();
  posts.clear();rows.clear();postOrder=[];
  dismissPopup();
  closeMobileFilters(false);
  closeCommand();
  document.querySelectorAll('dialog[open]').forEach(dialog=>dialog.close());
  resetArchiveSurface();
  resetExports();
  overviewData={};commandPopular=null;commandReading=undefined;filterTagCache.clear();
  setupRequired=setup;
  document.title='拾存 · 私人归档';
  $('startup').hidden=true;
  $('shell').hidden=true;
  $('auth-screen').hidden=false;
  $('auth-title').textContent=setup?'创建私人归档':'登录归档';
  $('auth-description').textContent=setup?'设置至少 8 位的网站密码。':'输入网站密码，查看你的私人归档。';
  $('auth-submit').textContent=setup?'创建并进入':'登录';
  $('password').autocomplete=setup?'new-password':'current-password';
}
async function enter(){
  clearReturnEntries();
  settings=await api('/settings');
  authScreenActive=false;
  $('startup').hidden=true;
  $('auth-screen').hidden=true;
  $('shell').hidden=false;
  $('password').value='';
  const queue=window.xarchiveQueue;
  let queueArchiveCursor=0;
  $('shell').classList.toggle('has-queue',Boolean(queue));
  const startQueue=queue?.init({
    api,
    onDuplicate:showDuplicateIntake,
    onOpen:dismissPopup,
    openTasks:filter=>{
      if(state.view==='tasks')return $('main-content').focus({preventScroll:true});
      taskFilter=filter||'all';return navigate('tasks');
    },
    openBlogger:(user,tab)=>navigate('archive',tab?{user,tab}:{user}),
    refreshArchive:async onArchive=>{
      const cursor=queueArchiveCursor;
      feedSnapshot=0;
      const displayed=await (onArchive?route():navigate('archive',{order:'timeline'}));
      return displayed&&(!cursor||postOrder.some(id=>posts.get(id)?.added===cursor));
    },
    onTasksChanged:()=>{
      if($('shell').hidden||document.hidden)return;
      if(state.view==='tasks'&&!$('task-dialog').open&&typeof pollTasksView==='function')return pollTasksView();
      if(state.user&&state.tab==='downloads'&&typeof pollProfileDownloads==='function')return pollProfileDownloads();
    },
    onStats:data=>{
      queueArchiveCursor=Number(data.archive_cursor)||0;
      return updateOverview(data);
    }
  });
  await Promise.all([route(),queue?Promise.resolve(startQueue).catch(handleError):overview().catch(handleError)]);
}
let overviewData={};
async function overview(){return updateOverview(await api('/stats'));}
function updateOverview(data){
  overviewData=data;
  const waiting=(Number(data.active_tasks)||0)+(Number(data.confirmation_tasks)||0);
  const featured=(data.featured_bloggers||[]).filter(b=>/^[A-Za-z0-9_]{1,15}$/.test(b?.user)).slice(0,6);
  const featuredRail=$('rail-featured'),markup=featured.map(b=>`<a class="x-assist-row as-person" href="/?user=${encodeURIComponent(b.user)}" data-profile-link="${esc(b.user)}">${avatar(b.user,b.display_name)}<span><strong>${esc(b.display_name||b.user)}</strong><br><small class="muted">@${esc(b.user)}</small></span></a>`).join('')||'<p class="muted">在博主档案加星标后，会显示在这里。</p>';
  if(featuredRail.dataset.markup!==markup){featuredRail.innerHTML=markup;featuredRail.dataset.markup=markup;}
  if(!window.xarchiveQueue)$('rail-tasks-slot').textContent=waiting?`${waiting} 项下载中、排队或待确认`:'暂无活动任务';
  if($('command-dialog').open&&!$('search').value.trim()&&!commandComposing&&!commandReading)renderCommandResults();
}
const profileTabs=['','all','images','videos','bookmarks','downloads'];
const archiveViews=['archive','videos','images','long_quote'];
const archiveView=view=>archiveViews.includes(view)||['favorites','search'].includes(view);
const defaultViewOrder=(view,user)=>user||view==='search'?'timeline':'random';
const tagList=value=>Array.from(new Map(String(value||'').split(/[,，]/).map(v=>v.trim()).filter(Boolean).map(v=>[v.toLowerCase(),v])).values());
function readRoute(){
  const p=new URLSearchParams(location.search),view=p.get('view')||'archive',offset=Number(p.get('offset'));
  const user=p.get('user')||'',post=p.get('post')||'',tab=p.get('tab')??(view==='favorites'&&user&&!post?'bookmarks':'');
  const tags=tagList(p.get('tags')),tag=tags.length===1?tags[0]:tags.length?'':p.get('tag')||'';
  const profile=typeof getProfileRoute==='function'?getProfileRoute():null;
  const kind=['image','video','text'].includes(p.get('kind'))?p.get('kind'):'';
  const mediaKind=view==='videos'?'video':view==='images'?'image':profile?profileKind(profile.tab):kind;
  const media=feedMediaFilters({orientation:p.get('orientation'),min_duration:p.get('min_duration'),max_duration:p.get('max_duration'),
    min_size:p.get('min_size')},mediaKind);
  return {view:Object.hasOwn(labels,view)?view:'archive',user,post,tab:profileTabs.includes(tab)?tab:'',task:p.get('task')||'',
    q:p.get('q')||'',author:/^[A-Za-z0-9_]{1,15}$/.test(p.get('author')||'')?p.get('author').toLowerCase():'',tag,tags:tags.length>1?tags.join(','):'',tags_mode:p.get('tags_mode')==='all'?'all':'',
    collection_id:/^[1-9]\d{0,18}$/.test(p.get('collection_id')||'')?p.get('collection_id'):'',
    include_replies:p.get('include_replies')==='1',
    kind,...media,has_note:['true','1'].includes(p.get('has_note')),
    date_from:p.get('date_from')||'',date_to:p.get('date_to')||'',section:['accounts','updates','connections','about','capture','schedule','ai','scriptcat','storage','appearance','product-info'].includes(p.get('section'))?p.get('section'):'account',
    group:p.get('group')||'',query:p.get('settings_q')||p.get('query')||'',featured:p.get('featured')==='1',
    order:Object.hasOwn(feedOrders,p.get('order'))?p.get('order'):defaultViewOrder(view,profile?.user),plan_order:['featured','next','name'].includes(p.get('plan_order'))?p.get('plan_order'):'featured',
    offset:Number.isSafeInteger(offset)&&offset>=0?offset:0,...profile};
}
// History holds only an opaque key. URLs remain the source of filter values.
const returnEntries=new Map(),returnNonce=Math.random().toString(36).slice(2);
let returnSerial=0,returnEntry,returnReady,pendingReturn,inAppReturn;
function newReturnEntry(index=0,parent=null){
  const id=returnNonce+'-'+(++returnSerial),entry={id,index,parent};
  returnEntries.set(id,entry);
  if(returnEntries.size>64)returnEntries.delete(returnEntries.keys().next().value);
  return entry;
}
function ensureReturnEntry(){
  returnEntry=returnEntries.get(history.state?.xaEntry);
  if(!returnEntry){
    returnEntry=newReturnEntry();
    history.replaceState({xaEntry:returnEntry.id},'');
  }
  return returnEntry;
}
function clearReturnEntries(){
  ++authEpoch;
  returnEntries.clear();
  returnEntry=returnReady=pendingReturn=inAppReturn=undefined;
  if(typeof closeMedia==='function')closeMedia();
}
function archiveScroller(){
  const main=$('main-content');
  return typeof main?.scrollTo==='function'&&(typeof getComputedStyle!=='function'||
    $('filter-sheet')?.open||/^(auto|scroll|overlay)$/.test(getComputedStyle(main).overflowY))?main:window;
}
function scrollTopOf(scroller){return scroller.scrollTop??scroller.scrollY??0;}
function archiveScrollTop(){return scrollTopOf(archiveScroller());}
function archiveScrollMax(scroller){
  const node=scroller===window?document.scrollingElement:scroller;
  const height=node?.scrollHeight,viewport=node?.clientHeight;
  return Number.isFinite(height)&&Number.isFinite(viewport)?Math.max(0,height-viewport):Infinity;
}
function scrollArchive(top){
  const scroller=archiveScroller(),guard=feedPage?.returnScrollGuard;
  guard?.sample();
  scroller.scrollTo(0,Math.min(archiveScrollMax(scroller),Math.max(0,top)));
  guard?.rebase();
}
function watchReturnScroll(page,signal){
  const scroller=archiveScroller(),source=scroller===window?document:scroller;
  const position=max=>Math.min(max,Math.max(0,scrollTopOf(scroller)));
  let top=position(archiveScrollMax(scroller)),focused=document.activeElement,moved=false,closed=false;
  const current=()=>!closed&&!signal.aborted&&page===feedPage&&page.sequence===renderSequence&&archiveScroller()===scroller;
  function focusReveal(target,delta){
    if(!target||target===focused||target===$('main-content')||target===document.body||
      (scroller!==window&&!scroller.contains?.(target)))return false;
    const box=target.getBoundingClientRect?.(),view=returnViewport();
    // An inactive document may reveal a newly focused row without dispatching focusin.
    return box&&box.bottom>view.top&&box.top<view.bottom&&
      (delta>0?box.bottom+delta>view.bottom:box.top+delta<view.top);
  }
  function sample(){
    if(!moved&&current()){
      const max=archiveScrollMax(scroller),now=position(max),delta=now-Math.min(top,max),target=document.activeElement;
      if(delta&&!focusReveal(target,delta))moved=true;
      top=now;focused=target;
    }
    return moved;
  }
  function rebase(){if(current()){top=position(archiveScrollMax(scroller));focused=document.activeElement;}}
  // The first page is already mounted and the startup reset is done. Observe movement,
  // including scrollbar drags, without treating a queued event or focus reveal as input.
  function onScroll(event){if(event.target===source)sample();}
  function onFocus(){
    if(!moved&&current()){
      const max=archiveScrollMax(scroller);
      if(position(max)!==Math.min(top,max))rebase();
    }
  }
  function close(){
    if(closed)return;
    closed=true;
    source.removeEventListener?.('scroll',onScroll);
    source.removeEventListener?.('focusin',onFocus,true);
    signal.removeEventListener('abort',close);
    delete page.returnScrollGuard;
  }
  source.addEventListener('scroll',onScroll,{passive:true});
  source.addEventListener('focusin',onFocus,true);
  signal.addEventListener('abort',close,{once:true});
  return page.returnScrollGuard={sample,rebase,close};
}
function returnViewport(){
  const scroller=archiveScroller(),rect=scroller===window?null:scroller.getBoundingClientRect?.();
  let top=Math.max(0,rect?.top??0),bottom=Math.min(window.innerHeight,rect?.bottom??window.innerHeight);
  for(const id of ['view-header','profile-tab-bar']){
    const box=$(id)?.getBoundingClientRect?.();
    if(box&&box.top<=top+1&&box.bottom>top)top=box.bottom;
  }
  const bar=$('mobile-nav')?.getBoundingClientRect?.();
  if(bar?.bottom>=bottom-1&&bar.top>top)bottom=Math.min(bottom,bar.top);
  return {top,bottom};
}
function returnLabel(){
  if(state.post)return '返回帖子详情';
  if(state.q)return '返回搜索结果';
  if(state.user&&!state.post)return '返回博主';
  return '返回'+(shortLabels[state.view]||'归档');
}
const returnRouteKey=s=>JSON.stringify([archiveKey(s),s.offset,s.task]);
function captureReturnEntry(){
  if(!returnEntry||returnReady!==returnEntry)return;
  const list=$('feed-items')||$('profile-task-list'),page=feedPage;
  const {top,bottom}=returnViewport();
  let selector=page?.video?'[data-media-row]':state.tab==='downloads'?'[data-profile-task-row]':'[data-post-id]';
  let anchor=list&&captureFeedAnchor(list,top,bottom,selector);
  if(!anchor&&state.q){
    selector='[data-author-row]';
    anchor=captureFeedAnchor($('content'),top,bottom,selector);
  }
  returnEntry.label=returnLabel();
  returnEntry.context={key:returnRouteKey(state),top:archiveScrollTop(),anchor:anchor&&{selector,id:anchor.id,offset:anchor.top-top},
    depth:page?.depth,infinite:page?.infinite,seed:page?.seed,snapshot:page?.snapshot};
}
function getReturnContext(){
  return returnEntries.get(returnEntry?.parent)||null;
}
function returnInApp(fallback){
  const parent=getReturnContext();
  if(parent&&parent.index<returnEntry.index){
    if(inAppReturn===returnEntry)return;
    inAppReturn=returnEntry;
    return history.go(parent.index-returnEntry.index);
  }
  return navigate(fallback);
}
function navigateBackFromProfile(){return returnInApp('bloggers');}
function restoreReturnPosition(context){
  scrollArchive(context.top);
  if(!context.anchor||!context.top)return;
  const {selector,id,offset}=context.anchor;
  const list=selector==='[data-author-row]'?$('content'):$('feed-items')||$('profile-task-list');
  const row=Array.from(list?.querySelectorAll(selector)||[]).find(node=>feedAnchorId(node,selector)===id);
  if(!row)return;
  // Measure again after scrolling so a tab bar that just became sticky is included.
  for(let i=0;i<2;i++){
    const box=row.getBoundingClientRect(),target=returnViewport().top+Math.max(offset,1-(box.bottom-box.top));
    const delta=box.top-target;
    if(Math.abs(delta)<1)break;
    scrollArchive(archiveScrollTop()+delta);
  }
}
function navigate(view,values={},directoryRows){
  dismissPopup();
  const params=new URLSearchParams();
  if(view!=='archive')params.set('view',view);
  for(const [key,value] of Object.entries(values))if(value)params.set(key,String(value));
  const prior=ensureReturnEntry();
  captureReturnEntry();
  prior.label??=returnLabel();
  const author=archiveView(view)&&!params.has('post')?params.get('user')?.replace(/^@/,'').toLowerCase():null;
  const sameAuthor=author&&state.user===author&&!state.post;
  const samePost=params.has('post')&&state.post===params.get('post')&&state.view===view;
  const parent=sameAuthor||samePost?prior.parent:author||params.has('post')?prior.id:null;
  returnEntry=newReturnEntry(prior.index+1,parent);
  history.pushState({xaEntry:returnEntry.id},'','/'+(params.size?'?'+params:''));
  return route(directoryRows).catch(error=>{handleError(error);return false;});
}
function filters(s=state){const {q,kind,user,post,tag,tags,tags_mode,collection_id,order,has_note,date_from,date_to,orientation,min_duration,max_duration,min_size,author}=s;return {q,kind,user,post,tag,tags,tags_mode,collection_id,order,has_note,date_from,date_to,orientation,min_duration,max_duration,min_size,author};}
function feedRouteValues(){return {...filters(),tab:state.tab,include_replies:state.include_replies?1:''};}
function isBookmarkScope(){return state.view==='favorites'||Boolean(state.user&&!state.post&&state.tab==='bookmarks');}
const archiveKey=s=>JSON.stringify([s.view,s.tab,s.include_replies,filters(s)]);
let exportStudio;
function resetExports(){exportStudio?.destroy?.();exportStudio=undefined;$('view-exports').hidden=true;}
function exportCurrent(){
  const current=readRoute(),params=Object.fromEntries(archiveParams());
  const {limit,offset,seed,snapshot,include_bloggers,order,...relevant}=params;
  const filters={...relevant,favorite:relevant.favorite==='true'};
  if(filters.post)delete filters.view;
  if(current.view==='videos'||current.tab==='videos')filters.kind='video';
  if(current.view==='long_quote')filters.kind='long';
  return openExportsView({scope:'current',filters});
}
function openExportsView(context){return window.XArchiveManagement?.openExports?.(context)??navigate('exports',context?exportRouteValues(context):{});}
function openSettingsView({group,query,field}={}){
  const management=window.XArchiveManagement;
  if(management?.openSettings)return management.openSettings({group,query,field});
  return navigate('settings',{group,query,section:{storage:'about',capture:'updates',connections:'connections'}[group]||group});
}
function exportRouteValues({scope,filters={},user,collection_id,post_ids}){
  return {...filters,scope,export_view:filters.view,view:undefined,user:user||filters.user,collection_id:collection_id||filters.collection_id,post_ids};
}
function exportContext(){
  const params=new URLSearchParams(location.search);
  const {scope,user,collection_id,post_ids,export_view,...filters}=Object.fromEntries(params);
  delete filters.view;
  if(export_view)filters.view=export_view;
  if(user)filters.user=user;
  if(collection_id)filters.collection_id=collection_id;
  if(filters.include_replies)filters.include_replies=filters.include_replies==='1';
  if(filters.has_note)filters.has_note=filters.has_note==='true';
  if(filters.favorite)filters.favorite=filters.favorite==='true';
  return {scope,user,collection_id,post_ids,filters};
}
async function route(directoryRows,restoringEntry){
  ensureReturnEntry();
  returnReady=inAppReturn=undefined;
  if(typeof closeMedia==='function')closeMedia();
  if($('post-actions-dialog').open)$('post-actions-dialog').close();
  if(!keepingMobileFilters)closeMobileFilters(false);
  dismissPopup();
  const archiveTabs=$('archive-filters'),toolbar=$('feed-toolbar'),applied=$('applied-filters'),taskControls=$('task-controls');
  // Rescue the shared controls before replacing a profile, which owns their DOM only while active.
  if(toolbar.parentElement!==archiveTabs)archiveTabs.append(toolbar);
  if(applied.parentElement!==taskControls.parentElement)taskControls.before(applied);
  if($('mobile-nav-menu').open)$('mobile-nav-menu').close();
  const next=readRoute(),changingView=next.view!==state.view||next.section!==state.section||next.group!==state.group;
  if(next.view!=='tasks')clearTimeout(taskSearchTimer);
  const profile=typeof renderBloggerProfile==='function'&&
    Boolean(typeof getProfileRoute==='function'?getProfileRoute():next.user&&!next.post);
  const searchPage=next.view==='search';
  const archive=archiveView(next.view)&&!profile&&(!searchPage||Boolean(next.q)),feed=archive||profile&&next.tab!=='downloads';
  const saved=restoringEntry===returnEntry?returnEntry.context:undefined;
  const restore=saved?.key===returnRouteKey(next)?saved:undefined;
  if(!restore)delete returnEntry.context;
  feedSnapshot=restore?.snapshot??0;
  if(restore?.seed)feedSeed=restore.seed;
  resetArchiveSurface();
  resetExports();
  clearTaskDetailSelection();
  if($('task-dialog').open)$('task-dialog').close();
  routeController?.abort();routeController=new AbortController();const signal=routeController.signal;
  const taskChanged=next.task&&(next.task!==state.task||next.view!==state.view);
  if(state.view==='tasks'&&taskQuery===state.task&&next.task!==state.task)taskQuery='';
  if(next.view==='tasks'&&taskChanged){
    taskFilter='all';taskQuery=next.task;next.offset=0;
  }
  state=next;const sequence=++renderSequence;
  pendingReturn=restore?sequence:undefined;
  const showTabs=archive&&archiveViews.includes(state.view)&&!state.post&&(!state.q||state.view!=='archive');
  const isHome=showTabs&&state.view==='archive';
  const title=profile?'@'+state.user:archive&&state.post?'帖子详情':state.q&&archive&&state.view==='archive'?'搜索结果':labels[state.view];
  if(changingView||archive||profile)$('content').innerHTML='<p class="loading-state" role="status">正在读取'+title+'…</p>';
  $('shell').classList.toggle('archive-view',archive);
  $('shell').classList.toggle('home-chrome',isHome);
  $('shell').classList.toggle('show-assist',isHome);
  const assist=document.querySelector('.x-assist-inner');
  if(assist)assist.hidden=!isHome;
  $('shell').classList.toggle('profile-view',profile);
  $('content').classList.toggle('archive-feed',archive);
  $('page-head').hidden=false;
  $('page-title').textContent=title;
  $('profile-back').hidden=!profile;
  if(profile)$('profile-back').setAttribute('aria-label',typeof profileBackLabel==='function'?profileBackLabel():'返回博主');
  $('page-add').hidden=profile||!['bloggers','tasks','subscriptions'].includes(state.view);
  const bookmarkExport=$('page-export-bookmarks');
  bookmarkExport.hidden=profile||state.view!=='favorites'||Boolean(state.post);
  $('mobile-export-bookmarks').hidden=bookmarkExport.hidden;
  toolbar.hidden=!feed||Boolean(state.post);
  if(!showTabs&&!profile&&!toolbar.hidden)$('page-head-actions').insertBefore(toolbar,bookmarkExport);
  document.title=title+' · 拾存';
  $('content').setAttribute('aria-live',feed?'off':'polite');
  $('shell').classList.toggle('settings-view',!profile&&state.view==='settings');
  $('shell').classList.toggle('tasks-view',!profile&&state.view==='tasks');$('shell').classList.toggle('plans-view',!profile&&state.view==='subscriptions');$('task-controls').hidden=profile||state.view!=='tasks';
  const activeNav=profile?'bloggers':state.view!=='videos'&&archiveViews.includes(state.view)?'archive':state.view;
  const workbench=['tasks','subscriptions','exports'].includes(state.view);
  const mobileNav=workbench?'tasks':searchPage||(state.view==='archive'&&state.q&&!profile)?'search':state.view==='settings'?'settings':'archive';
  $('workbench-nav').hidden=!workbench||profile;
  document.querySelectorAll('[data-nav]').forEach(b=>{
    const current=b.dataset.nav===(b.closest?.('#mobile-nav')?mobileNav:activeNav);
    b.classList.toggle('active',current);
    b.setAttribute('aria-current',current?'page':'false');
  });
  archiveTabs.hidden=!showTabs;
  applied.hidden=true;
  $('pagination').hidden=true;$('feed-page-form').hidden=true;
  $('rail-export-card').hidden=!feed;
  $('more-export-current').hidden=!feed;
  $('mobile-export-current').hidden=!feed;
  document.querySelectorAll('[data-archive-view]').forEach(b=>b.setAttribute('aria-current',b.dataset.archiveView===state.view?'page':'false'));
  const showContext=!profile&&!searchPage&&archive&&Boolean(state.q||state.post);
  $('route-context').hidden=!showContext;
  $('route-context').innerHTML=showContext
    ?`<span>${icon(state.post?'collection':'search')} ${state.post?'帖子详情':'搜索结果'}</span><button type="button" class="text-button" ${state.post?'data-action="return-post"':'data-nav="'+state.view+'"'}>${esc(state.post&&getReturnContext()?.label||'返回'+shortLabels[state.view])}</button>`:'';
  $('feed-order').value=state.order;$('shuffle-feed').hidden=state.order!=='random';
  document.querySelectorAll('[data-kind]').forEach(b=>{
    const current=b.dataset.kind===state.kind;
    b.classList.toggle('active',current);
    b.setAttribute('aria-pressed',String(current));
  });
  if(feed)syncArchiveControls();
  const sheetKind=feed&&!state.post?'feed':!profile&&['tasks','bloggers','subscriptions'].includes(state.view)?state.view:'';
  updateMobileFilters(sheetKind,showTabs);
  renderSearchPage(searchPage);
  scrollArchive(0);
  if(state.view==='exports'&&!profile){
    $('content').innerHTML='';
    $('view-exports').hidden=false;
    const context=exportContext(),root=$('exports-studio-root');
    if(window.XArchiveManagement?.openExports)await window.XArchiveManagement.openExports(context);
    else if(window.XArchiveExportStudio?.mount)exportStudio=window.XArchiveExportStudio.mount(root,{context});
    else root.innerHTML=empty('导出暂不可用','刷新页面后重试。');
    return sequence===renderSequence&&!signal.aborted;
  }
  let html;
  try{
    if(profile)html=await renderBloggerProfile(sequence,signal,restore);
    else if(archive)html=await renderArchive(sequence,signal,restore);
    else if(searchPage)html='';
    else if(state.view==='tasks')html=await renderTasks(sequence,signal);
    else if(state.view==='bloggers')html=await renderBloggers(sequence,signal,directoryRows);
    else if(state.view==='subscriptions')html=await renderSubscriptions(sequence,signal,directoryRows);
    else html=await renderSettings(sequence,signal);
  }
  catch(error){if(sequence!==renderSequence||signal.aborted||error.name==='AbortError')return false;pendingReturn=undefined;$('content').innerHTML=empty('暂时无法读取'+title,error.message||'请从设置菜单刷新重试。');throw error;}
  if(sequence!==renderSequence||signal.aborted)return false;
  const replaceSheetControl=mobileFilters?.kind==='bloggers'||mobileFilters?.kind==='subscriptions';
  const oldSheetFocus=replaceSheetControl?document.activeElement:undefined;
  if(replaceSheetControl)restoreMobileControl(mobileFilters);
  $('content').innerHTML=html;
  if(replaceSheetControl){
    placeManagementFilters(mobileFilters);
    const next=oldSheetFocus?.id&&$(oldSheetFocus.id);
    if(next&&next!==oldSheetFocus){
      next.focus({preventScroll:true});
      if(oldSheetFocus.selectionStart!=null)next.setSelectionRange?.(oldSheetFocus.selectionStart,oldSheetFocus.selectionEnd);
    }
  }
  if(profile){
    if(feed){
      $('profile-tab-bar')?.append(toolbar);
      $('profile-feed-controls')?.append(applied);
    }
    rememberBlogger(state.user,rows.get(state.user)?.display_name);
    if(typeof afterRenderProfile==='function')await Promise.resolve(afterRenderProfile(sequence,signal)).catch(handleError);
    if(sequence!==renderSequence||signal.aborted)return false;
  }else if(archive)finishArchive(sequence,signal);
  if(!profile&&(state.view==='bloggers'||state.view==='subscriptions'))pagination(total,30);
  if(!profile&&state.view==='tasks'){
    pagination(total,50);
    if(taskChanged)await showTaskSelection(state.task,signal).catch(error=>{
      if(error.status===404)toast('这条下载记录已不存在。');else handleError(error);
    });
  }
  if(!profile&&state.view==='settings')bindSettings();
  if(sequence!==renderSequence||signal.aborted)return false;
  if(restore){
    const page=feedPage;
    const canReplay=()=>page?.infinite&&page.depth<restore.depth&&feedHasMore(page);
    const guard=canReplay()?watchReturnScroll(page,signal):undefined;
    let userMoved;
    try{
      while(canReplay()){
        if(!await loadMorePosts(sequence))break;
        if(sequence!==renderSequence||signal.aborted||feedPage!==page)return false;
      }
      if(sequence!==renderSequence||signal.aborted)return false;
      userMoved=guard?.sample();
    }finally{
      guard?.close();
    }
    if(!userMoved)restoreReturnPosition(restore);
    if(page){
      page.replaying=false;
      page.restoredAt=archiveScrollTop();
    }
    pendingReturn=undefined;
    updateFeedFooter();
    updateFeedTop();
  }
  returnReady=returnEntry;
  return true;
}
function pagination(count,size){$('pagination').hidden=count<=size&&!state.offset;$('previous').disabled=!state.offset;$('next').disabled=state.offset+size>=count;$('page-number').textContent=`第 ${Math.floor(state.offset/size)+1} 页`;}
function showEdit(title,fields,save){closeMedia();$('edit-title').textContent=title;$('edit-fields').innerHTML=fields;editSave=save;$('edit-dialog').showModal();}
async function copyLink(value){
  try{await navigator.clipboard.writeText(value);toast('链接已复制');return;}catch{}
  const input=document.createElement('textarea');input.value=value;$('share-dialog').append(input);input.select();
  const copied=document.execCommand('copy');input.remove();toast(copied?'链接已复制':'请选中显示的链接，按 Ctrl+C 复制');
}
function showAdd(){dismissIntakeNotice(false);const schedule=settings.default_schedule||'quarterly';$('intake-schedule').innerHTML=scheduleOptions(schedule);$('intake-schedule').value=schedule;updateIntake();$('add-dialog').showModal();}
function updateIntake(){const post=/\/status\/\d+/.test($('intake-url').value);$('intake-schedule-label').hidden=post;$('intake-hint').textContent=post?'保存这条帖子的原文和全部媒体。':'先检查历史范围；超过 1000 条含媒体帖子时，在下载队列选择全部分批、最近 300 条或跳过。历史补齐和按计划增量更新独立排队，已有文件自动跳过。';}
function dismissIntakeNotice(restore=true){
  const previous=intakeNotice;
  intakeNotice=undefined;$('intake-notice').hidden=true;
  if(restore&&previous)(previous.opener?.isConnected?previous.opener:$('main-content')).focus({preventScroll:true});
}
function showDuplicateIntake(data){
  if(!data?.duplicate)return false;
  const {kind,task_id,post_id}=data.outcome??{kind:'pending',task_id:data.task?.id};
  const archived=kind==='archived',id=archived?post_id:task_id;
  const messages={
    archived:'该帖子已归档，未重复添加。',
    completed:'已有完成记录，但未找到归档帖子。未重复添加。',
    pending:'该任务已在队列中，未重复添加。',
  };
  const button=$('intake-notice-open'),message=$('intake-notice-text');
  const notice=intakeNotice={opener:intakeNotice?.opener??document.activeElement,busy:false};
  message.textContent=Object.hasOwn(messages,kind)?messages[kind]:'已有记录，未重复添加。';
  button.textContent=archived?'查看归档帖子':'定位下载任务';
  button.hidden=typeof id!=='string'||!(archived?/^\d{1,25}$/:/^[\w-]{1,64}$/).test(id);
  button.setAttribute('aria-disabled','false');
  $('intake-notice').hidden=false;
  (button.hidden?$('intake-notice-dismiss'):button).focus({preventScroll:true});
  button.onclick=async()=>{
    if(intakeNotice!==notice||notice.busy||button.hidden)return;
    const routeAtClick=state;
    notice.busy=true;button.setAttribute('aria-disabled','true');
    try{
      const path=archived?'/posts?'+new URLSearchParams({post:id,limit:1,include_bloggers:false}):'/tasks/'+encodeURIComponent(id);
      const found=await api(path);
      if(intakeNotice!==notice||state!==routeAtClick)return;
      if(archived?!found.items?.some(post=>post.id===id):found.task?.id!==id)throw Object.assign(Error(),{status:404});
      window.xarchiveQueue?.closeDrawer?.(false);
      dismissIntakeNotice(false);
      if(archived){
        if(await navigate('archive',{post:id})){
          $('main-content').focus({preventScroll:true});
          if(!posts.has(id))toast('这篇归档帖子已不存在。');
        }
      }else if(state.view==='tasks'&&state.task===id){
        await showTaskSelection(id,routeController?.signal,found.task);
      }else await navigate('tasks',{task:id});
    }catch(error){
      if(intakeNotice!==notice||state!==routeAtClick)return;
      const missing=error.status===404;
      message.textContent=missing?(archived?'这篇归档帖子已不存在。':'这条下载记录已不存在。'):'暂时无法读取记录，请再试一次。';
      button.hidden=missing;
      if(missing)$('intake-notice-dismiss').focus({preventScroll:true});
    }finally{
      if(intakeNotice===notice){notice.busy=false;button.setAttribute('aria-disabled','false');}
    }
  };
  return true;
}
$('intake-notice-dismiss').onclick=()=>dismissIntakeNotice();
function notifyQueued(data){
  const queue=window.xarchiveQueue;
  if(showDuplicateIntake(data)){
    if(data.outcome?.kind!=='archived'&&data.outcome?.kind!=='completed')return queue?.refresh?.(true);
    return;
  }
  if(intakeNotice)dismissIntakeNotice();
  if(queue?.notifyQueued)return queue.notifyQueued(data);
  toast('已加入下载队列');
  overview().catch(()=>{});
}
function clearTaskDetailSelection(){
  taskDetailSelection?.controller.abort();
  taskDetailSelection=linkedTask=undefined;
}
function taskDetailCurrent(selection){
  return !!selection&&selection===taskDetailSelection&&selection.view===state&&selection.sequence===renderSequence&&!selection.controller.signal.aborted;
}
$('task-dialog').onclose=()=>{
  // A queued native close event must not discard a new selection still loading.
  if(!$('task-dialog').open&&taskDetailSelection?.presented)clearTaskDetailSelection();
};
async function showTaskSelection(id,signal,verified){
  if(signal?.aborted||state.view!=='tasks')return;
  clearTaskDetailSelection();
  const selection=taskDetailSelection={id,view:state,sequence:renderSequence,controller:new AbortController()};
  let task=verified||taskItems.find(r=>r.id===id);
  if(!task&&signal){
    try{task=(await api('/tasks/'+encodeURIComponent(id),'GET',undefined,selection.controller.signal)).task;}
    catch(error){if(taskDetailCurrent(selection)&&!signal.aborted)throw error;return;}
  }
  if(task?.id!==id||signal?.aborted||!taskDetailCurrent(selection))return;
  linkedTask=task;
  if(taskItems.includes(task)&&!filteredTasks().some(r=>r.id===id)){taskFilter='all';taskQuery='';renderTaskContent();}
  selectedTask=id;
  $('task-dialog-content').innerHTML=taskDetails(task);
  selection.presented=true;
  if(!$('task-dialog').open){
    if(state.task===id){
      const trigger=document.querySelector('[data-task-target] [data-action="task-select"]');
      trigger?.closest('[data-task-target]')?.scrollIntoView?.({block:'nearest'});
      (trigger||$('main-content')).focus({preventScroll:true});
    }
    $('task-dialog').showModal();
  }
}
async function recheckArchivePost(id,button){
  if(archiveRechecks.has(id))return;
  const url=state.post===id&&archivePostRecheckURL(posts.get(id));
  if(!url)throw Error('找不到这篇归档帖子的原地址，请刷新后再试。');
  archiveRechecks.add(id);button.setAttribute('aria-disabled','true');
  try{
    const data=await api('/tasks','POST',{url,mode:'download',on_duplicate:'recheck'});
    if(!data?.task?.id)throw Error('无法确认再次检查是否入队，请先查看下载记录。');
    if(!data.duplicate)toast('已提交再次检查');
    return notifyQueued(data);
  }finally{
    archiveRechecks.delete(id);button.setAttribute('aria-disabled','false');
  }
}
function changePrivateTag(tag,toggle=false,{clearQuery=false}={}){
  if(!tag)return;
  const inProfile=state.user&&!state.post;
  const selected=tagList(state.tags||state.tag),hasTag=selected.some(value=>value.toLowerCase()===tag.toLowerCase());
  const next=toggle&&hasTag?selected.filter(value=>value.toLowerCase()!==tag.toLowerCase()):[tag];
  const values=archiveView(state.view)||inProfile?feedRouteValues():{};
  if(clearQuery)delete values.q;
  closeMedia();
  return navigate(state.view==='favorites'?'favorites':'archive',{
    ...values,post:'',tag:next.length===1?next[0]:'',tags:next.length>1?next.join(','):''
  });
}
function removeAppliedFilter(button){
  const values=feedRouteValues();
  switch(button.dataset.filterKey){
    case 'q': values.q='';break;
    case 'kind':values.kind='';break;
    case 'author':values.author='';break;
    case 'dates': values.date_from=values.date_to='';break;
    case 'note': values.has_note=false;break;
    case 'orientation': values.orientation='';break;
    case 'duration': values.min_duration=values.max_duration='';break;
    case 'min_size': values.min_size='';break;
    case 'collection':values.collection_id='';break;
    case 'replies':values.include_replies='';break;
    case 'tag': {
      const list=tagList(state.tags||state.tag).filter(tag=>tag!==button.dataset.tag);
      values.tag=list.length===1?list[0]:'';values.tags=list.length>1?list.join(','):'';break;
    }
    default:return;
  }
  return navigate(state.view,values);
}
async function action(button){
  if(button.dataset.action==='return-post'&&state.post)return returnInApp(state.view);
  const{action:a,id,user,tag}=button.dataset;
  if(a?.startsWith('profile-')&&typeof handleProfileAction==='function'&&await handleProfileAction(button))return;
  if(a==='task-filter'){if(!['all','active','confirmation','attention','done'].includes(button.dataset.filter))return;taskFilter=button.dataset.filter;return keepMobileFilters(()=>navigate('tasks'));}
  if(a==='task-clear'){taskFilter='all';taskQuery='';return navigate('tasks');}
  if(a==='task-refresh')return route();
  if(a==='task-select')return showTaskSelection(id);
  if(a==='add'){if($('mobile-nav-menu').open)$('mobile-nav-menu').close();dismissPopup();return showAdd();}
  if(a==='open-command'||a==='search-bookmarks'){
    closeMobileFilters(true);
    if($('mobile-nav-menu').open){$('mobile-nav-menu').close();$('mobile-more').focus({preventScroll:true});}
    dismissPopup(true);
    return openCommand(a==='search-bookmarks'?'favorites':undefined);
  }
  if(a==='refresh-view')return refreshCurrent();
  if(a==='logout')return logout();
  if(a==='share')return showShare(id);
  if(a==='open-queue'){
    const mobile=$('mobile-nav-menu').open;
    if(mobile)$('mobile-nav-menu').close();
    dismissPopup(true);
    return window.xarchiveQueue?.openDrawer?.($(mobile?'mobile-more':'rail-more'))??navigate('tasks');
  }
  if(a==='export-bookmarks')return openExportsView({scope:'bookmarks'});
  if(a==='export-post'&&posts.has(id))return openExportsView({scope:'selected',post_ids:[id]});
  if(a==='share-original')return copyLink(posts.get(id).url);
  if(a==='share-archive'){const share=await api('/posts/'+id+'/share','POST');await showShare(id);await copyLink(share.url);return;}
  if(a==='stop-sharing'){await api('/posts/'+id+'/share','DELETE');await showShare(id);toast('分享已停止，原链接已失效');return;}
  if(a==='pick-featured'||a==='all-bloggers'){
    const load=()=>navigate('bloggers',{featured:a==='pick-featured'?1:0});
    return button.closest?.('#filter-sheet')?keepMobileFilters(load):load();
  }
  if(a==='all-tasks'){taskFilter='all';taskQuery='';return navigate('tasks');}
  if(a==='export-current')return exportCurrent();
  if(a==='feed-author')return navigate('archive',{user});
  if(a==='feed-topic')return navigate(state.view,{user:state.user,tab:state.tab,q:button.dataset.topic,order:state.order});
  if(a==='feature-blogger'){const b=rows.get(user);await api('/bloggers/'+user,'PATCH',{featured:!b.featured});await route();await overview();return;}
  if(a==='user'){closeMedia();$('task-dialog').close();return navigate('archive',{user});}
  if(a==='user-favorites')return navigate('favorites',{user});
  if(a==='user-tasks'){taskQuery='@'+user;taskFilter='all';return navigate('tasks');}
  if(a==='tag')return changePrivateTag(tag,true);
  if(a==='remove-filter')return removeAppliedFilter(button);
  if(a==='post-actions')return showPostActions(id);
  if(a==='recheck-post')return recheckArchivePost(id,button);
  if(a==='manage-collections'||a==='post-collections')return openCollections(a==='post-collections'?id:undefined);
  if(a==='detail')return openFeedMedia(id,Number(button.dataset.index)||0,button.dataset.filterKind);
  if(a==='favorite')return togglePostFavorite(id);
  if(a==='delete-post')return showDeletePost(id);
  if(a==='feed-view')return changeFeedView(button.dataset.feedView);
  if(a==='feed-more')return loadMorePosts();
  if(a==='feed-top'){archiveScroller().scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});return;}
  if(a==='feed-copy-toggle')return togglePostCopy(button);
  if(a==='confirm-history'){
    if(taskMutationBusy||!['all','recent300','skip'].includes(button.dataset.choice))return;
    taskMutationBusy=true;updateTaskControls();
    try{await api('/tasks/'+id+'/confirm','POST',{choice:button.dataset.choice});$('task-dialog').close();await navigate('tasks');await overview();toast(button.dataset.choice==='skip'?'已跳过历史，更新计划保留':'已加入下载队列');}
    finally{taskMutationBusy=false;if(state.view==='tasks')updateTaskControls();}
    return;
  }
  if(a==='task-bulk')return runTaskBulk(button);
  if(['cancel','retry','delete'].includes(a)){
    if(taskMutationBusy)return;
    const operation=a;
    taskMutationBusy=true;if(state.view==='tasks')updateTaskControls();
    try{
      await api('/tasks/'+id+'/'+operation,'POST');
      $('task-dialog').close();
      if(state.view==='tasks')await navigate('tasks');
      await overview();
      const label={delete:'删除',retry:'重试',cancel:'取消'}[operation];
      toast(`已${label}任务。`);
    }finally{taskMutationBusy=false;if(state.view==='tasks')updateTaskControls();}
    return;
  }
  if(a==='download-user'||a==='download-task'){
    const url=a==='download-user'?'@'+user:(taskItems.find(r=>r.id===id)||(linkedTask?.id===id?linkedTask:null))?.url;
    if(!url)throw Error('任务已变化，请刷新后重试。');
    const data=await api('/tasks','POST',{url,mode:a==='download-user'?'update':'download',...(a==='download-task'?{on_duplicate:'recheck'}:{})});
    $('task-dialog').close();
    return notifyQueued(data);
  }
  if(a==='plan-user'){if(planMutationBusy.has(user))throw Error('此计划正在保存，请稍后重试');const b=rows.get(user);showEdit('@'+user+' 的计划',`<label>什么时候更新<select id="edit-schedule">${scheduleOptions(b.schedule||settings.default_schedule)}</select></label><p class="muted small">按计划增量更新；历史补齐单独排队，已有文件自动跳过。</p>`,async()=>{if(planMutationBusy.has(user))throw Error('此计划正在保存，请稍后重试');const select=$('edit-schedule'),schedule=select.value;if(!b.schedule)return api('/tasks','POST',{url:'@'+user,schedule});const enabled=b.schedule==='once'||!!b.enabled;setPlanBusy(user,select,true);try{await api('/subscriptions/'+user,'PATCH',{schedule,enabled});b.schedule=schedule;b.enabled=enabled&&schedule!=='once';}finally{setPlanBusy(user,select,false);}});return;}
  if(a==='toggle-plan'){if(planMutationBusy.has(user))return;const b=rows.get(user);setPlanBusy(user,button,true);try{await api('/subscriptions/'+user,'PATCH',{schedule:b.schedule,enabled:!b.enabled});b.enabled=!b.enabled;await route();}finally{setPlanBusy(user,button,false);}return;}
  if(a==='delete-sub'){if(confirm('移除此计划？已保存的内容会保留。')){await api('/subscriptions/'+user,'DELETE');await route();}return;}
  if(a==='revoke-client'){if(confirm('撤销此连接凭据？')){await api('/clients/'+id,'DELETE');await route();}return;}
  if(a==='edit-post')return editPost(id);
  if(a==='edit-blogger'){const b=rows.get(user);return showEdit('编辑博主',`<label>显示名称<input id="edit-name" maxlength="100" value="${esc(b.display_name)}"></label><label>备注<textarea id="edit-note" maxlength="2000">${esc(b.note)}</textarea></label>`,()=>api('/bloggers/'+user,'PATCH',{display_name:$('edit-name').value,note:$('edit-note').value}));}
  if(typeof handleManagementAction==='function')return handleManagementAction(button);
}
const focusPreservingActions=new Set(['detail','add','edit-post','edit-blogger','task-select','delete-post','plan-user',
  'management-delete-blogger','feed-copy-toggle','feed-top','feed-view','post-actions','recheck-post','post-collections','manage-collections','open-queue','open-command','search-bookmarks','share']);
document.addEventListener('click',async event=>{
  if(event.target.closest('a.skip-link')&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
    event.preventDefault();$('main-content').focus({preventScroll:true});return;
  }
  const toggle=event.target.closest('[data-popup-toggle]');
  if(toggle)return togglePopup(toggle);
  const dismiss=event.target.closest('[data-popup-dismiss]');
  if(dismiss)return dismissPopup(true);
  const postLink=event.target.closest('[data-post-link]');
  if(postLink){
    if(event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
      event.preventDefault();
      if($('post-actions-dialog').open)$('post-actions-dialog').close();
      return navigate(isBookmarkScope()?'favorites':'archive',{post:postLink.dataset.postLink});
    }
    return;
  }
  const profileLink=event.target.closest('[data-profile-link]');
  if(profileLink&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
    event.preventDefault();return navigate('archive',{user:profileLink.dataset.profileLink});
  }
  const feedTab=event.target.closest('[data-archive-view]');
  if(feedTab&&archiveViews.includes(feedTab.dataset.archiveView)&&feedTab.dataset.archiveView!==state.view){
    const values={...feedRouteValues(),kind:''};
    const fromSheet=Boolean(feedTab.closest?.('#filter-sheet'));
    const load=()=>navigate(feedTab.dataset.archiveView,{...values,...feedMediaFilters(values,feedMediaKind({...values,view:feedTab.dataset.archiveView}))});
    if(!fromSheet)return load();
    const result=keepMobileFilters(load);
    if(mobileFilters?.kind==='feed'){cancelFilterDraft();openFilterDraft();}
    return result;
  }
  const nav=event.target.closest('[data-nav]'),setting=event.target.closest('[data-settings]'),kind=event.target.closest('[data-kind]'),close=event.target.closest('[data-close]'),button=event.target.closest('[data-action]');
  if(nav){
    const fromMenu=Boolean(nav.closest('#mobile-nav-menu'));
    const destination=nav.dataset.nav;
    const rendered=await (destination==='settings'?openSettingsView():destination==='exports'?openExportsView():navigate(destination));
    if(fromMenu&&rendered){
      const target=destination==='settings'?$('settings-search')??$('main-content'):$('main-content');
      target.focus({preventScroll:true});
    }
    return rendered;
  }
  if(setting){
    const fromCategory=Boolean(setting.closest('.settings-nav'));
    const rendered=await openSettingsView({group:setting.dataset.settings});
    if(fromCategory&&rendered){
      const category=document.querySelector('.settings-nav [aria-current="page"]');
      if(category?.getClientRects().length)category.focus({preventScroll:true});
      else document.querySelector('.settings-heading h2')?.focus({preventScroll:true});
    }
    return rendered;
  }
  if(kind){const values={...feedRouteValues(),kind:kind.dataset.kind};return navigate(state.view,{...values,...feedMediaFilters(values,feedMediaKind(values))});}
  if(close){$(close.dataset.close).close();return;}if(!button)return;
  if(button.dataset.action!=='post-collections'&&$('post-actions-dialog').open&&$('post-actions-dialog').contains(button))$('post-actions-dialog').close();
  const lock=!focusPreservingActions.has(button.dataset.action);
  if(lock)button.disabled=true;
  try{await action(button);}catch(error){handleError(error);}finally{if(button.dataset.action==='task-bulk'&&state.view==='tasks')updateTaskControls();else if(lock)button.disabled=false;}
});
document.addEventListener('input',event=>{if(event.target.id==='task-search'){taskQuery=event.target.value;taskSelectionReady=false;++renderSequence;routeController?.abort();updateTaskControls();clearTimeout(taskSearchTimer);taskSearchTimer=setTimeout(()=>keepMobileFilters(()=>navigate('tasks')),200);}});
document.addEventListener('change',async event=>{if(['plan-featured','plan-order'].includes(event.target.id))return navigate('subscriptions',{featured:$('plan-featured').checked?1:0,plan_order:$('plan-order').value});if(!event.target.matches('[data-plan]'))return;const select=event.target,user=select.dataset.plan,b=rows.get(user);if(planMutationBusy.has(user)){select.value=b.schedule;return;}const schedule=select.value,enabled=b.schedule==='once'||!!b.enabled;let saved=false;setPlanBusy(user,select,true);try{await api('/subscriptions/'+user,'PATCH',{schedule,enabled});saved=true;b.schedule=schedule;b.enabled=enabled&&schedule!=='once';toast('计划已保存');await route();}catch(error){if(!saved)select.value=b.schedule;handleError(error);}finally{setPlanBusy(user,select,false);}});
$('auth-form').onsubmit=async event=>{event.preventDefault();$('auth-submit').disabled=true;$('auth-error').textContent='';try{await api('/auth/'+(setupRequired?'setup':'login'),'POST',{password:$('password').value});authEvents?.postMessage('changed');await enter();}catch(error){$('auth-error').textContent=error.message;}finally{$('auth-submit').disabled=false;}};
$('intake-form').onsubmit=async event=>{event.preventDefault();const b=event.submitter;b.disabled=true;try{const post=/\/status\/\d+/.test($('intake-url').value);const data=await api('/tasks','POST',{url:$('intake-url').value,mode:post?'download':'subscribe',schedule:post?'once':$('intake-schedule').value,...(post?{on_duplicate:'reuse'}:{})});$('add-dialog').close();notifyQueued(data);}catch(error){handleError(error);}finally{b.disabled=false;}};
$('intake-url').oninput=updateIntake;
$('edit-form').onsubmit=async event=>{event.preventDefault();const b=event.submitter;b.disabled=true;try{await editSave();$('edit-dialog').close();toast('已保存');await route();await overview();}catch(error){handleError(error);}finally{b.disabled=false;}};
$('clear-filters').onclick=()=>navigate(state.view,{user:state.user,tab:state.tab,order:state.order});
$('mobile-more').onclick=()=>{
  dismissPopup();window.xarchiveQueue?.closeDrawer?.(false);
  $('mobile-nav-menu').showModal();
  $('mobile-more').setAttribute('aria-expanded','true');
};
$('mobile-nav-menu').onclose=()=>{
  if(!$('mobile-nav-menu').open)$('mobile-more').setAttribute('aria-expanded','false');
};
$('mobile-nav-menu').addEventListener?.('click',event=>{if(event.target===$('mobile-nav-menu'))$('mobile-nav-menu').close();});
$('feed-page-form').onsubmit=event=>{
  event.preventDefault();
  const page=Number($('feed-page-input').value);
  if(!Number.isSafeInteger(page)||page<1||page>Math.ceil(total/FEED_PAGE_SIZE))return;
  return navigate(state.view,{...feedRouteValues(),offset:(page-1)*FEED_PAGE_SIZE});
};
$('delete-post-form').onsubmit=submitDeletePost;
$('delete-post-dialog').addEventListener?.('cancel',event=>{if(postWrites.has(deletePostId))event.preventDefault();});
function shuffleFeed(){feedSeed=Math.random().toString(36).slice(2);feedSnapshot=0;return keepMobileFilters(()=>navigate(state.view,{...feedRouteValues(),offset:0}));}
$('shuffle-feed').onclick=shuffleFeed;
$('feed-order').onchange=()=>{feedSnapshot=0;return keepMobileFilters(()=>navigate(state.view,{...feedRouteValues(),order:$('feed-order').value}));};
function refreshCurrent(){
  dismissPopup(true);
  const loading=archiveView(state.view)&&!state.post&&state.tab!=='downloads'?shuffleFeed():route().catch(handleError);
  overview().catch(()=>{});
  return loading;
}
$('refresh').onclick=refreshCurrent;
async function logout(){try{await api('/auth/logout','POST');showAuth(false);authEvents?.postMessage('changed');}catch(error){handleError(error);}}
$('logout').onclick=logout;
function turnPage(direction){
  const feed=archiveView(state.view)||Boolean(state.user&&!state.post);
  const size=feed?FEED_PAGE_SIZE:state.view==='tasks'?50:30;
  const params=feed?feedRouteValues():state.view==='bloggers'||state.view==='subscriptions'
    ?{featured:state.featured?'1':'',plan_order:state.view==='subscriptions'?state.plan_order:''}
    :{};
  const pageRows=directoryOwner===state?rows:undefined;
  return navigate(state.view,{...params,offset:Math.max(0,state.offset+direction*size)},pageRows);
}
$('previous').onclick=()=>turnPage(-1);
$('next').onclick=()=>turnPage(1);
if('scrollRestoration' in history)history.scrollRestoration='manual';
window.addEventListener('popstate',()=>{
  if(authScreenActive)return;
  captureReturnEntry();
  return route(undefined,returnEntries.get(history.state?.xaEntry)).catch(handleError);
});
const authEvents=typeof BroadcastChannel==='function'?new BroadcastChannel('xarchive-auth'):null;
function reloadAuth(){
  showAuth(false);
  return api('/auth').then(auth=>auth.logged_in?enter():showAuth(auth.setup_required)).catch(handleError);
}
if(authEvents)authEvents.onmessage=event=>{if(event.data==='changed')reloadAuth();};
window.addEventListener('pageshow',event=>{if(event.persisted)reloadAuth();});
window.addEventListener('scroll',updateFeedTop,{passive:true});
$('main-content').addEventListener?.('scroll',updateFeedTop,{passive:true});
window.addEventListener('resize',updateFeedTop);

const mobileViewport=window.matchMedia?.('(max-width: 768px)');
let mobileFilters, mobileFilterKind='', mobileArchiveTabs=false, keepingMobileFilters=false;
function keepMobileFilters(load){
  // Only the synchronous start of a filter-triggered route may keep the Sheet open.
  const previous=keepingMobileFilters;
  keepingMobileFilters=Boolean(mobileFilters);
  try{return load();}finally{keepingMobileFilters=previous;}
}
function updateMobileFilters(kind,showTabs=mobileArchiveTabs){
  mobileFilterKind=kind;mobileArchiveTabs=showTabs;
  const trigger=$('mobile-filter-trigger');
  trigger.hidden=!kind;
  let count=0;
  if(kind==='feed')count=[state.kind,state.author,state.order!==defaultViewOrder(state.view,state.user),
    state.tag||state.tags,state.date_from||state.date_to,
    state.has_note,state.orientation,state.min_duration||state.max_duration,state.min_size,state.collection_id,state.include_replies].filter(Boolean).length;
  if(kind==='tasks')count=Number(taskFilter!=='all')+Number(Boolean(taskQuery.trim()));
  if(['bloggers','subscriptions'].includes(kind)&&typeof managementFilters!=='undefined'){
    const {q,sort,health}=managementFilters[kind];
    count=[q.trim(),(kind==='subscriptions'?managementSort(kind):sort)&&
      (kind==='subscriptions'?managementSort(kind):sort)!=='featured',health!=='all',state.featured].filter(Boolean).length;
  }
  const badge=$('mobile-filter-count');
  badge.hidden=!count;badge.textContent=count;
  trigger.setAttribute('aria-label',count?`筛选，已启用 ${count} 组`:'筛选');
}
function restoreMobileControl(active){
  if(!active?.moved)return;
  for(const {control,placeholder} of active.moved)if(placeholder.isConnected)placeholder.replaceWith(control);
  active.moved=undefined;
}
function placeManagementFilters(active){
  const selector=active.kind==='tasks'?'.task-filter-toolbar':active.kind==='bloggers'?
    '.directory-toolbar .directory-tabs, .directory-toolbar .management-directory-fields':
    '.plan-toolbar .check-label, .plan-toolbar .management-directory-fields';
  active.moved=Array.from(document.querySelectorAll(selector),control=>{
    const placeholder=document.createComment('page filter controls');
    control.before(placeholder);
    $('sheet-controls').append(control);
    return {control,placeholder};
  });
  return active.moved.length>0;
}
function renderMobileAuthors(active,items=[]){
  if(mobileFilters!==active)return;
  const select=$('sheet-author'),list=new Map(items.filter(b=>/^[A-Za-z0-9_]{1,15}$/.test(b.user)).map(b=>[b.user,b.display_name||'@'+b.user]));
  if(state.author&&!list.has(state.author))list.set(state.author,'@'+state.author);
  select.replaceChildren(new Option('全部作者',''),...Array.from(list,([value,label])=>new Option(label,value)));
  select.value=state.author||'';
}
function openMobileFilters(){
  const dialog=$('filter-sheet'),kind=mobileFilterKind;
  if(!kind||dialog.open||document.querySelector('dialog[open]'))return;
  dismissPopup();
  window.xarchiveQueue?.closeDrawer?.(false);
  const active=mobileFilters={kind};
  const feed=kind==='feed';
  $('sheet-title').textContent=feed?'筛选与排序':kind==='tasks'?'筛选下载任务':kind==='bloggers'?'筛选博主':'筛选订阅';
  $('sheet-sections').hidden=!feed;
  if(feed){
    const authorRow=$('sheet-author-row');
    authorRow.hidden=Boolean(state.user);
    if(mobileArchiveTabs)$('sheet-sections').prepend($('archive-tabs'));
    $('sheet-controls').append($('advanced-filter-form'));
    openFilterDraft();
    if(!authorRow.hidden){
      $('sheet-author-query').value='';
      renderMobileAuthors(active);
      loadMobileAuthors(active);
    }
  }else if(!placeManagementFilters(active)){closeMobileFilters(false);return;}
  dialog.showModal();
  $('mobile-filter-trigger').setAttribute('aria-expanded','true');
  $('sheet-close').focus({preventScroll:true});
}
function closeMobileFilters(restoreFocus=true){
  const active=mobileFilters;
  if(!active)return;
  mobileFilters=undefined;
  clearTimeout(active.authorTimer);
  active.authorRequest?.abort();
  const dialog=$('filter-sheet');
  if(dialog.open)dialog.close();
  if(active.kind==='feed'){
    $('advanced-filters').append($('advanced-filter-form'));
    $('archive-filters').prepend($('archive-tabs'));
    cancelFilterDraft();
  }else restoreMobileControl(active);
  const trigger=$('mobile-filter-trigger');
  trigger.setAttribute('aria-expanded','false');
  if(restoreFocus&&!trigger.hidden)trigger.focus({preventScroll:true});
}
$('mobile-filter-trigger').onclick=openMobileFilters;
$('sheet-close').onclick=()=>closeMobileFilters();
$('filter-sheet').addEventListener?.('cancel',event=>{event.preventDefault();closeMobileFilters();});
$('filter-sheet').addEventListener?.('close',()=>{if(!$('filter-sheet').open)closeMobileFilters();});
let pointerOnBackdrop=false;
$('filter-sheet').addEventListener?.('pointerdown',event=>{pointerOnBackdrop=event.target===$('filter-sheet');});
$('filter-sheet').addEventListener?.('click',event=>{
  if(pointerOnBackdrop&&event.target===$('filter-sheet'))closeMobileFilters();
  pointerOnBackdrop=false;
});
function loadMobileAuthors(active,query=''){
  if(mobileFilters!==active)return;
  active.authorRequest?.abort();
  const controller=active.authorRequest=new AbortController(),status=$('sheet-author-status');
  status.hidden=true;
  const params=new URLSearchParams({q:query.replace(/^@/,''),limit:100});
  api('/bloggers?'+params,'GET',undefined,controller.signal).then(data=>{
    if(controller.signal.aborted||mobileFilters!==active)return;
    const items=data.items||[];
    renderMobileAuthors(active,items);
    status.textContent='没有找到匹配的作者。';status.hidden=!query||items.length>0;
  }).catch(()=>{
    if(controller.signal.aborted||mobileFilters!==active)return;
    status.textContent='暂时无法读取作者，可继续使用其他筛选。';status.hidden=false;
  });
}
$('sheet-author-query').oninput=event=>{
  const active=mobileFilters;
  if(active?.kind!=='feed'||event.isComposing)return;
  clearTimeout(active.authorTimer);active.authorRequest?.abort();
  const query=event.target.value.trim();
  active.authorTimer=setTimeout(()=>loadMobileAuthors(active,query),180);
};
$('sheet-author').onchange=event=>{
  const result=keepMobileFilters(()=>navigate(state.view,{...feedRouteValues(),author:event.target.value}));
  cancelFilterDraft();openFilterDraft();
  return result;
};
mobileViewport?.addEventListener?.('change',()=>{closeMobileFilters();dismissPopup();});
let openPopup;
function dismissPopup(restoreFocus=false){
  if(!openPopup)return;
  const {trigger,panel}=openPopup;openPopup=undefined;
  panel.hidden=true;
  trigger.setAttribute('aria-expanded','false');
  if(panel.id==='advanced-filters'){
    document.querySelector('[data-popup-dismiss="advanced-filters"].filter-shade').hidden=true;
    cancelFilterDraft();
  }
  if(restoreFocus)trigger.focus({preventScroll:true});
}
function togglePopup(trigger){
  if(trigger.dataset.popupToggle==='advanced-filters'&&mobileViewport?.matches)return openMobileFilters();
  window.xarchiveQueue?.closeDrawer?.(false);
  const panel=$(trigger.dataset.popupToggle),same=openPopup?.panel===panel;
  dismissPopup(same);
  if(same)return;
  openPopup={trigger,panel};
  panel.hidden=false;
  trigger.setAttribute('aria-expanded','true');
  if(panel.id==='advanced-filters'){
    document.querySelector('[data-popup-dismiss="advanced-filters"].filter-shade').hidden=false;
    openFilterDraft();
  }
  panel.querySelector('button,input,select')?.focus({preventScroll:true});
}
document.addEventListener('pointerdown',event=>{
  if(openPopup&&!openPopup.panel.contains(event.target)&&!openPopup.trigger.contains(event.target)&&
    !event.target.closest('[data-popup-dismiss], #post-actions-dialog[open]'))dismissPopup();
});

async function openSettingsTool(section,id){
  if(!await navigate('settings',{section}))return;
  const target=$(id);
  target?.scrollIntoView({block:'start'});
  target?.focus({preventScroll:true});
}
const commandShortcuts=[
  {label:'图片墙',icon:'grid',aliases:'媒体库 图片 网格 相册 画廊',run:()=>navigate('images')},
  {label:'视频',icon:'video',aliases:'仅视频 影片 播放',run:()=>navigate('videos')},
  {label:'打开下载队列',icon:'download',aliases:'队列 快速 任务',run:()=>action({dataset:{action:'open-queue'}})},
  {label:'导出当前视图',icon:'sparkle',aliases:'导出 当前结果 当前筛选',run:()=>exportCurrent()},
  {label:'搜索归档',icon:'search',aliases:'查找 全局搜索',run:()=>navigate('search')},
  {label:'资料库与存储',icon:'collection',aliases:'空间 统计 存储 硬盘 概览 容量 备份',run:()=>navigate('settings',{section:'about'})},
  {label:'订阅计划',icon:'calendar',aliases:'订阅 周期 排期 更新频率 定时',run:()=>navigate('subscriptions')},
  {label:'工作台 · 下载',icon:'download',aliases:'下载中心 任务 队列 失败 重试 进度',run:()=>{taskFilter='all';return navigate('tasks');}},
  {label:'精选博主',icon:'star',aliases:'星标 精选 作者 关注',run:()=>navigate('bloggers',{featured:1})},
  {label:'设置',icon:'settings',aliases:'设置 配置 登录',run:()=>openSettingsView()},
  {label:'导出',icon:'collection',aliases:'AI 分析 导出',run:()=>openExportsView()},
  {label:'长文与引用',icon:'collection',aliases:'长文 引用',run:()=>navigate('long_quote')},
  {label:'合集筛选',icon:'collection',aliases:'合集 收藏集',run:async()=>{
    if($('feed-toolbar').hidden&&!await navigate('archive'))return;
    if($('advanced-filters').hidden)togglePopup($('filter-trigger'));
    $('feed-collection').focus();
  }},
  {label:'下载代理',icon:'settings',aliases:'代理 网络 测速',run:()=>navigate('settings',{section:'updates'})},
  {label:'X 登录与 Cookie',icon:'settings',aliases:'cookie 凭证 登录态 账号',run:()=>navigate('settings',{section:'account'})},
  {label:'多账号 Cookie 池',icon:'users',aliases:'账号池 多账号 备用号 备用账号',run:()=>openSettingsTool('account','management-accounts')},
  {label:'媒体巡检与重复文件清理',icon:'collection',aliases:'巡检 去重 坏文件 重复文件 缺失媒体 资料库健康 只读巡检 缺失引用 未索引 孤儿',run:()=>openSettingsTool('about','management-maintenance')},
  {label:'数据库热备快照',icon:'collection',aliases:'快照 热备 数据库备份',run:()=>openSettingsTool('about','management-backups')},
  {label:'脚本与扩展',icon:'settings',aliases:'脚本 ScriptCat 脚本猫 连接 浏览器',run:()=>navigate('settings',{section:'connections'})},
  {label:'添加内容',icon:'plus',aliases:'新增 添加 保存 链接',run:showAdd},
  {label:'媒体库',icon:'home',aliases:'首页 归档 动态',run:()=>navigate('archive')},
  {label:'我的书签',icon:'bookmark',aliases:'书签 收藏',run:()=>navigate('favorites')},
  {label:'管理合集',icon:'collection',aliases:'新建合集 重命名合集 删除合集 收藏夹',run:()=>openCollections()},
  {label:'所有博主',icon:'users',aliases:'博主 作者 名录',run:()=>navigate('bloggers')},
  {label:'进阶筛选',icon:'filter',aliases:'过滤 筛选 作者 作者筛选 类型 状态 标签 日期 备注 排序 随机 换一批 视图切换 信息流 画廊墙 浏览方式 分页 无限滚动 横屏 竖屏 方形 时长 最小文件体积 文件大小 MB',run:async()=>{
    if($('feed-toolbar').hidden&&!await navigate('archive'))return;
    if($('advanced-filters').hidden)togglePopup($('filter-trigger'));
  }},
  {label:'刷新当前页',icon:'refresh',aliases:'刷新 重新加载',run:refreshCurrent},
  {label:'退出登录',icon:'logout',aliases:'退出 登出 注销',run:()=>{
    if($('mobile-more').getClientRects?.().length){
      $('mobile-more').click();$('mobile-nav-menu').querySelector('[data-action="logout"]')?.focus();
    }else{
      togglePopup($('rail-more'));$('logout').focus();
    }
  }}
];
const settingGroups=[
  ['accounts','账号与 X Cookie'],['capture','抓取策略与去重规则'],['schedule','订阅调度与限流保护'],
  ['ai','导出格式与分析端口'],['scriptcat','ScriptCat 脚本与内外网连接'],
  ['storage','存储空间与只读卷管理'],['appearance','界面偏好与快捷键']
];
function commandMatches(query){
  const management=window.XArchiveManagement;
  const index=management?.getSettingsIndex?.()??management?.getSettingsSearchIndex?.()??management?.settingsIndex;
  const entries=[...(Array.isArray(index)?index:[]),...settingGroups.map(([group,label])=>({group,label}))];
  const settingsLinks=entries.filter(entry=>entry.group&&entry.label).map(({group,field,label,keywords})=>({
    label,icon:'settings',aliases:keywords||'',run:()=>openSettingsView({group,query:field?label:undefined,field})
  }));
  return [...commandShortcuts,...settingsLinks].filter(entry=>`${entry.label} ${entry.aliases}`.toLowerCase().includes(query.toLowerCase()));
}
let commandPopular=null,commandReading,commandAuthors=[],commandChoices=[],commandCursor=-1,
  commandComposing=false,commandTimer,commandLookup,commandStatus='',commandPreviousFocus;
function recentBloggers(){
  try{const items=JSON.parse(preference('recentBloggers')||'[]');return Array.isArray(items)?items.filter(b=>b&&typeof b.user==='string').slice(0,6):[];}
  catch{return [];}
}
function rememberBlogger(user,display_name){
  const recent=recentBloggers(),existing=recent.find(b=>b.user.toLowerCase()===user.toLowerCase());
  savePreference('recentBloggers',JSON.stringify([{user,display_name:display_name||existing?.display_name||user},
    ...recent.filter(b=>b.user.toLowerCase()!==user.toLowerCase())].slice(0,6)));
}
function commandAuthorActions(items){
  return items.filter(b=>b&&/^[A-Za-z0-9_]{1,15}$/.test(b.user)).map(b=>({
    label:b.display_name||'@'+b.user,detail:b.display_name?'@'+b.user:'',icon:'users',
    run:()=>{rememberBlogger(b.user,b.display_name);return navigate('archive',{user:b.user});}
  }));
}
function commandTagActions(items){
  // A tag suggestion replaces the standalone search intent, not a library query.
  const clearQuery=state.view==='search';
  return items.filter(item=>typeof item.tag==='string').map(({tag})=>({
    label:'#'+tag,detail:'私人标签',icon:'filter',run:()=>changePrivateTag(tag,false,{clearQuery})
  }));
}
function renderSearchPage(show){
  const page=$('search-page'),controls=$('command-content'),dialog=$('command-dialog');
  page.hidden=!show;
  if(show){
    if(controls.parentElement!==page){
      if(dialog.open)closeCommand();
      page.append(controls);
    }
    $('command-scope').value='archive';
    if($('command-scope').options){
      $('command-scope').options[1].hidden=true;$('command-scope').options[2].hidden=true;
    }
    $('search').setAttribute('aria-expanded','true');
    $('search').value=state.q||'';
    updateCommandQuery();
  }else if(controls.parentElement===page){
    clearTimeout(commandTimer);commandLookup?.abort();
    dialog.append(controls);
    $('search').setAttribute('aria-expanded','false');
  }
}
function commandVisible(){return $('command-dialog').open||state.view==='search';}
function submitCommandSearch(query){
  const scope=$('command-scope').value;
  const user=scope==='blogger'||scope==='favorites'&&isBookmarkScope()?state.user:'';
  feedSnapshot=0;
  if(state.view==='search')return navigate('search',{q:query,order:'timeline'});
  return navigate(scope==='favorites'?'favorites':'archive',{q:query,order:'timeline',user,tab:scope==='favorites'&&user?'bookmarks':''});
}
function renderCommandResults(){
  const results=$('command-results'),query=$('search').value.trim(),search={
    label:'搜索「'+query+'」',detail:$('command-scope').selectedOptions?.[0]?.textContent||'搜索归档',
    icon:'search',run:()=>submitCommandSearch(query)
  };
  let groups;
  if(!query)groups=[
    ['最近访问的博主',commandAuthorActions(recentBloggers())],
    ['精选博主',commandAuthorActions(overviewData.featured_bloggers||[])],
    ['热门标签',commandTagActions(commandPopular||[])],['快捷功能',commandShortcuts.slice(5,10)]
  ];
  else if(query.startsWith('@'))groups=[['博主',commandAuthors],['搜索',[search]]];
  else if(query.startsWith('#'))groups=[
    ['私人标签',commandTagActions((commandPopular||[]).filter(({tag})=>typeof tag==='string'&&tag.toLowerCase().includes(query.slice(1).trim().toLowerCase())))],
    ['搜索正文',[search]]
  ];
  else groups=[['搜索',[search]],['快捷功能',commandMatches(query)]];
  commandChoices=[];
  const html=groups.map(([title,entries])=>entries.length?`<div class="command-group" role="group" aria-label="${title}"><div class="command-group-title" aria-hidden="true">${title}</div>
    ${entries.map(entry=>{
      const index=commandChoices.push(entry)-1;
      return `<button type="button" id="command-option-${index}" class="command-option" role="option" aria-selected="false" tabindex="-1" data-command-index="${index}">${icon(entry.icon)}<span>${esc(entry.label)}</span>${entry.detail?`<small>${esc(entry.detail)}</small>`:''}</button>`;
    }).join('')}</div>`:'').join('');
  if(results.dataset.markup!==html){
    results.dataset.markup=html;results.innerHTML=html;setCommandCursor(-1);
  }
  $('command-status').textContent=commandStatus||`${commandChoices.length} 项建议`;
  $('command-lookup-note').textContent=commandStatus;
  $('command-lookup-note').hidden=!commandStatus;
}
function setCommandCursor(index,scroll=false){
  commandCursor=index;
  const option=index<0?null:$('command-option-'+index);
  $('command-results').querySelectorAll('[data-command-index]').forEach(button=>button.setAttribute('aria-selected',String(button===option)));
  if(!option){$('search').removeAttribute?.('aria-activedescendant');return;}
  $('search').setAttribute('aria-activedescendant',option.id);
  if(scroll)option.scrollIntoView?.({block:'nearest'});
}
function ensureCommandTags(){
  if(commandReading||commandPopular)return;
  const reading=commandReading=api('/tags?limit=12');
  reading.then(data=>{if(commandReading===reading)commandPopular=data.items||[];}).catch(()=>{})
    .finally(()=>{
      if(commandReading!==reading)return;
      commandReading=undefined;
      if(commandVisible()&&!commandComposing)renderCommandResults();
    });
}
function updateCommandQuery(){
  clearTimeout(commandTimer);commandLookup?.abort();
  commandAuthors=[];commandStatus='';
  const query=$('search').value.trim(),author=query.startsWith('@');
  if(author){
    const controller=commandLookup=new AbortController();
    commandStatus='正在查找博主…';
    commandTimer=setTimeout(async()=>{
      try{
        const params=new URLSearchParams({q:query.slice(1).trim(),limit:6});
        const data=await api('/bloggers?'+params,'GET',undefined,controller.signal);
        if(controller.signal.aborted)return;
        commandAuthors=commandAuthorActions(data.items||[]);
        commandStatus=commandAuthors.length?'':'没有匹配的博主';
      }catch(error){if(!controller.signal.aborted)commandStatus='暂时无法读取博主，仍可搜索归档。';}
      if(!controller.signal.aborted)renderCommandResults();
    },180);
  }else if(!query||query.startsWith('#'))ensureCommandTags();
  renderCommandResults();
}
function openCommand(initialScope){
  const dialog=$('command-dialog');
  if($('shell').hidden||dialog.open||document.querySelector('dialog[open]'))return;
  if(state.view==='search'){$('search').focus({preventScroll:true});$('search').select();return;}
  commandPreviousFocus=document.activeElement;
  dismissPopup();
  const scope=$('command-scope');
  const options=scope.options;
  if(options){options[1].hidden=!isBookmarkScope();options[2].hidden=!state.user||Boolean(state.post);}
  scope.value=initialScope==='favorites'&&isBookmarkScope()?'favorites':'archive';
  commandComposing=false;
  $('search').value=state.q||'';
  $('search').setAttribute('aria-expanded','true');
  setCommandCursor(-1);
  dialog.showModal();
  $('search').focus({preventScroll:true});
  $('search').select();
  updateCommandQuery();
}
function closeCommand(){
  clearTimeout(commandTimer);commandLookup?.abort();commandComposing=false;
  if($('command-dialog').open)$('command-dialog').close();
}
function runCommand(entry){
  if(!entry)return;
  closeCommand();
  try{return Promise.resolve(entry.run()).catch(handleError);}catch(error){handleError(error);}
}
$('command-trigger').onclick=openCommand;
$('command-close').onclick=closeCommand;
function commandClick(event){
  if(event.target===$('command-dialog')){closeCommand();return;}
  const item=event.target.closest('[data-command-index]');
  if(item)return runCommand(commandChoices[Number(item.dataset.commandIndex)]);
}
$('command-dialog').addEventListener?.('click',commandClick);
$('search-page').addEventListener?.('click',commandClick);
$('command-dialog').addEventListener?.('cancel',event=>{event.preventDefault();if(!commandComposing)closeCommand();});
$('command-dialog').addEventListener?.('close',()=>{
  if(state.view==='search'){commandPreviousFocus=undefined;return;}
  $('search').setAttribute('aria-expanded','false');
  if(!$('shell').hidden)(commandPreviousFocus?.isConnected&&commandPreviousFocus.getClientRects().length?commandPreviousFocus:
    [$('rail-command-trigger'),$('command-trigger'),$('rail-more'),$('mobile-more')].find(node=>node.getClientRects().length))?.focus({preventScroll:true});
  commandPreviousFocus=undefined;
});
$('search').oncompositionstart=()=>{commandComposing=true;clearTimeout(commandTimer);commandLookup?.abort();};
$('search').oncompositionend=()=>{commandComposing=false;if(commandVisible())updateCommandQuery();};
$('search').oninput=event=>{if(!commandComposing&&!event.isComposing)updateCommandQuery();};
$('command-scope').onchange=renderCommandResults;
$('search-form').onsubmit=event=>{
  event.preventDefault();
  if(commandComposing)return;
  return runCommand(commandChoices[commandCursor<0?0:commandCursor]);
};
document.addEventListener('keydown',event=>{
  if(event.defaultPrevented||event.isComposing||event.keyCode===229||commandComposing)return;
  const dialog=$('command-dialog');
  if((event.ctrlKey||event.metaKey)&&!event.altKey&&event.key.toLowerCase()==='k'){
    if($('shell').hidden)return;
    event.preventDefault();if(dialog.open)closeCommand();else openCommand();
  }else if(event.key==='Escape'&&openPopup&&!document.querySelector('dialog[open]')){
    event.preventDefault();dismissPopup(true);
  }else if(commandVisible()&&event.target===$('search')&&['ArrowUp','ArrowDown'].includes(event.key)&&commandChoices.length){
    event.preventDefault();
    const last=commandChoices.length-1;
    const index=event.key==='ArrowDown'?(commandCursor===last?0:commandCursor+1):(commandCursor<=0?last:commandCursor-1);
    setCommandCursor(index,true);
  }
});
$('feed-tag-search').oninput=renderFilterTags;
$('rail-command-trigger').onclick=openCommand;
$('feed-kind').onchange=()=>openFeedMediaFilters(true);
$('advanced-filter-form').addEventListener?.('change',event=>{
  if(mobileFilters?.kind==='feed'&&event.target.id!=='feed-tag-search'&&!event.target.closest('[data-feed-view]')){
    // Delegated change runs after the native select / tag handlers updated draft state.
    if(event.target.id!=='feed-order')applyFilterDraft(event,{live:true})?.catch(handleError);
  }
});
$('reset-filter-draft').onclick=()=>{
  resetFilterDraft();
  if(mobileFilters?.kind==='feed'){
    $('sheet-author').value='';
    applyFilterDraft({preventDefault(){}},{live:true,resetAuthor:true})?.catch(handleError);
  }
};
$('advanced-filter-form').onsubmit=async event=>{
  if(await applyFilterDraft(event)&&document.activeElement===document.body)$('filter-trigger').focus({preventScroll:true});
};

setInterval(async()=>{
  if($('shell').hidden||document.hidden)return;
  try{
    if(!window.xarchiveQueue)await overview().catch(()=>{});
    if(state.view==='tasks'){
      if(typeof pollTasksView==='function')await pollTasksView();
      else if(!document.querySelector('dialog[open], #content :focus-visible'))await route();
    }
  }catch{}
},5000);
(async()=>{try{const auth=await api('/auth');if(auth.logged_in)await enter();else showAuth(auth.setup_required);}catch(error){showAuth(false);$('auth-error').textContent=error.message;}})();
