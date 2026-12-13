'use strict';

const PROFILE_TABS={all:'全部说说',images:'图片',videos:'视频',bookmarks:'书签',downloads:'下载记录'};
const PROFILE_TASK_LIMIT=50;
const PROFILE_ACTIVE_TASKS=['queued','running','retry'];
const PROFILE_END_TASKS=['succeeded','failed','cancelled'];
const PROFILE_HISTORY_CHOICES={all:'全部分批下载',recent300:'最近 300 条含媒体帖子',skip:'跳过历史抓取'};
const profileMarkup=new WeakMap();
let profilePage;

function getProfileRoute(){
  const params=new URLSearchParams(location.search),view=params.get('view')||'archive';
  const user=params.get('user')?.replace(/^@/,'').toLowerCase();
  if(!user||params.get('post')||!['archive','blogger','profile','favorites'].includes(view))return null;
  const selected=params.get('tab'),selectedOrder=params.get('order'),offset=Number(params.get('offset'));
  const tab=Object.hasOwn(PROFILE_TABS,selected)?selected:view==='favorites'?'bookmarks':'all';
  return {user,tab,include_replies:params.get('include_replies')==='1',order:['random','timeline','oldest'].includes(selectedOrder)?selectedOrder:'timeline',
    offset:Number.isSafeInteger(offset)&&offset>=0?offset:0,task:tab==='downloads'?(params.get('task')||''):''};
}

function profileKind(tab){return tab==='images'?'image':tab==='videos'?'video':'';}
function profileIsBookmarks(){return getProfileRoute()?.tab==='bookmarks';}
function applyProfilePostParams(params){
  const profile=getProfileRoute();
  if(!profile)return params;
  params.set('user',profile.user);
  params.set('include_bloggers','false');
  params.set('order',profile.order);
  params.set('favorite',String(profile.tab==='bookmarks'));
  params.set('view','profile');
  if(profile.include_replies)params.set('include_replies','1');
  params.delete('post');
  params.delete('kind');
  const kind=profileKind(profile.tab);
  if(kind)params.set('kind',kind);
  return params;
}

function filterProfilePostMedia(post){
  const kind=profileKind(getProfileRoute()?.tab);
  if(!kind)return post;
  return {...post,rawMediaCount:post.rawMediaCount??post.media.length,media:post.media.filter(media=>media.kind===kind)};
}

function profileContentEmpty(){
  const profile=getProfileRoute();
  if(!profile)return '';
  const params=new URLSearchParams(location.search);
  if(['q','tag','tags','date_from','date_to'].some(key=>params.get(key))||['true','1'].includes(params.get('has_note')))
    return empty('没有匹配的帖子','清除内容筛选后，可以继续浏览当前博主。');
  return profile.tab==='bookmarks'?empty('该博主还没有书签','收藏这位博主的帖子后，书签会出现在这里。')
    :empty(`还没有${profile.tab==='all'?'收录帖子':PROFILE_TABS[profile.tab]}`,'收录的内容会在这里显示。');
}

function profileNavigate(page,tab,{task,offset,keepFilters=false}={}){
  const values={user:page.user};
  if(tab!=='all')values.tab=tab;
  if(offset)values.offset=offset;
  if(tab==='downloads'&&task)values.task=task;
  if(keepFilters&&tab!=='downloads'){
    const params=new URLSearchParams(location.search);
    const keys=['q','tag','tags','tags_mode','collection_id','order','has_note','date_from','date_to','min_size','orientation','include_replies'];
    if(tab!=='images')keys.push('min_duration','max_duration');
    for(const key of keys){
      if(params.get(key))values[key]=params.get(key);
    }
  }
  return navigate('archive',values);
}

function profileNumber(value){const number=Number(value);return Number.isFinite(number)?Math.max(0,number):0;}
function profileCount(value){return profileNumber(value).toLocaleString('zh-CN');}
function formatProfileBytes(bytes){
  let size=profileNumber(bytes),unit=0;
  const units=['B','KB','MB','GB','TB','PB'];
  while(size>=1024&&unit<units.length-1){size/=1024;unit++;}
  return `${size.toLocaleString('zh-CN',{maximumFractionDigits:unit?1:0})} ${units[unit]}`;
}

function profileDay(value){
  if(!value)return '';
  if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value.slice(5);
  const time=new Date(typeof value==='number'?value*1000:String(value).replace(' ','T'));
  if(!Number.isFinite(time.getTime()))return '';
  return `${String(time.getMonth()+1).padStart(2,'0')}-${String(time.getDate()).padStart(2,'0')}`;
}

function profileFullDay(value){
  const time=new Date(typeof value==='number'?value*1000:String(value).replace(' ','T'));
  if(!Number.isFinite(time.getTime()))return '';
  return `${time.getFullYear()}-${String(time.getMonth()+1).padStart(2,'0')}-${String(time.getDate()).padStart(2,'0')}`;
}

function profileSchedule(page){
  const plan=page.blogger?.schedule;
  const preferred=settings.default_schedule;
  return plan||(preferred&&preferred!=='once'?preferred:'quarterly');
}

function profilePlanOptions(page){
  const selected=profileSchedule(page);
  return Object.entries({...((selected==='daily')?{daily:'每天（旧计划）'}:{}),...cadence})
    .filter(([key])=>page.blogger?.schedule||key!=='once')
    .map(([key,label])=>`<option value="${esc(key)}"${key===selected?' selected':''}>${esc(label)}</option>`).join('');
}

function profileButton(action,label,classes='',extra=''){
  return `<button type="button" class="${classes}" data-action="profile-${action}"${extra}>${label}</button>`;
}

function profileBackLabel(){
  const context=typeof getReturnContext==='function'?getReturnContext():null;
  const label=String(context?.label||'博主').replace(/^←\s*/,'');
  return label.startsWith('返回')?label:`返回${label}`;
}
function updateProfilePageHead(page){
  const name=page.blogger?.display_name||'@'+page.user;
  const title=$('page-title');
  if(title)title.textContent=name;
  document.title=name+' · 拾存';
}
function profileCoverage(coverage){
  if(!coverage)return '';
  const legacy=coverage.legacy_archived||{},verified=coverage.verified_segments||[],pending=coverage.pending_segments||[];
  const day=value=>{
    const text=String(value??'').trim();
    if(!text)return '';
    const number=Number(text);
    if(/^\d{4}-\d{2}-\d{2}/.test(text)&&Number.isFinite(Date.parse(text.replace(' ','T'))))return text.slice(0,10);
    const time=new Date(number<1e12?number*1000:number);
    return Number.isFinite(time.getTime())?time.toISOString().slice(0,10):'';
  };
  const period=({earliest_at,latest_at})=>[day(earliest_at),day(latest_at)].filter(Boolean).join(' 至 ');
  const channel={profile:'人物档案',legacy:'旧抓取',timeline:'时间线'};
  const reason={traversal_complete:'已遍历至末尾',traversal_unverified:'未能验证已遍历至末尾',cancelled:'已取消'};
  const segmentRow=(segment,verified)=>{
    const {state,cursor,stop_reason}=segment;
    const complete=(verified||segment.last_success_at)&&!cursor&&(!state||['ok','complete','completed','succeeded'].includes(state));
    const partial=!complete&&(verified||segment.last_success_at||['partial','incomplete'].includes(state));
    const label=complete?'已完成':partial?'部分完成':'待补采';
    return `<li><strong class="profile-coverage-state" data-coverage-state="${complete?'complete':partial?'partial':'pending'}">${label}</strong>
      ${esc(channel[segment.channel]||segment.channel||'抓取记录')} · ${period(segment)||'未记录日期边界'}${stop_reason
        ?`<small class="profile-coverage-reason">${esc(Object.hasOwn(reason,stop_reason)?reason[stop_reason]:stop_reason)}</small>`:''}</li>`;
  };
  const archivedPeriod=period(legacy);
  return `<section class="profile-coverage" aria-label="收录覆盖">
    <div><h2>旧收录</h2><p>${profileCount(legacy.post_count)} 条${archivedPeriod?' · '+archivedPeriod:''}</p><small>已保存的旧记录，不代表已验证覆盖。</small></div>
    <div><h2>已验证覆盖</h2>${verified.length?`<ul>${verified.map(segment=>segmentRow(segment,true)).join('')}</ul>`:'<p>尚无已验证区段</p>'}
      ${pending.length?`<small>${profileCount(pending.length)} 个区段待验证</small><ul>${pending.map(segment=>segmentRow(segment,false)).join('')}</ul>`:''}</div></section>`;
}

function profileHeader(page){
  const {user,blogger:b,bloggerError}=page;
  const handle=`@${user}`, name=b?.display_name||handle;
  const plan=b?.schedule, repeat=Boolean(plan&&plan!=='once'),enabled=repeat&&Boolean(Number(b.enabled));
  const next=enabled&&profileDay(b.next_run), success=plan&&profileDay(b.last_success_at);
  const planLabel=[repeat?(enabled?'已启用':'已暂停'):plan==='once'?'仅一次':'未订阅',next&&`下次 ${next}`,success&&`最近成功 ${success}`].filter(Boolean).join(' · ');
  const stats=b?`<div class="profile-facts"><dl class="profile-metrics">
      <div><dt>帖子</dt><dd data-author-posts="${esc(user)}">${profileCount(b.post_count)}</dd></div>
      <div><dt>媒体</dt><dd data-author-media="${esc(user)}">${profileCount(b.media_count)}</dd></div>
      <div><dt>书签</dt><dd data-author-favorites="${esc(user)}">${profileCount(b.favorite_count)}</dd></div>
      <div><dt>已索引媒体大小</dt><dd>${formatProfileBytes(b.media_bytes)}</dd></div>
    </dl><p class="profile-through">内容收录到 <strong>${profileDay(b.last_post_at)||'—'}</strong><span class="sr-only">，按最新一篇已收录帖子的发布日期</span></p></div>`:'';
  const star=b?profileButton('feature',icon('star'),'icon-button profile-star',` aria-label="${b.featured?'取消博主星标':'给博主加星标'}" aria-pressed="${Boolean(b.featured)}"`):'';
  const note=b?`<div class="profile-note">${b.note?`<span class="profile-note-label">私人备注</span><p>${esc(b.note)}</p>`:''}${profileButton('note',b.note?'编辑备注':'添加备注','text-button')}</div>`:'';
  const aliases=(b?.handle_aliases||[]).map(handle=>String(handle).replace(/^@/,'')).filter(handle=>/^[A-Za-z0-9_]{1,15}$/.test(handle)&&handle.toLowerCase()!==user.toLowerCase());
  const menu=b?`<details class="profile-more"><summary class="icon-button" aria-label="更多博主操作">${icon('more')}</summary><div class="profile-menu">
      ${profileButton('edit','编辑资料')}${plan?profileButton('remove-plan','移除计划'):''}${profileButton('delete-blogger','删除博主','danger')}
    </div></details>`:'';
  const tools=bloggerError?`<p class="profile-message error" role="status">${esc(bloggerError)}</p>${profileButton('refresh','重新读取','quiet')}`
    :`<div class="profile-operations"><div class="profile-plan">
      <span class="profile-plan-state${enabled?' is-enabled':''}">${esc(planLabel)}</span>
      <select id="profile-schedule" aria-label="订阅更新频率">${profilePlanOptions(page)}</select>
      ${repeat?`<label class="profile-replies-option"><input id="profile-include-replies" type="checkbox"${Number(b?.include_replies)?' checked':''}>含博主评论回复</label>`:''}
      ${repeat?profileButton('toggle-plan',enabled?'暂停':'恢复','quiet'):b&&!plan?profileButton('subscribe','开启订阅','quiet'):''}
    </div></div>`;
  return `<div class="profile-banner" aria-hidden="true"></div>
    <div class="profile-identity">${avatar(user,b?.display_name)}
    ${bloggerError?'':`<div class="profile-actions">
      ${b?profileButton('update',`${icon('refresh')}立即更新`,'primary'):profileButton('subscribe',`${icon('download')}立即抓取并订阅`,'primary')}${menu}
    </div>`}<div class="profile-person">
    <div class="profile-title"><h2>${esc(name)}</h2>${star}</div>
    <p class="profile-byline">${name!==handle?`<span>${esc(handle)}</span>`:''}
    <a href="https://x.com/${esc(user)}" target="_blank" rel="noopener noreferrer">X 原主页 ${icon('external')}</a></p>
    ${!b&&!bloggerError?'<p class="profile-new">该博主尚未入库。</p>':''}
  </div></div>
    ${b?.bio?`<p class="profile-bio">${esc(b.bio)}</p>`:''}
    ${aliases.length?`<p class="profile-aliases muted">曾用名 ${aliases.map(handle=>'@'+esc(handle)).join('、')}</p>`:''}
    ${note}${stats}${profileCoverage(b?.coverage)}${tools}
    ${b?`<div class="profile-secondary-actions">${profileButton('backfill','补采覆盖','quiet')}${profileButton('replies','抓取评论回复','quiet')}${profileButton('export','导出该博主','quiet')}</div>`:''}`;
}

function profileTaskQuery(user,limit,offset,filter){
  const query=new URLSearchParams({q:`@${user}`,limit});
  if(offset!==undefined)query.set('offset',offset);
  if(filter)query.set('filter',filter);
  return `/tasks?${query}`;
}

function profileOwnTasks(data,user){return (data?.items||[]).filter(task=>task.user===user);}
function profileNotice(page){
  if(page.statusError)return `<p class="profile-message error">下载状态暂时不可用。${profileButton('refresh-tasks','重试','text-button')}</p>`;
  const recheck=profileNumber(page.blogger?.suspend_check_at);
  if(recheck>Date.now()/1000)
    return `<div class="profile-message is-warning" data-profile-suspended><span>已封号暂停 · 预计 ${esc(profileFullDay(recheck))} 复查（15 天周期）</span>${profileButton('update','立即复查','text-button')}</div>`;
  const data=page.taskStatus,items=profileOwnTasks(data,page.user);
  const pending=Math.max(profileNumber(data?.counts?.confirmation),items.filter(item=>item.status==='awaiting_confirmation').length);
  const active=items.filter(item=>PROFILE_ACTIVE_TASKS.includes(item.status));
  const running=active.filter(item=>item.status==='running').length;
  const cooldown=Math.max(profileNumber(data?.cooldown_until),...active.map(item=>profileNumber(item.cooldown_until)));
  const queued=active.filter(item=>item.status==='queued').length,retry=active.filter(item=>item.status==='retry').length;
  const activeCount=profileNumber(data?.counts?.active);
  if(pending)return `<div class="profile-message is-warning"><span>有 ${profileCount(pending)} 项历史抓取待确认</span>${profileButton('range','选择范围','text-button')}</div>`;
  if(running||(!active.length&&page.blogger?.active_status==='running'))
    return `<p class="profile-message is-active">${profileCount(running||1)} 项任务正在下载</p>`;
  if((active.length||activeCount)&&cooldown>Date.now()/1000)
    return `<p class="profile-message is-warning">限流冷却中 · ${esc(date(cooldown))} 后再尝试</p>`;
  if(queued||retry||activeCount)return `<p class="profile-message is-active">${queued?`${profileCount(queued)} 项任务排队中`:retry?`${profileCount(retry)} 项任务等待重试`:`${profileCount(activeCount)} 项进行中任务`}</p>`;
  const finished=item=>profileNumber(item.finished||item.created);
  const failed=items.find(item=>item.status==='failed'&&!items.some(later=>later.status==='succeeded'&&
    (later.post_id?later.post_id===item.post_id:!item.post_id&&later.task_kind===item.task_kind)&&finished(later)>=finished(item)));
  if(failed)return `<div class="profile-message is-warning"><span>${profileTaskName(failed)}失败</span>${profileButton('task-history','查看记录','text-button',` data-id="${esc(failed.id)}"`)}</div>`;
  return '';
}

function profileTaskName(task){
  return task.post_id?'单条帖子':task.task_kind==='profile_backfill'?'补采覆盖':
    task.task_kind==='history'?'历史补齐':task.task_kind==='incremental'?'增量更新':'博主抓取';
}

function profileTaskBadge(task){
  return `<span class="badge ${esc(task.status)}">${esc(window.xarchiveQueue?.taskView?.(task)?.statusLabel||statuses[task.status]||'未知状态')}</span>`;
}
function profileTaskActions(task){
  if(window.xarchiveQueue?.taskView)return window.xarchiveQueue.taskView(task).actions;
  const pending=task.status==='awaiting_confirmation';
  return {can_confirm:pending,can_retry:['failed','cancelled','retry'].includes(task.status)&&task.history_choice!=='skip',
    can_cancel:pending||PROFILE_ACTIVE_TASKS.includes(task.status),can_delete:PROFILE_END_TASKS.includes(task.status),can_check_again:false};
}

function profileTaskProgress(task){
  const view=window.xarchiveQueue?.taskView?.(task);
  if(task.status!=='running')return view?.progressSummary?`<p class="profile-task-result">${esc(view.progressSummary)}</p>`:'';
  if(view){
    const {max,completed,percent}=view.progress||{};
    return `<div class="profile-progress"><progress max="${Number(max)>0?Number(max):100}"${Number(max)>0?` value="${Number(completed)||0}"`:''} aria-label="帖子下载进度"></progress>
      <span>${esc(view.progressSummary||'正在下载')}${Number.isFinite(percent)?` · ${percent}%`:''}</span></div>`;
  }
  const scanned=profileNumber(task.scanned_posts),media=profileNumber(task.media_posts),processed=profileNumber(task.progress);
  const target=task.post_id?1:task.history_choice==='recent300'?(task.media_complete?Math.min(media,300):300)
    :task.media_complete?(task.crawl_mode==='media'?media:scanned):0;
  const label=`已读取 ${profileCount(scanned)} 条，已处理 ${profileCount(processed)} 条`;
  const result=target?Math.min(100,Math.floor(processed/target*100)):null;
  return `<div class="profile-progress"><progress max="100"${result===null?'':` value="${result}"`} aria-label="帖子下载进度"></progress>
    <span>${esc(label)}${result===null?'':` · ${result}%`}</span></div>`;
}

function profileTaskResult(task){
  const view=window.xarchiveQueue?.taskView?.(task);
  if(typeof view?.result==='string'&&view.result)return view.result;
  if(typeof view?.waitReason==='string'&&view.waitReason)return view.waitReason;
  if(task.status==='awaiting_confirmation')return `已发现${task.media_complete?'':'至少'} ${profileCount(task.media_posts)} 条含媒体帖子，请选择历史抓取范围。`;
  if(task.error)return task.error;
  if(task.status==='succeeded')return `本次新增 ${profileCount(task.new_posts)} 篇帖子、${profileCount(task.new_media)} 份媒体。`;
  if(task.status==='retry')return task.next_run?`将于 ${date(task.next_run)} 再试。`:'等待自动重试。';
  if(task.status==='cancelled')return task.history_choice==='skip'?'已跳过历史抓取，订阅计划保留。':'任务已取消，归档内容保留。';
  if(task.status==='failed')return '本次抓取未完成。';
  return '';
}

function profileTaskList(page){
  if(page.listError)return empty('无法读取下载记录',page.listError)+profileButton('refresh-tasks','重试','quiet');
  const items=profileOwnTasks(page.taskList,page.user),count=profileNumber(page.taskList?.total);
  const cards=items.map(task=>{
    const id=esc(task.id),target=String(task.id)===page.task;
    const detail=profileButton('task-detail',profileTaskActions(task).can_confirm?'选择范围':'详情','quiet',` data-id="${id}"`);
    const result=profileTaskResult(task);
    return `<article class="profile-task${target?' is-target':''}" data-profile-task-row="${id}">
      <div class="profile-task-summary"><h3>${profileTaskName(task)}</h3>${profileTaskBadge(task)}<span>${esc(date(task.created))}</span></div>
      <div class="profile-task-action">${detail}</div>${profileTaskProgress(task)}
      ${result?`<p class="profile-task-result${task.status==='failed'?' error':''}">${esc(result)}</p>`:''}</article>`;
  }).join('');
  const maxPage=Math.max(1,Math.ceil(count/PROFILE_TASK_LIMIT));
  const pager=maxPage>1||page.offset?`<nav class="profile-pagination" aria-label="下载记录分页">
    ${profileButton('task-page','上一页','quiet',` data-offset="${Math.max(0,page.offset-PROFILE_TASK_LIMIT)}"${!page.offset?' disabled':''}`)}
    <span>第 ${Math.floor(page.offset/PROFILE_TASK_LIMIT)+1} / ${maxPage} 页 · 共 ${profileCount(count)} 项</span>
    ${profileButton('task-page','下一页','quiet',` data-offset="${page.offset+PROFILE_TASK_LIMIT}"${page.offset+PROFILE_TASK_LIMIT>=count?' disabled':''}`)}
  </nav>`:'';
  return cards||count||page.offset?`<div class="profile-task-list">${cards||empty('这一页没有记录','可以返回上一页。')}</div>${pager}`
    :empty('还没有下载记录','这个博主的抓取、更新和单帖下载任务都会显示在这里。');
}

function profileTaskDetail(task){
  const id=esc(task.id),attrs=` data-id="${id}"`,actions=profileTaskActions(task),pending=actions.can_confirm;
  const choices=pending?Object.entries(PROFILE_HISTORY_CHOICES).map(([choice,label])=>
    profileButton('task-confirm',label,choice==='all'?'primary':'quiet',`${attrs} data-choice="${choice}"`)).join(''):'';
  const result=profileTaskResult(task);
  return `<div class="profile-task-summary"><h3>${profileTaskName(task)}</h3>${profileTaskBadge(task)}${xLink(task.user,task.post_id)}</div>
    ${result?`<p${task.status==='failed'?' class="error"':''}>${esc(result)}</p>`:''}${profileTaskProgress(task)}
    <dl class="profile-task-facts"><dt>任务编号</dt><dd>${id}</dd><dt>添加时间</dt><dd>${esc(date(task.created))}</dd>
    ${task.started?`<dt>开始时间</dt><dd>${esc(date(task.started))}</dd>`:''}
    ${task.next_run&&task.status==='retry'?`<dt>下次重试</dt><dd>${esc(date(task.next_run))}</dd>`:''}
    ${task.post_id?`<dt>帖子 ID</dt><dd>${esc(task.post_id)}</dd>`:''}</dl>
    <div class="profile-dialog-actions">${choices}${actions.can_retry?profileButton('task-retry','重试','quiet',attrs):''}
    ${actions.can_cancel?profileButton('task-cancel','取消任务','quiet',attrs):''}
    ${actions.can_check_again&&task.url?profileButton('task-check','再检查一次','quiet',attrs):''}
    ${actions.can_delete?profileButton('task-delete','删除记录','danger-button',attrs):''}</div>`;
}

function profileDialogs(user){
  return `<dialog id="profile-task-dialog" class="profile-dialog" aria-labelledby="profile-task-title">
    <div class="dialog-heading"><h2 id="profile-task-title">下载任务详情</h2><button type="button" class="icon-button" data-close="profile-task-dialog" aria-label="关闭任务详情" autofocus>${icon('close')}</button></div>
    <div id="profile-task-detail"></div><p id="profile-task-error" class="error" role="alert" hidden></p>
  </dialog><dialog id="profile-delete-dialog" class="profile-dialog" aria-labelledby="profile-delete-title">
    <div class="dialog-heading"><h2 id="profile-delete-title">删除 @${esc(user)}？</h2></div>
    <p>将移除此博主的订阅与归档记录，并取消相关未完成任务。此操作无法撤销。只读旧媒体始终保留。</p>
    <label class="profile-delete-option"><input id="profile-delete-files" type="checkbox">同时删除新下载文件</label>
    <p id="profile-delete-error" class="error" role="alert" hidden></p>
    <div class="profile-dialog-actions"><button type="button" data-close="profile-delete-dialog" autofocus>保留博主</button>
      ${profileButton('delete-confirm','确认删除','danger-button')}</div>
  </dialog>`;
}

function profileIsCurrent(page){return profilePage===page&&page.sequence===renderSequence&&!page.signal?.aborted;}

async function profileReadBlogger(page){
  const data=await api(`/bloggers?${new URLSearchParams({user:page.user,limit:1})}`,'GET',undefined,page.signal);
  return (Array.isArray(data)?data:data.items||[]).find(item=>item.user===page.user)||null;
}

async function renderBloggerProfile(sequence=renderSequence,signal){
  const current=getProfileRoute();
  if(!current)return '';
  if(!/^[a-z0-9_]{1,15}$/.test(current.user))return empty('X 博主账号无效','请检查链接中的账号名称。');
  const page=profilePage={...current,sequence,signal},downloads=page.tab==='downloads';
  const capture=(promise,onSuccess,onError)=>promise.then(onSuccess,error=>{if(error.name!=='AbortError')onError(error.message);});
  await Promise.all([
    capture(profileReadBlogger(page),blogger=>{page.blogger=blogger;},message=>{page.bloggerError=message||'博主资料暂时无法读取。';}),
    capture(api(profileTaskQuery(page.user,10),'GET',undefined,signal),data=>{page.taskStatus=data;},()=>{page.statusError=true;}),
    downloads?capture(api(profileTaskQuery(page.user,PROFILE_TASK_LIMIT,page.offset),'GET',undefined,signal),data=>{page.taskList=data;},message=>{page.listError=message||'请重试。';})
      :capture(renderArchive(sequence,signal),html=>{page.feed=html;},message=>{page.feedError=message||'请重试。';}),
  ]);
  if(!profileIsCurrent(page))return '';
  if(!downloads&&page.blogger)rows.set(page.user,page.blogger);
  const tabs=Object.entries(PROFILE_TABS).map(([tab,label])=>profileButton('tab',label,'profile-tab',
    ` data-tab="${tab}"${tab===page.tab?' aria-current="page"':''}`)).join('');
  return `<section class="profile-page" aria-label="@${esc(page.user)} 博主主页">
    <div id="profile-hero" class="profile-hero">${profileHeader(page)}</div>
    <div id="profile-status" class="profile-status" aria-live="polite">${profileNotice(page)}</div>
    <div id="profile-tab-bar" class="x-tab-bar"><nav class="profile-tabs" aria-label="博主内容">${tabs}</nav></div>
    ${downloads?`<section id="profile-task-list" class="profile-body" aria-label="下载记录" tabindex="-1">${profileTaskList(page)}</section>`
      :`<div id="profile-feed-controls"></div><div class="profile-body">${page.feedError?empty(page.tab==='videos'?'无法读取视频':'无法读取帖子',page.feedError)+profileButton('refresh','重试','quiet'):page.feed||''}</div>`}
    ${profileDialogs(page.user)}
  </section>`;
}

function profilePatchElement(id,html){
  const node=$(id);
  if(!node||profileMarkup.get(node)===html)return false;
  profileMarkup.set(node,html);
  if(node.innerHTML===html)return false;
  node.innerHTML=html;
  return true;
}

function profileBindPlan(page){
  const select=$('profile-schedule');
  if(!select||!page.blogger?.schedule)return;
  select.onchange=async()=>{
    const oldSchedule=page.blogger.schedule,schedule=select.value;
    if(oldSchedule===schedule)return;
    const enabled=schedule!=='once'&&(oldSchedule==='once'||Boolean(Number(page.blogger.enabled)));
    try{await profileSavePlan(page,select,schedule,enabled);}
    catch(error){select.value=oldSchedule;handleError(error);}
  };
}

function profileBindReplies(page){
  const checkbox=$('profile-include-replies');
  if(!checkbox||!page.blogger?.schedule)return;
  checkbox.onchange=async()=>{
    const include_replies=checkbox.checked;
    try{
      await profileWritePlan(page,checkbox,async()=>{
        await api(`/subscriptions/${encodeURIComponent(page.user)}`,'PATCH',
          {schedule:profileSchedule(page),enabled:Boolean(Number(page.blogger.enabled)),include_replies});
        page.blogger.include_replies=include_replies;
        toast(include_replies?'已开启同步抓取博主评论回复':'已关闭同步抓取博主评论回复');
      });
    }catch(error){checkbox.checked=!include_replies;handleError(error);}
  };
}

async function profileRefreshHero(page){
  if(!profileIsCurrent(page))return;
  try{page.blogger=await profileReadBlogger(page);page.bloggerError='';}
  catch(error){if(error.name==='AbortError')return;}
  if(!profileIsCurrent(page))return;
  if(page.tab!=='downloads'&&page.blogger)rows.set(page.user,page.blogger);
  profilePatchElement('profile-hero',profileHeader(page));
  updateProfilePageHead(page);
  profileBindPlan(page);
  profileBindReplies(page);
}

async function profileRefreshTasks(page,force=false){
  if(!profileIsCurrent(page))return;
  const request=page.taskRequest=(page.taskRequest||0)+1,downloads=page.tab==='downloads';
  const [status,listing]=await Promise.allSettled([
    api(profileTaskQuery(page.user,10),'GET',undefined,page.signal),
    downloads?api(profileTaskQuery(page.user,PROFILE_TASK_LIMIT,page.offset),'GET',undefined,page.signal):null,
  ]);
  if(!profileIsCurrent(page)||request!==page.taskRequest||(!force&&page.taskBusy))return;
  if(status.status==='fulfilled'){page.taskStatus=status.value;page.statusError=false;}
  else page.statusError=true;
  const active=document.activeElement,statusNode=$('profile-status');
  if(force||!statusNode?.contains(active))profilePatchElement('profile-status',profileNotice(page));
  if(downloads){
    if(listing.status==='fulfilled'){page.taskList=listing.value;page.listError='';}
    else if(!page.taskList)page.listError=listing.reason?.message||'请重试。';
    const list=$('profile-task-list');
    const focused=list?.contains(active);
    if((force||!focused)&&profilePatchElement('profile-task-list',profileTaskList(page))&&focused){
      const source=active.dataset||{};
      const replacement=Array.from(list.querySelectorAll('[data-action]')).find(button=>
        button.dataset.action===source.action&&button.dataset.id===source.id&&button.dataset.offset===source.offset);
      (replacement||list).focus({preventScroll:true});
    }
    const detail=$('profile-task-detail'),latest=page.openTask&&profileOwnTasks(page.taskList,page.user).find(task=>task.id===page.openTask.id);
    if($('profile-task-dialog')?.open&&latest&&!detail?.contains(active)){
      page.openTask=latest;
      profilePatchElement('profile-task-detail',profileTaskDetail(latest));
    }
  }
}

function pollProfileTasks(page){
  if(!profileIsCurrent(page)||document.hidden||page.taskBusy)return;
  return page.taskPoll??=profileRefreshTasks(page).finally(()=>{page.taskPoll=null;});
}

function pollProfileDownloads(){
  const page=profilePage;
  if(page?.tab==='downloads'&&$('profile-task-list'))return pollProfileTasks(page);
}

function profilePoll(page){
  if(!profileIsCurrent(page)||!$('profile-hero'))return;
  const active=page.tab==='downloads'||profileNumber(page.taskStatus?.counts?.active)>0||
    profileOwnTasks(page.taskStatus,page.user).some(task=>PROFILE_ACTIVE_TASKS.includes(task.status));
  if(!active||page.timer!=null)return;
  page.timer=setTimeout(async()=>{
    page.timer=null;
    if(!profileIsCurrent(page))return;
    await pollProfileTasks(page);
    profilePoll(page);
  },5000);
}

async function afterRenderProfile(){
  const page=profilePage;
  if(!page||!profileIsCurrent(page)||!$('profile-hero'))return;
  updateProfilePageHead(page);
  profileBindPlan(page);
  profileBindReplies(page);
  page.signal?.addEventListener('abort',()=>clearTimeout(page.timer),{once:true});
  $('profile-task-dialog')?.addEventListener?.('cancel',event=>{if(page.taskBusy)event.preventDefault();});
  $('profile-delete-dialog')?.addEventListener?.('cancel',event=>{if(page.deleteBusy)event.preventDefault();});
  if(page.tab!=='downloads'&&!page.feedError)finishArchive(page.sequence,page.signal);
  profilePoll(page);
  if(page.task){
    const row=Array.from($('profile-task-list')?.querySelectorAll('[data-profile-task-row]')||[]).find(item=>item.dataset.profileTaskRow===page.task);
    row?.scrollIntoView({block:'nearest'});
    await profileOpenTask(page,page.task);
  }
}

function profileFindTask(page,id){
  return profileOwnTasks(page.taskList,page.user).find(task=>String(task.id)===id)
    ||(page.openTask?.user===page.user&&String(page.openTask.id)===id?page.openTask:null);
}

async function profileOpenTask(page,id){
  if(page.tab!=='downloads'||!/^[a-zA-Z0-9_-]{1,80}$/.test(id||''))return;
  let task=profileFindTask(page,id);
  if(!task){
    try{task=(await api(`/tasks/${encodeURIComponent(id)}`,'GET',undefined,page.signal)).task;}
    catch{if(profileIsCurrent(page))toast('当前博主没有这条下载记录');return;}
  }
  if(!profileIsCurrent(page))return;
  if(task?.user!==page.user||String(task.id)!==id){toast('当前博主没有这条下载记录');return;}
  const dialog=$('profile-task-dialog');
  if(!dialog)return;
  page.openTask=task;
  $('profile-task-error').hidden=true;
  profilePatchElement('profile-task-detail',profileTaskDetail(task));
  if(!dialog.open)dialog.showModal();
}

async function profileOpenRange(page){
  let task=profileOwnTasks(page.taskStatus,page.user).find(item=>item.status==='awaiting_confirmation');
  if(!task){
    const data=await api(profileTaskQuery(page.user,1,undefined,'confirmation'),'GET',undefined,page.signal);
    task=profileOwnTasks(data,page.user).find(item=>item.status==='awaiting_confirmation');
  }
  if(!profileIsCurrent(page))return;
  if(page.tab==='downloads'&&task)return profileOpenTask(page,String(task.id));
  if(page.tab!=='downloads')return profileNavigate(page,'downloads',{task:task?.id});
  return profileRefreshTasks(page,true);
}

async function profileWritePlan(page,control,write){
  if(planMutationBusy.has(page.user))throw Error('此计划正在保存，请稍后重试。');
  planMutationBusy.add(page.user);control.disabled=true;
  try{await write();}
  finally{planMutationBusy.delete(page.user);control.disabled=false;}
}

async function profileSavePlan(page,control,schedule,enabled){
  if(!page.blogger?.schedule||!Object.hasOwn(cadence,schedule)&&schedule!=='daily')return;
  await profileWritePlan(page,control,async()=>{
    await api(`/subscriptions/${encodeURIComponent(page.user)}`,'PATCH',{schedule,enabled});
    Object.assign(page.blogger,{schedule,enabled,next_run:enabled?page.blogger.next_run:null});
    await profileRefreshHero(page);
    const select=$('profile-schedule');
    if(profileIsCurrent(page)&&control.id==='profile-schedule'&&document.activeElement===document.body)select?.focus({preventScroll:true});
    toast('计划已保存');
  });
}

function profileNotify(data){
  window.xarchiveQueue?.notifyQueued?.(data);
  toast(data.duplicate?'已有任务，未重复添加':'已加入下载队列');
  overview().catch(()=>{});
}

async function profileSubmit(page,button,mode){
  const subscribe=mode==='subscribe';
  if(subscribe?(page.bloggerError||page.blogger?.schedule):!page.blogger)return;
  if(page.taskBusy)return;
  page.taskBusy=true;
  try{
    const body={url:`@${page.user}`,mode};
    if(subscribe){const picked=$('profile-schedule')?.value;body.schedule=picked&&picked!=='once'&&(Object.hasOwn(cadence,picked)||picked==='daily')?picked:profileSchedule(page);}
    const submit=async()=>{
      const data=await api('/tasks','POST',body);
      profileNotify(data);
      if(subscribe)await profileRefreshHero(page);
      await profileRefreshTasks(page,true);
      profilePoll(page);
    };
    if(subscribe)await profileWritePlan(page,button,submit);else await submit();
  }finally{page.taskBusy=false;}
}

function profileEdit(page,noteOnly){
  const b=page.blogger;
  if(!b)return;
  showEdit(noteOnly?'编辑私人备注':'编辑博主资料',`${noteOnly?'':`<label>显示名称<input id="profile-edit-name" maxlength="100" value="${esc(b.display_name)}"></label>`}
    <label>私人备注<textarea id="profile-edit-note" maxlength="2000">${esc(b.note)}</textarea></label>`,
    ()=>api(`/bloggers/${encodeURIComponent(page.user)}`,'PATCH',{
      ...(noteOnly?{}:{display_name:$('profile-edit-name').value}),note:$('profile-edit-note').value}));
}

async function profileDeleteBlogger(page,button){
  const dialog=$('profile-delete-dialog'),checkbox=$('profile-delete-files'),errorNode=$('profile-delete-error');
  if(!page.blogger||!dialog?.open||page.deleteBusy)return;
  const deleteFiles=checkbox.checked===true;
  const cancel=dialog.querySelector('[data-close]');
  page.deleteBusy=checkbox.disabled=button.disabled=true;errorNode.hidden=true;
  if(cancel)cancel.disabled=true;
  try{
    const result=await api(`/bloggers/${encodeURIComponent(page.user)}?delete_files=${deleteFiles}`,'DELETE');
    dialog.close();
    const failed=profileNumber(result.failed_files);
    toast(failed||result.cleanup_complete===false
      ?`归档记录已删除，但${failed?`有 ${profileCount(failed)} 个本地文件清理失败`:'部分本地文件清理未完成'}。只读旧媒体保留。`
      :`已删除归档记录，${deleteFiles?`已清理 ${profileCount(result.deleted_files)} 份新文件`:'保留新下载文件'}。只读旧媒体保留。`);
    if(profileIsCurrent(page))await route();
    overview().catch(()=>{});
  }catch(error){
    if(dialog.open){errorNode.textContent=error.message||'删除失败，请重试。';errorNode.hidden=false;}
    else handleError(error);
  }finally{page.deleteBusy=checkbox.disabled=button.disabled=false;if(cancel)cancel.disabled=false;}
}

async function profileMutateTask(page,operation,id,choice){
  if(page.tab!=='downloads'||page.taskBusy)return;
  const task=profileFindTask(page,id);
  if(!task)return;
  const actions=profileTaskActions(task);
  const allowed={confirm:actions.can_confirm&&Object.hasOwn(PROFILE_HISTORY_CHOICES,choice),
    retry:actions.can_retry,cancel:actions.can_cancel,delete:actions.can_delete,check:actions.can_check_again&&task.url};
  if(!allowed[operation]||(operation==='delete'&&!confirm('删除这条已结束的下载记录？归档内容会保留。')))return;
  page.taskBusy=true;
  const dialog=$('profile-task-dialog'),errorNode=$('profile-task-error');
  const controls=Array.from(dialog?.querySelectorAll('button:not(:disabled)')||[]);
  controls.forEach(button=>{button.disabled=true;});
  if(errorNode)errorNode.hidden=true;
  try{
    const data=operation==='check'?await api('/tasks','POST',{url:task.url,mode:'download'})
      :await api(`/tasks/${encodeURIComponent(id)}/${operation}`,'POST',operation==='confirm'?{choice}:undefined);
    if(operation==='check'||operation==='confirm'&&choice!=='skip')window.xarchiveQueue?.notifyQueued?.(data);
    dialog?.close();page.openTask=null;
    const message={confirm:choice==='skip'?'已跳过历史抓取，订阅计划保留':'已加入下载队列',retry:'已请求重试',cancel:'任务已取消',delete:'下载记录已删除',check:'已提交再检查任务'};
    toast(message[operation]);
    await profileRefreshTasks(page,true);
    overview().catch(()=>{});
  }catch(error){
    if(dialog?.open&&errorNode){errorNode.textContent=error.message||'任务操作失败，请重试。';errorNode.hidden=false;}
    else throw error;
  }finally{page.taskBusy=false;controls.forEach(button=>{button.disabled=false;});}
}

async function handleProfileAction(button){
  const {action,tab,id,choice,offset}=button.dataset;
  if(!action?.startsWith('profile-'))return false;
  if(action==='profile-back'){
    if(typeof getReturnContext==='function'&&getReturnContext()&&typeof navigateBackFromProfile==='function')await navigateBackFromProfile();
    else await navigate('bloggers');
    return true;
  }
  const page=profilePage;
  if(!page||!profileIsCurrent(page))return true;
  switch(action){
    case 'profile-tab':
      if(Object.hasOwn(PROFILE_TABS,tab)&&getProfileRoute()?.tab!==tab)await profileNavigate(page,tab,{keepFilters:true});
      break;
    case 'profile-refresh': await route();break;
    case 'profile-refresh-tasks': await profileRefreshTasks(page,true);profilePoll(page);break;
    case 'profile-feature':
      if(!page.blogger)break;
      await api(`/bloggers/${encodeURIComponent(page.user)}`,'PATCH',{featured:!page.blogger.featured});
      page.blogger.featured=!page.blogger.featured;
      if(profileIsCurrent(page)&&button.isConnected){
        button.setAttribute('aria-pressed',String(page.blogger.featured));
        button.setAttribute('aria-label',page.blogger.featured?'取消博主星标':'给博主加星标');
      }
      overview().catch(()=>{});
      break;
    case 'profile-note':profileEdit(page,true);break;
    case 'profile-backfill':
      if(page.blogger&&!page.backfillBusy){
        page.backfillBusy=true;
        try{
          const data=await api(`/bloggers/${encodeURIComponent(page.user)}/backfill`,'POST',{});
          profileNotify(data);
          if(profileIsCurrent(page))await profileRefreshTasks(page,true);
        }finally{page.backfillBusy=false;}
      }
      break;
    case 'profile-replies':
      if(page.blogger&&!page.repliesBusy){
        page.repliesBusy=true;
        try{
          const data=await api(`/bloggers/${encodeURIComponent(page.user)}/backfill`,'POST',{channel:'replies'});
          window.xarchiveQueue?.notifyQueued?.(data);
          toast(data.duplicate?'已有评论回复抓取任务，未重复添加':'已提交抓取博主评论回复');
          if(profileIsCurrent(page))await profileRefreshTasks(page,true);
        }finally{page.repliesBusy=false;}
      }
      break;
    case 'profile-export':
      if(typeof openExportsView==='function')await openExportsView({scope:'author',user:page.user});
      else await navigate('exports',{scope:'author',user:page.user});
      break;
    case 'profile-edit':button.closest('details')?.removeAttribute('open');profileEdit(page,false);break;
    case 'profile-subscribe':await profileSubmit(page,button,'subscribe');break;
    case 'profile-update':await profileSubmit(page,button,'update');break;
    case 'profile-toggle-plan':
      if(page.blogger?.schedule&&page.blogger.schedule!=='once')await profileSavePlan(page,button,page.blogger.schedule,!Number(page.blogger.enabled));
      break;
    case 'profile-remove-plan':
      button.closest('details')?.removeAttribute('open');
      if(page.blogger?.schedule&&confirm('移除此博主的订阅计划？已保存的归档会保留。'))await profileWritePlan(page,button,async()=>{
        await api(`/subscriptions/${encodeURIComponent(page.user)}`,'DELETE');
        Object.assign(page.blogger,{schedule:null,enabled:0,next_run:null});
        await profileRefreshHero(page);toast('已移除计划，归档保留');overview().catch(()=>{});
      });
      break;
    case 'profile-delete-blogger':{
      const dialog=$('profile-delete-dialog');
      button.closest('details')?.removeAttribute('open');
      if(page.blogger&&dialog&&!dialog.open){$('profile-delete-files').checked=false;$('profile-delete-error').hidden=true;dialog.showModal();}
      break;
    }
    case 'profile-delete-confirm':await profileDeleteBlogger(page,button);break;
    case 'profile-range':await profileOpenRange(page);break;
    case 'profile-task-page':
      if(page.tab==='downloads'&&Number.isSafeInteger(Number(offset))&&Number(offset)>=0)await profileNavigate(page,'downloads',{offset:Number(offset)});
      break;
    case 'profile-task-history':
      if(profileOwnTasks(page.taskStatus,page.user).some(task=>String(task.id)===id)){
        if(page.tab==='downloads')await profileOpenTask(page,id);else await profileNavigate(page,'downloads',{task:id});
      }
      break;
    case 'profile-task-detail':await profileOpenTask(page,id);break;
    case 'profile-task-confirm':case 'profile-task-retry':case 'profile-task-cancel':case 'profile-task-delete':case 'profile-task-check':
      await profileMutateTask(page,action.slice('profile-task-'.length),id,choice);break;
    default:return false;
  }
  return true;
}
