'use strict';

const taskActive=r=>['queued','running','retry'].includes(r.status);
function filteredTasks(){const query=taskQuery.trim().toLowerCase(),exact=/^@[a-z0-9_]{1,15}$/.test(query);return taskItems.filter(r=>(taskFilter==='all'||taskFilter==='active'&&taskActive(r)||taskFilter==='confirmation'&&r.status==='awaiting_confirmation'||taskFilter==='attention'&&['failed','retry','awaiting_confirmation'].includes(r.status)||taskFilter==='done'&&r.status==='succeeded')&&(exact?r.user.toLowerCase()===query.slice(1):`${r.user} ${r.post_id||''} ${r.id}`.toLowerCase().includes(query)));}
function selectedTaskId(items,id){return items.some(r=>r.id===id)?id:items[0]?.id||'';}
function taskScope(r){return r.post_id?'单条帖子':r.task_kind==='incremental'?'增量更新':r.task_kind==='history'?'历史补齐'+(r.history_choice==='recent300'?' · 最近 300 条含媒体帖子':r.history_choice==='all'?' · 全部分批下载':''):'博主归档';}
function taskCountSummary(r){return r.post_id||r.media_posts==null?'':`${r.total_posts==null?'总帖数未知':'X 显示 '+r.total_posts+' 条帖子'} · ${r.media_complete?'已发现 ':'至少 '}${r.media_posts} 条含媒体帖子`;}
function taskResult(r){
  if(r.status==='awaiting_confirmation')return '历史含媒体帖子超过 1000 条，请选择下载范围；其他任务可继续。';
  const taskNext=Math.max(r.next_run||0,r.cooldown_until||0),next=Math.max(taskNext,taskCooldownUntil);
  if(['queued','retry'].includes(r.status)&&taskCooldownUntil>Date.now()/1000)return 'X 账号限流，整个队列等待至 '+date(next)+'；任务已保留。';
  if(['queued','retry'].includes(r.status)&&r.cooldown_scope==='task'&&taskNext>Date.now()/1000)return '仅此任务等待至 '+date(taskNext)+(r.cooldown_reason?'：'+r.cooldown_reason:'')+'；其他任务可继续。';
  return r.status==='running'?(r.scanned_posts?`已读取 ${r.scanned_posts} 条帖子，已处理 ${r.progress} 条帖子。`:'正在连接 X，读取帖子…'):r.status==='succeeded'?(r.new_posts||r.new_media?`本次新增 ${r.new_posts} 篇帖子、${r.new_media} 份媒体。`:'检查完成，没有新增内容。'):r.status==='queued'?(next>Date.now()/1000?'已入队，计划于 '+date(next)+' 开始。':'等待前面的任务完成。'):r.status==='retry'?'将于 '+date(next)+' 再试一次。':r.status==='cancelled'?(r.history_choice==='skip'?'已跳过历史抓取，订阅和增量更新保持不变。':'任务已取消，已保存的内容会保留。'):'本次下载未完成，可以重试。';
}
function taskBadge(r){return `<span class="badge ${esc(r.status)}">${esc(statuses[r.status]||r.status)}</span>`;}
function taskActions(r,compact=false){
  const active=taskActive(r)||r.status==='awaiting_confirmation',id=esc(r.id);
  const retry=['failed','cancelled','retry'].includes(r.status)&&r.history_choice!=='skip'
    ?`<button class="task-retry" data-action="retry" data-id="${id}">重试</button>`:'';
  const cancel=active||r.status==='failed'?`<button data-action="cancel" data-id="${id}">取消</button>`:'';
  const again=r.status==='succeeded'?`<button class="task-retry" data-action="download-task" data-id="${id}">再次检查</button>`:'';
  if(compact){
    const pending=r.status==='awaiting_confirmation';
    const quick=pending?cancel:retry||again||cancel;
    return `<button class="${pending?'primary':'quiet'}" data-action="task-select" data-id="${id}">${pending?'选择范围':'详情'}</button>`+quick;
  }
  return `<button data-action="user" data-user="${esc(r.user)}">查看归档</button>`
    +(r.status==='awaiting_confirmation'?`<button class="primary" data-action="confirm-history" data-id="${id}" data-choice="all">全部分批下载</button><button data-action="confirm-history" data-id="${id}" data-choice="recent300">最近 300 条</button><button class="quiet" data-action="confirm-history" data-id="${id}" data-choice="skip">跳过历史抓取</button>`:'')
    +retry+cancel+again
    +(!active?`<button class="quiet danger" data-action="delete" data-id="${id}">删除任务</button>`:'');
}
function taskDetails(r){return `<div class="task-detail-identity">${avatar(r.user)}<div><h3>@${esc(r.user)}</h3>${xLink(r.user,r.post_id)}<span class="muted small">${esc(taskScope(r))}</span></div></div><div class="task-detail-result">${taskBadge(r)}<p>${esc(taskResult(r))}</p>${taskCountSummary(r)?`<p>${esc(taskCountSummary(r))}</p>`:''}${r.error?`<p class="error">${esc(r.error)}</p>`:''}</div><dl class="task-detail-fields"><dt>添加时间</dt><dd>${date(r.created)}</dd><dt>开始时间</dt><dd>${r.started?date(r.started):'尚未开始'}</dd><dt>尝试次数</dt><dd>${r.attempts} 次</dd>${r.status==='retry'?`<dt>下次重试</dt><dd>${date(r.next_run)}</dd>`:''}${r.post_id?`<dt>帖子 ID</dt><dd>${esc(r.post_id)}</dd>`:''}<dt>已有归档</dt><dd>${r.archive_posts} 篇帖子</dd><dt>任务编号</dt><dd class="task-id">${esc(r.id)}</dd></dl><div class="actions">${taskActions(r)}</div><p class="task-detail-note">已保存的文件会自动跳过；取消本次任务不会移除更新计划。</p>`;}
function taskCard(r){
  const glyphs={running:'refresh',succeeded:'check',failed:'close',retry:'refresh',awaiting_confirmation:'calendar'};
  const error=r.status==='failed'&&r.error;
  const counts=r.status==='awaiting_confirmation'?taskCountSummary(r):'';
  return `<article class="task-card ${esc(r.status)}">
    <span class="task-icon">${icon(glyphs[r.status]||'download')}</span>
    <div class="task-identity"><div class="task-author"><strong>@${esc(r.user)}</strong>${xLink(r.user,r.post_id)}</div>
      <p class="task-meta">${esc(taskScope(r))} · ${date(r.created)}</p></div>
    <div class="task-result"><p class="${error?'error':''}">${esc(error||taskResult(r))}</p>${counts?`<p class="task-meta">${esc(counts)}</p>`:''}</div>
    ${taskBadge(r)}
    <div class="actions task-row-actions">${taskActions(r,true)}</div>
  </article>`;
}
function updateTaskControls(){
  const items=filteredTasks();selectedTask=selectedTaskId(items,selectedTask);$('page-title').textContent='下载任务';
  const counts=taskCounts,labels={all:'全部',active:'进行中',confirmation:'待确认',attention:'需关注',done:'已完成'};
  document.querySelectorAll('[data-action="task-filter"]').forEach(b=>{b.classList.toggle('active',b.dataset.filter===taskFilter);b.setAttribute('aria-pressed',String(b.dataset.filter===taskFilter));b.innerHTML=`${labels[b.dataset.filter]} <span>${taskLoadError?'—':counts[b.dataset.filter]}</span>`;});
  document.querySelectorAll('[data-action="task-bulk"]').forEach(button=>button.disabled=taskMutationBusy||!taskSelectionReady||!total||!!taskLoadError);
  $('task-cooldown').hidden=taskCooldownUntil<=Date.now()/1000;
  $('task-cooldown').textContent='X 账号限流，整个队列等待至 '+date(taskCooldownUntil)+'。立即更新只会入队，不能跳过等待。';
  if($('task-search').value!==taskQuery)$('task-search').value=taskQuery;
  $('task-filter-summary').textContent=!taskSelectionReady?(taskLoadError?'任务读取失败':'正在读取任务…'):`匹配 ${total} 项 · 本页 ${items.length} 项`;
}
function taskPage(){
  if(taskLoadError)return `<div class="task-message" role="alert"><h2>暂时无法读取任务</h2><p class="error">${esc(taskLoadError)}</p><button data-action="task-refresh">重新加载</button></div>`;
  if(!taskItems.length&&taskFilter==='all'&&!taskQuery)return empty('暂无下载任务','添加一条帖子或一个博主，即可在这里查看下载进度。',true);
  const items=filteredTasks();
  const blank=`<div class="task-message"><h2>没有匹配任务</h2><p class="muted">换一个名称，或清除筛选后查看其他任务。</p><button data-action="task-clear">清除筛选</button></div>`;
  return items.length?`<section class="task-list" aria-label="下载任务列表">${items.map(taskCard).join('')}</section>`:blank;
}
function renderTaskContent(){if(state.view!=='tasks')return;updateTaskControls();$('content').innerHTML=taskPage();}
async function renderTasks(sequence,signal){
  taskSelectionReady=false;updateTaskControls();const offset=state.offset;if(!taskItems.length)$('content').innerHTML='<p class="section-note" role="status">正在读取下载任务…</p>';
  const params=new URLSearchParams({filter:taskFilter,q:taskQuery.trim(),limit:50,offset});
  try{const data=await api('/tasks?'+params,'GET',undefined,signal);if(sequence!==renderSequence)return '';taskItems=data.items;taskCounts=data.counts;taskCooldownUntil=data.cooldown_until||0;taskLoadError='';total=data.total;rows=new Map(taskItems.map(r=>[r.id,r]));taskSelectionReady=true;}
  catch(error){if(sequence!==renderSequence)return '';taskItems=[];selectedTask='';taskLoadError=error.message||'请求未成功';total=0;}
  updateTaskControls();return taskPage();
}
function directoryPage(items){
  total=items.length;
  const size=30, lastPage=Math.max(0,Math.ceil(total/size)-1);
  const offset=Math.min(lastPage,Math.floor((state.offset||0)/size))*size;
  if(state.offset && offset!==state.offset){
    const params=new URLSearchParams(location.search);
    if(offset)params.set('offset',String(offset));else params.delete('offset');
    history.replaceState(null,'','/?'+params);
  }
  state.offset=offset;
  return items.slice(offset,offset+size);
}
function bloggerRow(blogger){
  const user=esc(blogger.user);
  const schedule=blogger.schedule==='daily'?'每天（旧计划）':cadence[blogger.schedule]||'设置更新';
  return `<article class="directory-row">
    <button class="directory-identity" data-action="user" data-user="${user}" aria-label="查看 ${user} 的归档">
      ${avatar(blogger.user,blogger.display_name)}
      <span><strong>${esc(blogger.display_name||blogger.user)}</strong><small>@${user}</small></span>
    </button>
    <div class="directory-stats"><span>${blogger.post_count||0} 篇帖子</span>${blogger.note?`<small>${esc(blogger.note)}</small>`:''}</div>
    <div class="directory-actions">
      <button class="star-button icon-button ${blogger.featured?'selected':''}" data-action="feature-blogger" data-user="${user}" aria-label="${blogger.featured?'取消精选':'设为精选'} ${user}" aria-pressed="${!!blogger.featured}">${icon('star')}</button>
      <button class="quiet" data-action="plan-user" data-user="${user}" title="修改更新计划">${esc(schedule)}</button>
      <button class="quiet" data-action="edit-blogger" data-user="${user}">编辑</button>
      <button class="directory-update" data-action="download-user" data-user="${user}">立即更新</button>
    </div>
  </article>`;
}
async function renderBloggers(sequence=renderSequence,signal,directoryRows){
  const items=directoryRows?[...directoryRows.values()]:(await api('/bloggers'+(state.featured?'?featured=true':''),'GET',undefined,signal)).items;
  if(sequence!==renderSequence)return '';
  const page=directoryPage(items);
  rows=directoryRows||new Map(items.map(b=>[b.user,b]));
  directoryOwner=state;
  const toolbar=`<div class="directory-toolbar">
    <div class="directory-tabs" role="group" aria-label="博主筛选">
      <button data-action="all-bloggers" aria-pressed="${!state.featured}">全部博主</button>
      <button data-action="pick-featured" aria-pressed="${!!state.featured}">精选博主</button>
    </div><small>${total.toLocaleString()} 位博主</small>
  </div>`;
  const list=page.length?page.map(bloggerRow).join(''):empty(state.featured?'暂无精选博主':'暂无博主',state.featured?'在全部博主中点亮星标，即可在这里找到。':'添加博主账号或主页链接，开始建立归档。',!state.featured);
  return `<section class="directory-list" aria-label="博主目录">${toolbar}${list}</section>`;
}
async function renderSubscriptions(sequence=renderSequence,signal,directoryRows){
  const items=directoryRows?[...directoryRows.values()]:(await api('/subscriptions','GET',undefined,signal)).items;
  if(sequence!==renderSequence)return '';
  const selected=items.filter(s=>!state.featured||s.featured).sort((a,b)=>(state.plan_order==='featured'?b.featured-a.featured:0)||(state.plan_order==='name'?a.display_name.localeCompare(b.display_name,'zh-CN'):Number(!a.enabled)-Number(!b.enabled)||a.next_run-b.next_run)||a.user.localeCompare(b.user));
  const page=directoryPage(selected);
  rows=directoryRows||new Map(items.map(s=>[s.user,s]));
  directoryOwner=state;
  if(!items.length)return empty('暂无订阅计划','添加博主并选择更新周期后，可在这里调整、暂停或立即更新。',true);
  const toolbar=`<div class="plan-toolbar">
    <label class="check-label"><input id="plan-featured" type="checkbox" ${state.featured?'checked':''}>只看星标</label>
    <span class="muted small">${selected.length} 项计划</span>
    <select id="plan-order" class="inline-select" aria-label="计划排序">
      <option value="featured" ${state.plan_order==='featured'?'selected':''}>星标优先</option>
      <option value="next" ${state.plan_order==='next'?'selected':''}>下次更新时间</option>
      <option value="name" ${state.plan_order==='name'?'selected':''}>博主名称</option>
    </select>
  </div>`;
  const plans=page.map(s=>{
    const user=esc(s.user),once=s.schedule==='once',busy=planMutationBusy.has(s.user)?'disabled':'';
    return `<article class="plan-row plan-columns" data-plan-user="${user}">
      <div class="plan-person">
        <button class="star-button icon-button ${s.featured?'selected':''}" data-action="feature-blogger" data-user="${user}" aria-label="${s.featured?'取消星标':'设为星标'} ${user}" aria-pressed="${!!s.featured}">${icon('star')}</button>
        <button class="directory-identity" data-action="user" data-user="${user}" aria-label="查看 ${user} 的归档">
          ${avatar(s.user,s.display_name)}<span><strong>${esc(s.display_name||s.user)}</strong><small>@${user}</small></span>
        </button>
      </div>
      <select class="inline-select" data-plan="${user}" aria-label="${user} 更新频率" ${busy}>${scheduleOptions(s.schedule)}</select>
      <div class="plan-status">
        <span class="badge ${!once&&s.enabled?'running':''}">${once?'仅一次':s.enabled?'已启用':'已暂停'}</span>
        ${!once&&s.enabled?`<span class="muted small">${date(s.next_run)}</span>`:''}
      </div>
      <div class="actions plan-actions">
        <button class="plan-update" data-action="download-user" data-user="${user}">立即更新</button>
        ${!once?`<button class="quiet" data-action="toggle-plan" data-user="${user}" ${busy}>${s.enabled?'暂停':'恢复'}</button>`:''}
        <button class="quiet danger" data-action="delete-sub" data-user="${user}">移除计划</button>
      </div>
    </article>`;
  }).join('');
  const list=plans?`<div class="plan-columns plan-columns-heading" aria-hidden="true"><span>博主</span><span>更新频率</span><span>下次更新</span><span>操作</span></div>${plans}`:empty('还没有星标计划','点亮博主旁的星号，就可以在这里单独查看。');
  return `<section class="plan-list" aria-label="更新计划">${toolbar}${list}</section><p class="section-note">自动更新在北京时间 08:00–18:00 开始，手动更新不受此时间限制。</p>`;
}
function settingsHeading(title,description){
  return `<header class="settings-heading"><h2>${title}</h2>${description?`<p>${description}</p>`:''}</header>`;
}
function settingStatus(configured,ready,missing){
  return `<span class="setting-status" data-connected="${!!configured}">${configured?ready:missing}</span>`;
}
function accountSettings(){
  return settingsHeading('X 登录状态','使用已登录的 X 账号读取有权限访问的帖子。')+`
    <div class="settings-body">
      <form id="settings-form">
        <label for="cookies">X Cookie ${settingStatus(settings.cookie_configured,'已保存','未设置')}</label>
        <textarea id="cookies" autocomplete="off" spellcheck="false" aria-describedby="cookie-help" placeholder="粘贴 Cookie 请求头或 cookies.txt 内容"></textarea>
        <p id="cookie-help" class="field-help">留空保留原值。已保存的 Cookie 仅在服务器上使用。</p>
        <label class="check-label"><input id="clear-cookies" type="checkbox">清除当前 Cookie</label>
        <div class="settings-save"><button class="primary" type="submit">保存</button></div>
      </form>
    </div>`;
}
function downloadSettings(){
  return settingsHeading('下载与更新','管理新博主的默认更新周期，以及后台下载使用的代理。')+`
    <div class="settings-body">
      <form id="settings-form">
        <label for="default-schedule">新博主的默认更新频率</label>
        <select id="default-schedule" aria-describedby="schedule-help">${scheduleOptions(settings.default_schedule)}</select>
        <p id="schedule-help" class="field-help">自动任务在北京时间 08:00–18:00 分散开始。月、季度和年按日历计算。</p>
        <details class="scope-details">
          <summary>首次下载范围</summary>
          <p class="field-help">账号总帖数不超过 300 时保存可读取的帖子。总数更大或未知时只抓媒体帖，超过 1,000 条媒体帖会在下载页等待选择范围。</p>
        </details>
        <div class="settings-field">
          <label for="proxy">下载代理 ${settingStatus(settings.proxy_configured,'已配置','未配置')}</label>
          <input id="proxy" type="password" maxlength="2048" autocomplete="off" aria-describedby="proxy-help" placeholder="http://代理地址:端口">
          <p id="proxy-help" class="field-help">支持 HTTP 和 HTTPS 地址。留空保留当前配置。</p>
          <label class="check-label"><input id="clear-proxy" type="checkbox">清除当前代理</label>
        </div>
        <div class="settings-save"><button class="primary" type="submit">保存</button></div>
      </form>
    </div>`;
}
function connectionSettings(clients){
  const configured=settings.connection_password_configured;
  const oldClients=clients.map(c=>`<div class="client-row"><div>${esc(c.name)}<small>${date(c.created)}</small></div><button class="quiet danger" data-action="revoke-client" data-id="${esc(c.id)}">撤销</button></div>`).join('');
  return settingsHeading('连接与扩展','使用脚本猫在 X 页面保存帖子、订阅博主和打开归档。')+`
    <div class="settings-body">
      <form id="connection-password-form">
        <label for="connection-password">${configured?'修改连接密码':'连接密码'} ${settingStatus(configured,'已设置','未设置')}</label>
        <input id="connection-password" type="password" minlength="8" maxlength="256" autocomplete="new-password" placeholder="至少 8 个字符" required>
        <label for="connection-password-confirm">确认连接密码</label>
        <input id="connection-password-confirm" type="password" minlength="8" maxlength="256" autocomplete="new-password" required>
        <p class="field-help">多个浏览器可共用连接密码。修改后，请在各浏览器的脚本中重新填写。</p>
        <div class="settings-save"><button class="primary" type="submit">保存连接密码</button></div>
      </form>
      <section class="connection">
        <h3>浏览器脚本</h3>
        <a class="install-script" href="/integrations/xarchive.user.js" target="_blank" rel="noopener">安装 / 更新脚本猫脚本 ${icon('external')}</a>
        <label for="server-origin">归档网站地址</label>
        <input id="server-origin" value="${esc(location.origin)}" readonly>
        <p class="field-help">安装后刷新 X。在拾存浮窗的「连接设置」填写本站地址及连接密码，点击「验证并保存」。</p>
      </section>
      ${clients.length?`<details class="connection"><summary>旧版连接管理（${clients.length}）</summary><p class="field-help">已授权的旧连接仍可使用，也可以单独撤销。</p>${oldClients}</details>`:''}
    </div>`;
}
function storageSettings(){
  return settingsHeading('关于拾存','私人 X 归档与下载工具。')+`
    <dl class="storage-facts">
      <div><dt>下载引擎</dt><dd>gallery-dl ${esc(settings.engine_version)}</dd></div>
      <div><dt>数据位置</dt><dd><code>${esc(settings.data_dir)}</code></dd></div>
      <div><dt>旧媒体卷</dt><dd>${settings.legacy_attached?'已配置，只读':'未配置'}</dd></div>
    </dl>
    <div class="settings-body backup-note"><p>${settings.legacy_attached?'备份时请同时保留旧媒体目录和当前数据目录。':'备份整个数据目录即可保留当前归档。'} 订阅、登录设置、书签、标签和备注都保存在当前数据目录中。</p></div>`;
}
async function renderSettings(sequence=renderSequence,signal){
  const data=await api('/settings','GET',undefined,signal);
  if(sequence!==renderSequence)return '';
  settings=data;
  const sections={account:'X 登录',updates:'下载与更新',connections:'连接与扩展',about:'关于拾存'};
  const section=Object.hasOwn(sections,state.section)?state.section:'account';
  let body;
  if(section==='connections'){
    const clients=await api('/clients','GET',undefined,signal);
    if(sequence!==renderSequence)return '';
    body=connectionSettings(clients.items);
  }else if(section==='about')body=storageSettings();
  else if(section==='updates')body=downloadSettings();
  else body=accountSettings();
  const nav=Object.entries(sections).map(([key,title])=>`<button data-settings="${key}" aria-current="${section===key?'page':'false'}">${title}${icon('chevron')}</button>`).join('');
  return `<div class="settings-layout"><nav class="settings-nav" aria-label="设置分类">${nav}</nav><section class="settings-panel">${body}</section></div>`;
}
function bindSettings(){
  const form=$('settings-form');if(form)form.onsubmit=async event=>{event.preventDefault();const b=event.submitter;b.disabled=true;try{await api('/settings','PUT',{cookies:$('cookies')?.value||null,clear_cookies:$('clear-cookies')?.checked||false,default_schedule:$('default-schedule')?.value||settings.default_schedule,x_proxy:$('proxy')?.value||null,clear_proxy:$('clear-proxy')?.checked||false});if($('cookies'))$('cookies').value='';if($('proxy'))$('proxy').value='';toast('设置已保存');await route();}catch(error){handleError(error);}finally{b.disabled=false;}};
  const connectionForm=$('connection-password-form');if(connectionForm)connectionForm.onsubmit=async event=>{event.preventDefault();const b=event.submitter,password=$('connection-password'),confirm=$('connection-password-confirm');if(password.value!==confirm.value){toast('两次输入的连接密码不一致');confirm.focus();return;}b.disabled=true;try{await api('/connection/password','PUT',{password:password.value});password.value=confirm.value='';toast('连接密码已保存，在其他浏览器填写同一个密码即可');await route();}catch(error){handleError(error);}finally{b.disabled=false;}};
}

function setPlanBusy(user,element,busy){
  if(busy)planMutationBusy.add(user);else planMutationBusy.delete(user);
  const current=[...document.querySelectorAll('[data-plan-user]')].filter(row=>row.dataset.planUser===user);
  const original=element.closest?.('[data-plan-user]');if(original&&!current.includes(original))current.push(original);
  current.forEach(row=>row.querySelectorAll('[data-plan], [data-action="toggle-plan"]').forEach(control=>control.disabled=busy));
}
