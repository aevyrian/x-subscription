'use strict';

const taskActive=r=>['queued','running','retry'].includes(r.status);
function managementNumber(value){const number=Number(value);return Number.isFinite(number)?Math.max(0,number):0;}
const managementCount=value=>managementNumber(value).toLocaleString('zh-CN');
function formatBytes(value){
  let size=managementNumber(value),index=0;
  const units=['B','KB','MB','GB','TB','PB'];
  while(size>=1024&&index<units.length-1){size/=1024;index++;}
  return `${Number(size.toFixed(index&&size<100?1:0))} ${units[index]}`;
}
function managementText(element,value){if(element&&element.textContent!==value)element.textContent=value;}
function filteredTasks(){const query=taskQuery.trim().toLowerCase(),exact=/^@[a-z0-9_]{1,15}$/.test(query);return taskItems.filter(r=>(taskFilter==='all'||taskFilter==='active'&&taskActive(r)||taskFilter==='confirmation'&&r.status==='awaiting_confirmation'||taskFilter==='attention'&&['failed','retry','awaiting_confirmation'].includes(r.status)||taskFilter==='done'&&r.status==='succeeded')&&(exact?r.user.toLowerCase()===query.slice(1):`${r.user} ${r.post_id||''} ${r.id}`.toLowerCase().includes(query)));}
function selectedTaskId(items,id){return items.some(r=>r.id===id)?id:items[0]?.id||'';}
function taskScope(r){return r.post_id?'单条帖子':r.task_kind==='incremental'?'增量更新':r.task_kind==='history'?'历史补齐'+(r.history_choice==='recent300'?' · 最近 300 条含媒体帖子':r.history_choice==='all'?' · 全部分批下载':''):'博主归档';}
function taskCountSummary(r){return r.post_id||r.media_posts==null?'':`${r.total_posts==null?'总帖数未知':'X 显示 '+r.total_posts+' 条帖子'} · ${r.media_complete?'已发现 ':'至少 '}${r.media_posts} 条含媒体帖子`;}
function taskResult(r){
  const view=window.xarchiveQueue?.taskView?.(r,Date.now(),taskCooldownUntil?taskCooldownUntil*1000:undefined);
  if(view)return view.result;
  if(r.wait_reason&&['queued','retry','awaiting_confirmation'].includes(r.status))return r.wait_reason;
  if(r.status==='failed'&&r.error)return r.error;
  if(r.status==='awaiting_confirmation')return '历史含媒体帖子超过 1000 条，请选择下载范围；其他任务可继续。';
  const taskNext=Math.max(r.next_run||0,r.cooldown_until||0),next=Math.max(taskNext,taskCooldownUntil);
  if(['queued','retry'].includes(r.status)&&taskCooldownUntil>Date.now()/1000)return 'X 账号限流，整个队列等待至 '+date(next)+'；任务已保留。';
  if(['queued','retry'].includes(r.status)&&r.cooldown_scope==='task'&&taskNext>Date.now()/1000)return '仅此任务等待至 '+date(taskNext)+(r.cooldown_reason?'：'+r.cooldown_reason:'')+'；其他任务可继续。';
  return r.status==='running'?(r.scanned_posts?`已读取 ${r.scanned_posts} 条帖子，已处理 ${r.progress} 条帖子。`:'正在连接 X，读取帖子…'):r.status==='succeeded'?(r.new_posts||r.new_media?`本次新增 ${r.new_posts} 篇帖子、${r.new_media} 份媒体。`:'检查完成，没有新增内容。'):r.status==='queued'?(next>Date.now()/1000?'已入队，'+date(next)+' 后可领取。':'已入队，等待处理。'):r.status==='retry'?(next>Date.now()/1000?date(next)+' 后重试。':'等待自动重试。'):r.status==='cancelled'?(r.history_choice==='skip'?'已跳过历史抓取，订阅和增量更新保持不变。':'任务已取消，已保存的内容会保留。'):'本次下载未完成，可以重试。';
}
function taskBadge(r){return `<span class="badge ${esc(r.status)}">${esc(window.xarchiveQueue?.taskView?.(r)?.statusLabel??r.status_label??statuses[r.status]??r.status)}</span>`;}
function taskActionFlags(r){
  const active=taskActive(r)||r.status==='awaiting_confirmation',allowed=window.xarchiveQueue?.taskView?.(r)?.actions??r.actions??{};
  return {confirm:allowed.can_confirm??r.status==='awaiting_confirmation',
    retry:allowed.can_retry??(['failed','cancelled','retry'].includes(r.status)&&r.history_choice!=='skip'),
    cancel:allowed.can_cancel??(active||r.status==='failed'),
    again:allowed.can_check_again??r.status==='succeeded',
    remove:allowed.can_delete??!active};
}
function taskActions(r,compact=false,stable=false){
  const id=esc(r.id),allowed=taskActionFlags(r);
  const control=(key,action,label,attrs='')=>allowed[key]||stable
    ?`<button type="button"${attrs} data-action="${action}" data-id="${id}"${stable?` data-task-when="${key}"${allowed[key]?'':' hidden'}`:''}>${label}</button>`:'';
  const retry=control('retry','retry','重试',' class="task-retry"');
  const cancel=control('cancel','cancel','取消');
  const again=control('again','download-task','再次检查',' class="task-retry"');
  if(compact){
    const pending=allowed.confirm;
    const quick=pending?cancel:retry||again||cancel;
    return `<button class="${pending?'primary':'quiet'}" data-action="task-select" data-id="${id}">${pending?'选择范围':'详情'}</button>`+quick;
  }
  return `<button data-action="user" data-user="${esc(r.user)}">查看归档</button>`
    +control('confirm','confirm-history','全部分批下载',' class="primary" data-choice="all"')
    +control('confirm','confirm-history','最近 300 条含媒体',' data-choice="recent300"')
    +control('confirm','confirm-history','跳过历史抓取',' class="quiet" data-choice="skip"')
    +retry+cancel+again+control('remove','delete','删除记录',' class="quiet danger"');
}
function taskProgressSummary(r){
  const summary=window.xarchiveQueue?.taskView?.(r)?.progressSummary??r.progress_summary;
  return summary?`<p class="task-meta">${esc(summary)}</p>`:'';
}
function taskProgress(r){
  const shared=window.xarchiveQueue?.taskView?.(r)?.progress;
  if(shared){
    if(r.status!=='running')return '';
    return `<div class="task-progress${shared.max?'':' task-progress-moving'}"><progress class="task-progress-bar" aria-label="帖子下载进度"${shared.max?` value="${shared.percent}"`:''} max="100"></progress></div>`;
  }
  const processed=managementNumber(r.progress),scanned=managementNumber(r.scanned_posts),media=managementNumber(r.media_posts);
  if(r.status!=='running'&&(r.task_kind!=='history'||!(processed||scanned||media)))return '';
  const target=r.post_id?1:r.history_choice==='recent300'?Math.min(300,media):r.media_complete?(r.crawl_mode==='media'?media:scanned):0;
  const percent=r.status==='succeeded'?100:target?Math.min(100,Math.round(processed/target*100)):null;
  const label=[`读取 ${managementCount(scanned)}`,`处理 ${managementCount(processed)}`,r.task_kind==='history'||media?`含媒体 ${managementCount(media)}`:''].filter(Boolean).join(' · ');
  const moving=percent===null&&r.status==='running';
  return `<div class="task-progress${moving?' task-progress-moving':''}"><progress class="task-progress-bar" aria-label="帖子下载进度" aria-valuetext="${label}${percent===null?'':` · ${percent}%`}"${moving?'':` value="${percent??0}"`} max="100"></progress></div>${r.task_kind==='history'?`<p class="task-meta">${label}</p>`:''}`;
}
function taskDetailResult(r){
  const count=taskCountSummary(r);
  return `${taskBadge(r)}<p>${esc(taskResult(r))}</p>${count?`<p>${esc(count)}</p>`:''}${r.error?`<p class="error">${esc(r.error)}</p>`:''}${taskProgress(r)}${taskProgressSummary(r)}`;
}
function taskDetailFields(r){
  const lane=r.lane==='fast'?'快通道':r.lane==='slow'?'慢通道':'';
  return `<dt>添加时间</dt><dd>${date(r.created)}</dd><dt>开始时间</dt><dd>${r.started?date(r.started):'尚未开始'}</dd>${lane?`<dt>下载通道</dt><dd><span class="badge">${lane}</span></dd>`:''}<dt>尝试次数</dt><dd>${r.attempts} 次</dd>${r.status==='retry'?`<dt>下次重试</dt><dd>${date(r.next_run)}</dd>`:''}${r.post_id?`<dt>帖子 ID</dt><dd>${esc(r.post_id)}</dd>`:''}<dt>已有归档</dt><dd>${r.archive_posts??'—'} 篇帖子</dd><dt>任务编号</dt><dd class="task-id">${esc(r.id)}</dd>`;
}
function taskDetails(r){
  return `<div class="task-detail-identity">${avatar(r.user)}<div><h3>@${esc(r.user)}</h3>${xLink(r.user,r.post_id)}<span class="muted small">${esc(taskScope(r))}</span></div></div><div class="task-detail-result" aria-live="polite">${taskDetailResult(r)}</div><dl class="task-detail-fields">${taskDetailFields(r)}</dl><div class="actions">${taskActions(r,false,true)}</div><p class="task-detail-note">已保存的文件会自动跳过；取消本次任务不会移除更新计划。</p>`;
}
function taskCard(r){
  const glyphs={running:'refresh',succeeded:'check',failed:'close',retry:'refresh',awaiting_confirmation:'calendar'};
  const error=r.status==='failed';
  const counts=r.status==='awaiting_confirmation'?taskCountSummary(r):'';
  return `<article class="task-card ${esc(r.status)}" data-task-id="${esc(r.id)}"${state.task===r.id?' data-task-target':''}>
    <span class="task-icon">${icon(glyphs[r.status]||'download')}</span>
    <div class="task-identity"><div class="task-author"><label class="task-select-label"><input type="checkbox" data-task-bulk-select="${esc(r.id)}" aria-label="选择 @${esc(r.user)} 的任务 ${esc(r.id)}"${taskBulkSelected.has(String(r.id))?' checked':''}></label><button type="button" class="task-author-link" data-action="user" data-user="${esc(r.user)}">@${esc(r.user)}</button>${xLink(r.user,r.post_id)}</div>
      <p class="task-meta">${esc(taskScope(r))} · ${date(r.created)}</p></div>
    <div class="task-result"><p class="${error?'error':''}">${esc(taskResult(r))}</p>${counts?`<p class="task-meta">${esc(counts)}</p>`:''}${taskProgress(r)}${taskProgressSummary(r)}</div>
    ${taskBadge(r)}
    <div class="actions task-row-actions">${taskActions(r,true)}</div>
  </article>`;
}
function updateTaskCooldown(){
  const seconds=Math.max(0,Math.ceil(taskCooldownUntil-Date.now()/1000)),notice=$('task-cooldown');
  if(notice.hidden!==!seconds)notice.hidden=!seconds;
  if(!seconds)return;
  const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60);
  const remaining=hours?`${hours} 小时 ${minutes} 分`:`${minutes?minutes+' 分 ':''}${seconds%60} 秒`;
  managementText(notice,`X 账号限流 · 还需等待 ${remaining}（${date(taskCooldownUntil)} 恢复）。立即更新只会入队。`);
}
const taskBulkSelected=new Set();
const taskBulkLabels={retry:'重试',cancel:'取消',delete:'删除记录'};
let taskBulkFilter,taskBulkConfirmation,taskBulkNotice;
function taskBulkToolbar(){
  const controls=document.querySelector('.task-bulk-actions');
  if(!controls||controls.dataset.taskBulkMounted)return;
  controls.dataset.taskBulkMounted='true';
  controls.setAttribute('aria-label','下载任务批量操作');
  const buttons=scope=>Object.entries(taskBulkLabels).map(([operation,label])=>`<button type="button" class="quiet${operation==='delete'?' danger':''}" data-action="task-bulk" data-operation="${operation}" data-scope="${scope}">${label}</button>`).join('');
  controls.innerHTML=`<div class="task-bulk-selected"><strong id="task-bulk-selected-count" role="status">处理已选（0 条）</strong><button type="button" class="quiet" id="task-bulk-select-page">全选本页</button>${buttons('selected')}</div><details class="task-bulk-filtered"><summary>处理当前全筛选结果</summary><p class="field-help">包含其他页。先查看实际影响范围，再确认执行。</p><div class="actions">${buttons('filtered')}</div></details>`;
  controls.parentElement.insertAdjacentHTML('afterend',`<div id="task-bulk-confirmation" class="task-bulk-confirmation" hidden><div><p id="task-bulk-confirm-summary" role="status"></p><p id="task-bulk-confirm-expiry" class="muted"></p></div><div class="task-bulk-confirm-actions"><button type="button" class="primary" id="task-bulk-approve" aria-describedby="task-bulk-confirm-summary task-bulk-confirm-expiry">确认执行</button><button type="button" class="quiet" id="task-bulk-abandon">放弃</button></div></div>`);
  $('task-bulk-approve').onclick=confirmTaskBulk;
  $('task-bulk-abandon').onclick=()=>{
    const trigger=taskBulkConfirmation?.trigger;
    taskBulkConfirmation=undefined;
    updateTaskControls();
    trigger?.focus?.();
  };
  const page=controls.querySelector('#task-bulk-select-page');
  page.onclick=()=>{
    if(page.disabled)return;
    const ids=filteredTasks().map(task=>String(task.id)),all=ids.every(id=>taskBulkSelected.has(id));
    if(!all&&new Set([...ids,...taskBulkSelected]).size>1000){toast('最多可选择 1000 条任务。');return;}
    ids.forEach(id=>all?taskBulkSelected.delete(id):taskBulkSelected.add(id));
    updateTaskControls();
  };
}
const taskBulkCurrent=sequence=>state.view==='tasks'&&sequence===renderSequence;
function showTaskBulkNotice(text){
  taskBulkNotice={text,sequence:renderSequence};
  updateTaskControls();
}
async function runTaskBulk(button){
  const {operation:action,scope='selected'}=button.dataset;
  if(state.view!=='tasks'||taskMutationBusy||taskBulkConfirmation||!taskSelectionReady||taskLoadError||!Object.hasOwn(taskBulkLabels,action))return;
  const selected=scope==='selected';
  const body=selected?{action,scope,task_ids:[...taskBulkSelected]}:{action,scope,filter:taskFilter,q:taskQuery.trim()};
  if(selected?!body.task_ids.length:scope!=='filtered'||!total)return;
  const sequence=renderSequence, label=taskBulkLabels[action];
  taskBulkNotice=undefined;
  taskMutationBusy=true;updateTaskControls();
  try{
    const {snapshot_id,matched,eligible,skipped,expires_at}=await api('/tasks/bulk/preview','POST',body,routeController?.signal);
    if(!taskBulkCurrent(sequence))return;
    if(typeof snapshot_id!=='string'||!snapshot_id||![matched,eligible,skipped].every(n=>Number.isSafeInteger(n)&&n>=0)||matched!==eligible+skipped)throw Error('未取得有效的批量预览，请重试。');
    const counts=`共匹配 ${matched} 条 · 可执行 ${eligible} 条 · 将跳过 ${skipped} 条`;
    if(!eligible){showTaskBulkNotice(`没有可${label}的任务。${counts}`);return;}
    taskBulkConfirmation={sequence,data:{...body,snapshot_id},label,trigger:button,
      expiresAt:Number.isFinite(expires_at)?expires_at*1000:0,
      summary:`将对${selected?'已选任务':'全筛选结果'}执行【${label}】 · ${counts}`};
  }catch(error){
    if(error.name!=='AbortError'&&taskBulkCurrent(sequence))showTaskBulkNotice(error.message||'未能预览批量操作，请重试。');
  }finally{
    taskMutationBusy=false;
    if(state.view==='tasks')updateTaskControls();
    if(taskBulkConfirmation?.sequence===sequence)$('task-bulk-approve')?.focus();
  }
}
async function confirmTaskBulk(){
  const pending=taskBulkConfirmation;
  if(!pending||taskMutationBusy||!taskSelectionReady||taskLoadError||!taskBulkCurrent(pending.sequence))return;
  const {sequence,data,label,expiresAt}=pending;
  taskBulkConfirmation=undefined;
  if(expiresAt&&expiresAt<=Date.now()){showTaskBulkNotice('批量操作快照已过期，请重新预览确认。');return;}
  taskMutationBusy=true;updateTaskControls();
  try{
    const result=await api('/tasks/bulk','POST',data);
    taskBulkSelected.clear();
    if(taskBulkCurrent(sequence))await navigate('tasks');
    await (window.xarchiveQueue?.refresh?.(true)??overview());
    toast(`${label}完成，已处理 ${result.affected} 条，跳过 ${result.skipped} 条。`);
  }catch(error){
    if(error.name==='AbortError')return;
    if(!taskBulkCurrent(sequence)){handleError(error);return;}
    if(Number(error.status??error.statusCode)!==409){showTaskBulkNotice(error.message||'批量操作未完成，请重新预览。');return;}
    const reload=navigate('tasks');
    showTaskBulkNotice('任务状态已变化，请重新预览确认。');
    await reload;
  }finally{
    taskMutationBusy=false;if(state.view==='tasks')updateTaskControls();
  }
}
document.addEventListener('change',event=>{
  const id=event.target.dataset?.taskBulkSelect;
  if(!id||state.view!=='tasks'||taskMutationBusy||taskBulkConfirmation||!taskSelectionReady||!filteredTasks().some(task=>String(task.id)===id))return;
  if(event.target.checked&&taskBulkSelected.size>=1000){event.target.checked=false;toast('最多可选择 1000 条任务。');return;}
  if(event.target.checked)taskBulkSelected.add(id);else taskBulkSelected.delete(id);
  updateTaskControls();
});
function updateTaskControls(){
  const items=filteredTasks();selectedTask=selectedTaskId(items,selectedTask);
  const filter=JSON.stringify([taskFilter,taskQuery.trim()]);
  if(taskBulkFilter!==undefined&&taskBulkFilter!==filter){taskBulkSelected.clear();taskBulkConfirmation=taskBulkNotice=undefined;}
  taskBulkFilter=filter;
  taskBulkToolbar();
  if(taskBulkConfirmation&&(!taskBulkCurrent(taskBulkConfirmation.sequence)||!taskSelectionReady||taskLoadError))taskBulkConfirmation=undefined;
  if(taskBulkNotice&&!taskBulkCurrent(taskBulkNotice.sequence))taskBulkNotice=undefined;
  const confirmation=$('task-bulk-confirmation');
  if(confirmation){
    const pending=taskBulkConfirmation;
    confirmation.hidden=!pending&&!taskBulkNotice;
    managementText($('task-bulk-confirm-summary'),pending?.summary??taskBulkNotice?.text??'');
    managementText($('task-bulk-confirm-expiry'),pending?(pending.expiresAt?`快照有效至 ${date(pending.expiresAt/1000)}，任务状态变化后需重新预览。`:'快照短时有效，任务状态变化后需重新预览。'):'');
    $('task-bulk-confirm-expiry').hidden=$('task-bulk-approve').hidden=$('task-bulk-abandon').hidden=!pending;
    $('task-bulk-approve').disabled=taskMutationBusy;
  }
  const counts=taskCounts,labels={all:'全部',active:'进行中',confirmation:'待确认',attention:'需关注',done:'已完成'};
  document.querySelectorAll('[data-action="task-filter"]').forEach(b=>{
    const active=b.dataset.filter===taskFilter,pressed=String(active);
    b.classList.toggle('active',active);
    if(b.getAttribute?.('aria-pressed')!==pressed)b.setAttribute('aria-pressed',pressed);
    const label=`${labels[b.dataset.filter]} <span>${taskLoadError?'—':managementCount(counts[b.dataset.filter])}</span>`;
    if(b.innerHTML!==label)b.innerHTML=label;
  });
  const disabled=taskMutationBusy||!!taskBulkConfirmation||!taskSelectionReady||!!taskLoadError;
  document.querySelectorAll('[data-action="task-bulk"]').forEach(button=>button.disabled=disabled||(button.dataset.scope==='selected'?!taskBulkSelected.size:!total));
  document.querySelectorAll('[data-task-bulk-select]').forEach(input=>{input.disabled=disabled;input.checked=taskBulkSelected.has(input.dataset.taskBulkSelect);});
  const page=$('task-bulk-select-page');
  if(page){page.disabled=disabled||!items.length;managementText(page,items.length&&items.every(task=>taskBulkSelected.has(String(task.id)))?'取消全选本页':'全选本页');}
  managementText($('task-bulk-selected-count'),`处理已选（${taskBulkSelected.size} 条）`);
  updateTaskCooldown();
  if($('task-search').value!==taskQuery)$('task-search').value=taskQuery;
  managementText($('task-filter-summary'),!taskSelectionReady?(taskLoadError?'任务读取失败':'正在读取任务…'):`匹配 ${total} 项 · 本页 ${items.length} 项`);
}
let taskViewMarkup='',taskViewCards=new Map(),taskPoll;
const taskCardMarkup=()=>new Map(filteredTasks().map(r=>[r.id,taskCard(r)]));
function taskPage(cards=taskCardMarkup()){
  if(taskLoadError)return `<div class="task-message" role="alert"><h2>暂时无法读取任务</h2><p class="error">${esc(taskLoadError)}</p><button data-action="task-refresh">重新加载</button></div>`;
  if(!taskItems.length&&taskFilter==='all'&&!taskQuery)return empty('暂无下载任务','添加一条帖子或一个博主，即可在这里查看下载进度。',true);
  const blank=`<div class="task-message"><h2>没有匹配任务</h2><p class="muted">换一个名称，或清除筛选后查看其他任务。</p><button data-action="task-clear">清除筛选</button></div>`;
  return cards.size?`<section class="task-list" aria-label="下载任务列表">${[...cards.values()].join('')}</section>`:blank;
}
function rememberTaskPage(){taskViewCards=taskCardMarkup();return taskViewMarkup=taskPage(taskViewCards);}
const taskRequest=signal=>api('/tasks?'+new URLSearchParams({filter:taskFilter,q:taskQuery.trim(),limit:50,offset:state.offset||0}),'GET',undefined,signal);
function applyTaskData(data){
  taskItems=data.items;taskCounts=data.counts||{};taskCooldownUntil=data.cooldown_until||0;
  taskLoadError='';total=data.total;rows=new Map(taskItems.map(r=>[r.id,r]));taskSelectionReady=true;
}
function renderTaskContent(){if(state.view!=='tasks')return;updateTaskControls();$('content').innerHTML=rememberTaskPage();}
async function renderTasks(sequence,signal){
  taskSelectionReady=false;updateTaskControls();if(!taskItems.length)$('content').innerHTML='<p class="section-note" role="status">正在读取下载任务…</p>';
  try{const data=await taskRequest(signal);if(sequence!==renderSequence)return '';applyTaskData(data);}
  catch(error){if(sequence!==renderSequence)return '';taskItems=[];selectedTask='';taskLoadError=error.message||'请求未成功';total=0;}
  updateTaskControls();return rememberTaskPage();
}
function patchTaskList(cards,markup){
  const content=$('content'),list=content.querySelector('.task-list'),scrollY=window.scrollY;
  const focus=document.activeElement,focusedId=focus?.closest?.('[data-task-id]')?.dataset.taskId;
  let focusedCard;
  if(!list||!cards.size)content.innerHTML=markup;
  else{
    const nodes=new Map([...list.children].map(node=>[node.dataset.taskId,node]));
    let before=list.firstElementChild;
    for(const [id,html] of cards){
      let node=nodes.get(String(id));
      if(!node||taskViewCards.get(id)!==html){
        const template=document.createElement('template');template.innerHTML=html;
        const replacement=template.content.firstElementChild;
        if(node){if(node===before)before=replacement;node.replaceWith(replacement);}
        node=replacement;
      }
      if(node!==before)list.insertBefore(node,before);
      if(String(id)===focusedId)focusedCard=node;
      before=node.nextElementSibling;nodes.delete(String(id));
    }
    for(const node of nodes.values())node.remove();
  }
  if(focusedId&&document.activeElement!==focus){
    const action=focus.dataset?.action;
    const candidate=focusedCard&&(action?[...focusedCard.querySelectorAll('[data-action]')].find(button=>button.dataset.action===action):focusedCard.querySelector('.x-link'));
    (candidate||focusedCard?.querySelector('[data-action="task-select"]')||document.querySelector('[data-action="task-filter"][aria-pressed="true"]'))?.focus({preventScroll:true});
  }
  if(window.scrollY!==scrollY)window.scrollTo(0,scrollY);
}
function taskInteractionActive(){
  return !!(document.querySelector('dialog[open]')||document.activeElement?.matches?.('input,select,textarea,[contenteditable]'));
}
async function pollTaskDetail(selection){
  if(!selection||!linkedTask||selection.pending||!taskDetailCurrent(selection))return;
  selection.pending=true;
  const dialog=$('task-dialog'),current=()=>dialog.open&&taskDetailCurrent(selection)&&!taskMutationBusy;
  try{
    const {task}=await api('/tasks/'+encodeURIComponent(selection.id),'GET',undefined,selection.controller.signal);
    if(!current()||task?.id!==selection.id)return;
    linkedTask={archive_posts:linkedTask.archive_posts,...task};
    taskItems=taskItems.map(item=>item.id===task.id?linkedTask:item);
    const content=$('task-dialog-content'),allowed=taskActionFlags(linkedTask);
    for(const [selector,markup] of [['.task-detail-result',taskDetailResult(linkedTask)],['.task-detail-fields',taskDetailFields(linkedTask)]]){
      const node=content.querySelector(selector);
      if(node&&node.innerHTML!==markup)node.innerHTML=markup;
    }
    for(const button of content.querySelectorAll('[data-task-when]')){
      const hidden=!allowed[button.dataset.taskWhen];
      if(hidden&&!button.hidden&&button===document.activeElement)dialog.querySelector('[data-close]')?.focus({preventScroll:true});
      button.hidden=hidden;
    }
  }catch(error){
    if(error.status===404&&current()){
      dialog.close();clearTaskDetailSelection();toast('这条下载记录已不存在。');
    }
  }finally{selection.pending=false;}
}
async function pollTasksView(){
  if(state.view!=='tasks')return;
  updateTaskCooldown();
  if(taskMutationBusy)return;
  if($('task-dialog').open)return pollTaskDetail(taskDetailSelection);
  const sequence=renderSequence,view=state;
  if(taskPoll===sequence||!taskSelectionReady&&!taskLoadError||taskInteractionActive())return;
  taskPoll=sequence;
  try{
    const data=await taskRequest(routeController?.signal);
    if(sequence!==renderSequence||view!==state||taskMutationBusy||taskInteractionActive())return;
    const oldTotal=total;
    applyTaskData(data);updateTaskControls();
    const cards=taskCardMarkup(),markup=taskPage(cards);
    if(markup!==taskViewMarkup)patchTaskList(cards,markup);
    taskViewCards=cards;taskViewMarkup=markup;
    if(total!==oldTotal)pagination(total,50);
  }catch{/* A background failure should not hide the last usable task list. */}
  finally{if(taskPoll===sequence)taskPoll=undefined;}
}
const managementPageSize=30;
const managementFilters={bloggers:{q:'',sort:'',health:'all'},subscriptions:{q:'',sort:'',health:'all'}};
const managementSorts={
  bloggers:{featured:'精选优先',posts:'帖子最多',media:'媒体最多',size:'占用空间最大',latest_post:'最近发帖',last_success:'最近更新',name:'名称'},
  subscriptions:{featured:'星标优先',attention:'需关注优先',next:'下次执行时间',size:'占用空间',name:'名称'},
};
const managementHealth={all:'全部状态',attention:'需关注',active:'已启用',paused:'已暂停'};
function managementSort(view){
  if(view==='bloggers')return managementFilters.bloggers.sort||'featured';
  const explicit=new URLSearchParams(location.search).get('plan_order');
  return Object.hasOwn(managementSorts.subscriptions,explicit)?explicit:managementFilters.subscriptions.sort||
    (state.plan_order!=='featured'&&Object.hasOwn(managementSorts.subscriptions,state.plan_order)?state.plan_order:'next');
}
function setManagementOffset(offset){
  if(offset===(state.offset||0))return;
  const params=new URLSearchParams(location.search);
  if(offset)params.set('offset',String(offset));else params.delete('offset');
  history.replaceState(history.state,'','/?'+params);state.offset=offset;
}
const managementOffset=(count,offset)=>Math.max(0,Math.min(Math.ceil(count/managementPageSize)-1,Math.floor(offset/managementPageSize)))*managementPageSize;
async function readManagementDirectory(view,sequence,signal,directoryRows){
  const plans=view==='subscriptions',featured=!!state.featured,offset=state.offset||0;
  const {q,health}=managementFilters[view],sort=managementSort(view);
  const path='/'+view+(!plans&&featured?'?featured=true':'');
  const request=(start,limit=managementPageSize)=>api(path,'GET',undefined,signal,new URLSearchParams({q:q.trim(),sort,health,limit,offset:start}));
  const stars=plans&&featured,chunk=1000;
  let data=directoryRows?{items:[...directoryRows.values()]}:await request(stars?0:offset,stars?chunk:managementPageSize);
  if(sequence!==renderSequence)return null;
  if(data.total==null){
    // Older directory responses contain the whole list and no total.
    let items=data.items;
    if(plans)items=items.filter(s=>!featured||s.featured).sort((a,b)=>(sort==='featured'?b.featured-a.featured:0)||(sort==='name'?(a.display_name||a.user).localeCompare(b.display_name||b.user,'zh-CN'):Number(!a.enabled)-Number(!b.enabled)||a.next_run-b.next_run)||a.user.localeCompare(b.user));
    total=items.length;setManagementOffset(managementOffset(total,offset));
    rows=directoryRows||new Map(data.items.map(item=>[item.user,item]));directoryOwner=state;
    return items.slice(state.offset||0,(state.offset||0)+managementPageSize);
  }
  if(stars){
    // The subscriptions endpoint has no starred filter. Keep server sort/filter while counting the starred subset.
    const starred=data.items.filter(item=>item.featured),count=data.total;
    for(let start=chunk;start<count;start+=chunk){
      const part=await request(start,chunk);
      if(sequence!==renderSequence)return null;
      for(const item of part.items)if(item.featured)starred.push(item);
    }
    const pageOffset=managementOffset(starred.length,offset);
    data={total:starred.length,items:starred.slice(pageOffset,pageOffset+managementPageSize)};
  }else{
    const pageOffset=managementOffset(data.total,offset);
    if(pageOffset!==offset){data=await request(pageOffset);if(sequence!==renderSequence)return null;}
  }
  total=data.total;setManagementOffset(managementOffset(total,offset));
  rows=new Map(data.items.map(item=>[item.user,item]));directoryOwner=undefined;
  return data.items;
}
function managementSelect(view,field,label,options,value){
  return `<label class="management-select"><span>${label}</span><select id="management-${view}-${field}" class="inline-select" data-management-filter="${field}">${Object.entries(options).map(([key,text])=>`<option value="${key}"${value===key?' selected':''}>${text}</option>`).join('')}</select></label>`;
}
function managementDirectoryFields(view){
  const {q,health}=managementFilters[view],plans=view==='subscriptions';
  return `<div class="management-directory-fields">
    <label class="task-search management-search">${icon('search')}<input id="management-${view}-search" type="search" data-management-filter="q" maxlength="200" aria-label="${plans?'搜索订阅计划':'搜索博主'}" placeholder="搜索名称、@账号或备注" value="${esc(q)}"></label>
    ${managementSelect(view,'health','状态',plans?managementHealth:{all:'全部状态',attention:'需关注'},health)}
    ${managementSelect(view,'sort','排序',managementSorts[view],managementSort(view))}
  </div>`;
}
function managementIssue(item,link=false){
  const failures=managementNumber(item.failed_tasks),status=item.latest_task_status||item.active_task?.status;
  if(!failures&&!item.needs_attention)return '';
  const reason=item.latest_task_error||item.active_task?.error;
  const title=failures?`${managementCount(failures)} 项失败`:statuses[status]||'需关注';
  const tooltip=reason?` title="${esc(reason)}"`:'';
  return link?`<button type="button" class="management-warning" data-action="management-plan-downloads" data-user="${esc(item.user)}" aria-label="${esc(title)}，查看 @${esc(item.user)} 的下载记录"${tooltip}>${esc(title)}${icon('chevron')}</button>`
    :`<span class="management-warning"${tooltip}>${esc(title)}</span>`;
}
function managementStats(item){return `${managementCount(item.post_count)} 篇帖子 · ${managementCount(item.media_count)} 份媒体 · <strong>${formatBytes(item.media_bytes)}</strong>`;}
function managementIdentity(item,details=''){
  const user=esc(item.user),name=esc(item.display_name||item.user);
  return `<button type="button" class="directory-identity" data-action="user" data-user="${user}" title="查看 @${user} 的博主主页">
    ${avatar(item.user,item.display_name)}<span><strong>${name}</strong><small>@${user}</small>${details}</span>
  </button>`;
}
function managementStar(item,inMenu=false){
  const label=item.featured?'取消精选':'设为精选';
  return `<button type="button" class="${inMenu?'quiet':'star-button icon-button'}${item.featured?' selected':''}" data-action="feature-blogger" data-user="${esc(item.user)}" aria-label="${label} @${esc(item.user)}" aria-pressed="${!!item.featured}">${inMenu?label:icon('star')}</button>`;
}
function bloggerRow(blogger){
  return `<article class="directory-row">
    ${managementIdentity(blogger,`<small class="directory-stats">${managementStats(blogger)}</small>`)}
    ${managementStar(blogger)}${managementIssue(blogger)}
  </article>`;
}
async function loadManagementFeatured(sequence,signal){
  if(sequence!==renderSequence||state.view!=='bloggers')return;
  const panel=$('management-featured');
  if(!panel)return;
  try{
    const {items}=await api('/bloggers?featured=true&limit=12','GET',undefined,signal);
    if(sequence!==renderSequence||panel!==$('management-featured')||!items.length)return;
    panel.innerHTML=`<h2 id="directory-featured-title">精选博主</h2><ul class="directory-featured-track">${items.slice(0,12).map(item=>`<li>${managementIdentity(item)}</li>`).join('')}</ul>`;
    panel.hidden=false;
  }catch{}
}
async function renderBloggers(sequence=renderSequence,signal,directoryRows){
  const page=await readManagementDirectory('bloggers',sequence,signal,directoryRows);
  if(!page||sequence!==renderSequence)return '';
  const filtered=managementFilters.bloggers.q.trim()||managementFilters.bloggers.health!=='all';
  const showFeatured=!state.featured&&!filtered;
  if(showFeatured)setTimeout(()=>loadManagementFeatured(sequence,signal),0);
  const showcase=showFeatured?'<section id="management-featured" hidden class="directory-featured" aria-labelledby="directory-featured-title"></section>':'';
  const toolbar=`<div class="directory-toolbar">
    <div class="directory-tabs" role="group" aria-label="博主筛选">
      <button data-action="all-bloggers" aria-pressed="${!state.featured}">全部博主</button>
      <button data-action="pick-featured" aria-pressed="${!!state.featured}">精选博主</button>
    </div><small>${managementCount(total)} 位博主</small>
    ${managementDirectoryFields('bloggers')}
  </div>`;
  const list=page.length?`<div class="directory-grid">${page.map(bloggerRow).join('')}</div>`:filtered?empty('没有匹配的博主','试试其他关键词或调整状态筛选。'):empty(state.featured?'暂无精选博主':'暂无博主',state.featured?'在全部博主中点亮星标，即可在这里找到。':'添加博主账号或主页链接，开始建立归档。',!state.featured);
  return `<section class="directory-list" aria-label="人物图鉴">${showcase}${toolbar}${list}</section>`;
}
const managementBulkLabels={update_now:'批量立即更新',pause:'批量暂停',resume:'批量恢复',schedule:'批量改周期',delete:'批量移除计划'};
const managementSelectedUsers=new Set();
let managementSelectionView,managementPlanPage=[],managementBulkBusy=false,managementSearchTimer;
const planCadenceLabels={quarterly:'季度',monthly:'月更',weekly:'周更',three_days:'每三天',yearly:'年更',daily:'每日（旧）',once:'仅一次'};
const planSummaryLoading='<p class="field-help" role="status">正在读取计划分布…</p>';
const planDate=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
function managementPlanGroups(page,render){
  // Match the scheduler's fixed UTC+8 day, including already-due plans in 今天.
  const day=86400,zone=8*3600,today=Math.floor((Date.now()/1000+zone)/day)*day-zone;
  const groups=[['今天',[]],['未来 7 天',[]],['更晚',[]],['已暂停与仅一次',[]]];
  for(const plan of page){
    const next=managementNumber(plan.next_run);
    const index=!plan.enabled||plan.schedule==='once'?3:!next?2:next<today+day?0:next<today+day*8?1:2;
    groups[index][1].push(plan);
  }
  return groups.map(([title,items])=>items.length?`<section class="plan-group" aria-label="${title}"><h2>${title}</h2>${items.map(render).join('')}</section>`:'').join('');
}
async function loadManagementPlanSummary(sequence=renderSequence,signal=routeController?.signal){
  if(sequence!==renderSequence||state.view!=='subscriptions')return;
  const panel=$('management-plan-summary');
  if(!panel)return;
  const current=()=>sequence===renderSequence&&panel===$('management-plan-summary');
  panel.innerHTML=planSummaryLoading;
  try{
    // This summary describes all plans, independent of pagination, stars and search.
    const counts=Object.create(null),limit=1000;
    let paused=0,attention=0;
    for(let offset=0;;offset+=limit){
      const data=await api('/subscriptions','GET',undefined,signal,new URLSearchParams({limit,offset}));
      if(!current())return;
      for(const plan of data.items){
        if(plan.schedule==='once'||plan.enabled)counts[plan.schedule]=(counts[plan.schedule]||0)+1;
        else paused++;
        if(plan.needs_attention)attention++;
      }
      if(!data.items.length||offset+limit>=(data.total??data.items.length))break;
    }
    const distribution=Object.entries(planCadenceLabels).filter(([key])=>counts[key]).map(([key,label])=>`<span>${label} <strong>${managementCount(counts[key])}</strong></span>`);
    panel.innerHTML=`<div class="plan-summary-items">${distribution.join('')}<span>已暂停 <strong>${managementCount(paused)}</strong></span><button id="management-plan-attention" type="button" class="quiet" data-action="management-plan-attention" aria-pressed="${managementFilters.subscriptions.health==='attention'}">需关注 <strong>${managementCount(attention)}</strong></button></div>`;
  }catch(error){
    if(current()&&error.name!=='AbortError')panel.innerHTML=`<div class="plan-summary-items"><p class="error" role="alert">${esc(error.message||'暂时无法读取计划分布')}</p><button type="button" data-action="management-plan-summary-retry">重试</button></div>`;
  }
}
function managementBulkBody(action,users,schedule){
  const unique=[...new Set(users)];
  if(!unique.length)throw Error('请先选择当前页的博主');
  if(!Object.hasOwn(managementBulkLabels,action))throw Error('不支持此批量操作');
  if(action==='schedule'&&!Object.hasOwn(cadence,schedule))throw Error('请选择有效的更新周期');
  return action==='schedule'?{action,users:unique,schedule}:{action,users:unique};
}
function managementSelectionText(){return `已选择 ${managementSelectedUsers.size} 位`;}
function managementSelectPageText(){return managementPlanPage.length&&managementPlanPage.every(user=>managementSelectedUsers.has(user))?'取消全选':'全选当前页';}
function managementBulkBar(){
  const visible=managementSelectedUsers.size>0;
  return `<div id="management-bulk" class="management-bulk" data-visible="${visible}" aria-hidden="${!visible}" ${visible?'':'inert'}><div><div class="management-bulk-body">
    <strong id="management-bulk-count" role="status">${managementSelectionText()}</strong>
    <div class="actions">${Object.entries(managementBulkLabels).map(([action,label])=>`${action==='schedule'?`<select id="management-bulk-schedule" class="inline-select" aria-label="批量更新周期" ${managementBulkBusy?'disabled':''}>${scheduleOptions()}</select>`:''}<button type="button" class="${action==='delete'?'quiet danger':''}" data-action="management-plan-bulk" data-operation="${action}" ${managementBulkBusy?'disabled':''}>${label}</button>`).join('')}</div>
  </div></div></div>`;
}
function updateManagementSelection(){
  const pane=$('management-bulk'),page=$('management-select-page'),count=$('management-bulk-count');
  if(!pane||!page)return;
  const visible=managementSelectedUsers.size>0;
  pane.dataset.visible=String(visible);pane.inert=!visible;pane.setAttribute('aria-hidden',String(!visible));
  managementText(count,managementSelectionText());managementText(page,managementSelectPageText());
  page.disabled=managementBulkBusy||!managementPlanPage.length;
  document.querySelectorAll('[data-management-plan-select]').forEach(box=>{
    box.checked=managementSelectedUsers.has(box.dataset.managementPlanSelect);box.disabled=managementBulkBusy;
  });
  document.querySelectorAll('[data-action="management-plan-bulk"], #management-bulk-schedule').forEach(control=>control.disabled=managementBulkBusy);
}
async function renderSubscriptions(sequence=renderSequence,signal,directoryRows){
  const page=await readManagementDirectory('subscriptions',sequence,signal,directoryRows);
  if(!page||sequence!==renderSequence)return '';
  const sort=managementSort('subscriptions');
  state.plan_order=sort;
  // The route commits its HTML before the summary looks up its own panel.
  setTimeout(()=>loadManagementPlanSummary(sequence,signal),0);
  if(state!==managementSelectionView){managementSelectedUsers.clear();managementSelectionView=state;}
  managementPlanPage=page.map(plan=>plan.user);
  for(const user of managementSelectedUsers)if(!managementPlanPage.includes(user))managementSelectedUsers.delete(user);
  const toolbar=`<div class="plan-toolbar">
    <label class="check-label"><input id="management-plan-featured" type="checkbox" data-management-filter="featured" ${state.featured?'checked':''}>只看星标</label>
    <span class="muted small">${managementCount(total)} 项计划</span>
    <button type="button" id="management-select-page" class="quiet" data-action="management-plan-select-page" ${!page.length||managementBulkBusy?'disabled':''}>${managementSelectPageText()}</button>
    ${managementDirectoryFields('subscriptions')}
  </div>${managementBulkBar()}`;
  const renderPlan=s=>{
    const user=esc(s.user),once=s.schedule==='once',busy=planMutationBusy.has(s.user)?'disabled':'';
    const warning=managementIssue(s,true),reason=s.latest_task_error||s.active_task?.error;
    const next=managementNumber(s.next_run);
    return `<article class="plan-row plan-columns" data-plan-user="${user}">
      <div class="plan-person">
        <input class="management-plan-check" type="checkbox" data-management-plan-select="${user}" aria-label="选择 @${user}" ${managementSelectedUsers.has(s.user)?'checked':''} ${managementBulkBusy?'disabled':''}>
        ${managementIdentity(s,`<small>${managementStats(s)}</small>`)}
      </div>
      <select class="inline-select" data-plan="${user}" aria-label="${user} 更新频率" ${busy}>${scheduleOptions(s.schedule)}</select>
      <div class="plan-status">
        <span class="badge${!once&&s.enabled?' plan-enabled':''}">${once?'仅一次':s.enabled?'已启用':'已暂停'}</span>
        ${!once&&s.enabled?`<span class="muted small">${next?planDate.format(next*1000):'时间未定'}</span>`:''}
        ${warning?`<div class="management-plan-issue">${warning}${reason?`<span class="management-plan-error" title="${esc(reason)}">${esc(reason)}</span>`:''}</div>`:''}
      </div>
      <div class="actions plan-actions">
        <button class="plan-update" data-action="download-user" data-user="${user}" ${busy}>立即更新</button>
        <details class="plan-more"><summary aria-label="@${user} 的更多计划操作">更多${icon('chevron')}</summary><div class="plan-more-actions">
          ${!once?`<button class="quiet" data-action="toggle-plan" data-user="${user}" ${busy}>${s.enabled?'暂停':'恢复'}</button>`:''}
          ${managementStar(s,true)}
          <button class="quiet danger" data-action="delete-sub" data-user="${user}" ${busy}>移除计划</button>
        </div></details>
      </div>
    </article>`;
  };
  const plans=sort==='next'?managementPlanGroups(page,renderPlan):page.map(renderPlan).join('');
  const filtered=managementFilters.subscriptions.q.trim()||managementFilters.subscriptions.health!=='all';
  const list=plans?`<div class="plan-columns plan-columns-heading" aria-hidden="true"><span>博主</span><span>更新频率</span><span>状态与下次更新</span><span>操作</span></div>${plans}`:filtered?empty('没有匹配的计划','试试其他关键词或调整状态筛选。'):state.featured?empty('还没有星标计划','点亮博主旁的星号，就可以在这里单独查看。'):empty('暂无订阅计划','添加博主并选择更新周期后，可在这里调整、暂停或立即更新。',true);
  return `<section class="plan-list" aria-label="更新计划"><section id="management-plan-summary" class="plan-summary" aria-label="周期分布" aria-live="polite">${planSummaryLoading}</section>${toolbar}${list}</section><p class="section-note">排期按北京时间显示。自动更新在 08:00–18:00 开始，手动更新不受此时间限制。</p>`;
}
function managementQueueNotice(message){
  if(typeof window.xarchiveQueue?.notifyQueued==='function')window.xarchiveQueue?.notifyQueued({message});
  else toast(message);
}
async function submitManagementBulk(button){
  if(state.view!=='subscriptions'||managementBulkBusy)return;
  const action=button.dataset.operation,view=state;
  const body=managementBulkBody(action,managementPlanPage.filter(user=>managementSelectedUsers.has(user)), $('management-bulk-schedule')?.value);
  if(body.users.some(user=>planMutationBusy.has(user)))throw Error('所选计划中有正在保存的项目，请稍后再试');
  if(action==='delete'&&!confirm(`移除所选 ${body.users.length} 位博主的订阅计划？已归档的内容和文件会保留。`))return;
  managementBulkBusy=true;updateManagementSelection();
  body.users.forEach(user=>setPlanBusy(user,button,true));
  try{
    const result=await api('/subscriptions/bulk','POST',body);
    body.users.forEach(user=>managementSelectedUsers.delete(user));
    const message=`${managementBulkLabels[action]}：已处理 ${managementCount(result.affected)} 项，跳过 ${managementCount(result.skipped)} 项。`;
    if(action==='update_now')managementQueueNotice(message);
    else toast(message);
    if(state===view)await route();
  }finally{
    managementBulkBusy=false;body.users.forEach(user=>setPlanBusy(user,button,false));
    if(state.view==='subscriptions')updateManagementSelection();
  }
}
function archiveDeleteMessage(result,keepFiles=false){
  const failed=managementNumber(result.failed_files),legacy=managementCount(result.legacy_preserved);
  if(failed||result.cleanup_complete===false){
    return `归档记录已删除，但${failed?`有 ${managementCount(failed)} 个本地文件清理失败`:'部分本地文件清理未完成'}，请检查磁盘权限或文件占用。`;
  }
  const files=keepFiles?'未清理新下载文件':`清理 ${managementCount(result.deleted_files)} 份新媒体`;
  return `已删除归档记录（${files}，保留 ${legacy} 份只读旧媒体）。`;
}
function showManagementDelete(user){
  if(state.view!=='bloggers'||!rows.has(user)||$('management-delete-dialog'))return;
  const dialog=document.createElement('dialog');
  dialog.id='management-delete-dialog';dialog.className='management-delete-dialog';
  dialog.setAttribute('aria-labelledby','management-delete-title');
  dialog.innerHTML=`<form><div class="dialog-heading"><h2 id="management-delete-title">删除 @${esc(user)}</h2></div>
    <p>将取消此博主未完成的下载任务（保留历史任务记录），并移除订阅与归档记录。此操作无法撤销。</p>
    <label class="check-label"><input type="checkbox">同时删除新下载的本地文件（仅勾选时删除，只读旧媒体不会被删除）</label>
    <p class="error" role="alert" hidden></p><div class="actions"><button type="button" autofocus>保留博主</button><button class="primary management-delete-confirm" type="submit">确认删除</button></div>
  </form>`;
  const form=dialog.querySelector('form'),cancel=dialog.querySelector('[type="button"]'),
    remove=dialog.querySelector('[type="submit"]'),files=dialog.querySelector('[type="checkbox"]'),errorNode=dialog.querySelector('[role="alert"]');
  const view=state;
  cancel.onclick=()=>dialog.close();
  dialog.addEventListener('cancel',event=>{if(remove.disabled)event.preventDefault();});
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  form.onsubmit=async event=>{
    event.preventDefault();if(remove.disabled)return;
    const deleteFiles=files.checked;cancel.disabled=remove.disabled=files.disabled=true;errorNode.hidden=true;
    try{
      const result=await api(`/bloggers/${encodeURIComponent(user)}?delete_files=${deleteFiles}`,'DELETE');
      dialog.close();
      toast(archiveDeleteMessage(result,!deleteFiles));
      if(state===view)await route();
      await overview();
    }catch(error){
      if(dialog.open){errorNode.textContent=error.message||'删除失败，请重试。';errorNode.hidden=false;}else handleError(error);
    }finally{cancel.disabled=remove.disabled=files.disabled=false;}
  };
  document.body.append(dialog);dialog.showModal();
}
async function handleManagementAction(button){
  const {action,user}=button.dataset;
  if(action==='management-library-health')return openLibraryHealth();
  const tool=action?.match(/^management-(accounts|maintenance|backups)-(.+)$/);
  if(tool)return runManagementTool(tool[1],tool[2],button.dataset);
  if(action==='management-delete-blogger')return showManagementDelete(user);
  if(action==='management-storage-retry')return loadManagementStorage();
  if(action==='management-library-stats-retry')return loadManagementLibraryStats();
  if(action==='management-plan-summary-retry')return loadManagementPlanSummary();
  if(action==='management-plan-downloads')return navigate('archive',{user,tab:'downloads'});
  if(action==='management-plan-attention'&&state.view==='subscriptions'){
    const filters=managementFilters.subscriptions;
    Object.assign(filters,{q:'',health:filters.health==='attention'?'all':'attention'});
    if(state.featured)return navigate('subscriptions',{plan_order:managementSort('subscriptions')});
    return refreshManagementFilters(state,button, 'management-subscriptions-health');
  }
  if(action==='management-plan-bulk')return submitManagementBulk(button);
  if(action==='management-plan-select-page'&&state.view==='subscriptions'&&!managementBulkBusy){
    const all=managementPlanPage.every(user=>managementSelectedUsers.has(user));
    managementPlanPage.forEach(user=>all?managementSelectedUsers.delete(user):managementSelectedUsers.add(user));
    updateManagementSelection();
  }
}
async function refreshManagementFilters(view,control,focusId=control.id){
  if(state!==view)return;
  const focus=document.activeElement===control,start=control.selectionStart,end=control.selectionEnd;
  setManagementOffset(0);
  const request=keepMobileFilters(()=>route()),sequence=renderSequence;
  try{await request;}catch(error){handleError(error);}
  if(sequence!==renderSequence)return;
  if(focus&&state.view===view.view&&(!document.activeElement||document.activeElement===document.body||document.activeElement===control)){
    const next=$(focusId);
    if(!next||next===control)return;
    next.focus({preventScroll:true});if(start!=null&&end!=null)next.setSelectionRange?.(start,end);
  }
}
document.addEventListener('input',event=>{
  const input=event.target,filters=managementFilters[state.view];
  if(!filters||input.dataset?.managementFilter!=='q'||event.isComposing)return;
  filters.q=input.value;
  clearTimeout(managementSearchTimer);routeController?.abort();++renderSequence;
  const view=state;
  managementSearchTimer=setTimeout(()=>refreshManagementFilters(view,input),240);
});
document.addEventListener('change',event=>{
  const control=event.target,{managementFilter:field,managementPlanSelect:user}=control.dataset||{};
  if(user&&state.view==='subscriptions'&&!managementBulkBusy&&managementPlanPage.includes(user)){
    if(control.checked)managementSelectedUsers.add(user);else managementSelectedUsers.delete(user);
    updateManagementSelection();return;
  }
  const view=state,filters=managementFilters[view.view];
  if(!filters||!['sort','health','featured'].includes(field))return;
  clearTimeout(managementSearchTimer);
  if(field==='featured')return keepMobileFilters(()=>navigate('subscriptions',{featured:control.checked?1:0,plan_order:view.plan_order}));
  filters[field]=control.value;
  if(field==='sort'&&view.view==='subscriptions'){
    const params=new URLSearchParams(location.search);
    params.set('plan_order',control.value);
    history.replaceState(history.state,'','/?'+params);
  }
  return refreshManagementFilters(view,control);
});
function settingsHeading(title,description,focusId){
  const target=(focusId?` id="${esc(focusId)}"`:'')+' tabindex="-1"';
  return `<header class="settings-heading"><h2${target}>${title}</h2>${description?`<p>${description}</p>`:''}</header>`;
}
function settingStatus(configured,ready,missing){
  return `<span class="setting-status" data-connected="${!!configured}">${configured?ready:missing}</span>`;
}
function managementConnectionPanel(section){
  return `<section class="management-connection-test" aria-labelledby="management-connection-heading">
    <div class="management-connection-head"><div><h3 id="management-connection-heading">连接测速</h3><p class="field-help">测试新填的${section==='account'?' Cookie':'代理'}，留空使用服务器已保存的配置。${section==='updates'?'勾选清除代理时测试直连。':''}测试不会保存设置。</p></div>
      <button id="management-connection-test" type="button">测试当前连接</button></div>
    <div id="management-connection-result" class="management-connection-result" role="status" aria-live="polite">尚未测试</div>
  </section>`;
}
function managementConnectionResult(data){
  const name=data.screen_name&&data.authenticated?' @'+data.screen_name:'',latency=(data.cookie_configured||data.proxy_configured)?`${managementCount(data.latency_ms)} ms`:'—';
  const tip=data.authenticated?'如果下载仍失败，请到下载页查看具体错误。'
    :data.ok?'如需访问登录可见的帖子，请在 X 登录页配置 Cookie。'
    :data.cookie_configured?'检查 Cookie 是否有效，确认代理或服务器能访问 X。':'检查代理地址和出站网络，或在 X 登录页填写 Cookie。';
  return `<strong>${esc(data.message||(data.ok?'连接正常':'连接未通过'))}</strong><dl><div><dt>响应延迟</dt><dd>${latency}</dd></div><div><dt>X 登录</dt><dd>${data.authenticated?'已登录'+esc(name):'未验证登录'}</dd></div><div><dt>网络路径</dt><dd>${data.proxy_configured?'下载代理':'直连'}</dd></div></dl><p class="field-help">${tip}</p>`;
}
function bindManagementConnection(section){
  const button=$('management-connection-test'),result=$('management-connection-result');
  if(!button||!result)return;
  button.onclick=async()=>{
    if(button.disabled)return;
    const body={},current=()=>result===$('management-connection-result');
    if(section==='account'){
      const cookie=$('cookies')?.value;
      if(cookie?.trim())body.cookies=cookie;
    }else{
      const proxy=$('proxy')?.value?.trim();
      if($('clear-proxy')?.checked)body.use_saved_proxy=false;
      else if(proxy)body.x_proxy=proxy;
    }
    button.disabled=true;result.dataset.state='pending';result.textContent='正在测试 X 连接…';
    try{
      const data=await api('/settings/test-connection','POST',body,routeController?.signal);
      if(current()){result.dataset.state=data.ok?'success':'failure';result.innerHTML=managementConnectionResult(data);}
    }catch(error){
      if(current()&&error.name!=='AbortError'){
        result.dataset.state='failure';result.innerHTML=`<strong>连接测试失败</strong><p class="field-help">${esc(error.message||'请检查输入和网络后重试。')}</p>`;
      }
    }finally{button.disabled=false;}
  };
}
function accountSettings(){
  return settingsHeading('X 登录状态','使用已登录的 X 账号读取有权限访问的帖子。')+`
    <div class="settings-body">
      <form id="settings-form">
        <label for="cookies">X Cookie ${settingStatus(settings.cookie_configured,'已保存','未设置')}</label>
        <textarea id="cookies" autocomplete="off" spellcheck="false" aria-describedby="cookie-help" placeholder="粘贴 Cookie 请求头或 cookies.txt 内容"></textarea>
        <p id="cookie-help" class="field-help">留空保留原值。已保存的 Cookie 仅在服务器上使用。勾选清除后，保存才会清除 Cookie。</p>
        <label class="check-label"><input id="clear-cookies" type="checkbox">清除当前 Cookie</label>
        <div class="settings-save"><button class="primary" type="submit">保存</button></div>
      </form>
      ${managementConnectionPanel('account')}
    </div>${managementToolPanel('accounts','多账号 Cookie 池','在这里添加备用账号并查看各账号的登录状态。已保存的 Cookie 不会回显。')}`;
}
function downloadSettings(){
  return settingsHeading('抓取与代理','设置后台下载使用的网络与任务超时，核对当前采集规则。')+`
    <div class="settings-body">
      <form id="settings-form">
        <div class="settings-field">
          <label for="proxy">下载代理 ${settingStatus(settings.proxy_configured,'已配置','未配置')}</label>
          <input id="proxy" type="password" maxlength="2048" autocomplete="off" aria-describedby="proxy-help" placeholder="http://代理地址:端口">
          <p id="proxy-help" class="field-help">支持 HTTP 和 HTTPS 地址。留空保留当前配置。</p>
          <label class="check-label"><input id="clear-proxy" type="checkbox">清除当前代理</label>
        </div>
        ${Number.isInteger(settings.timeout_minutes)?`<label for="capture-timeout">单项抓取超时（分钟）</label><input type="number" id="capture-timeout" min="0" max="1440" step="1" value="${settings.timeout_minutes}" required><p class="field-help">0 表示不设超时。</p>`:''}
        <div class="settings-save"><button class="primary" type="submit">保存</button></div>
      </form>
      ${managementConnectionPanel('updates')}
      <section id="capture-rules" class="connection" tabindex="-1"><h3>当前采集策略</h3>
        <p class="field-help">旧入口默认使用智能抓取。总帖数不超过 300 时保留可读取的帖子，总数更大或未知时优先含媒体帖子，超过 1,000 条时询问下载范围。</p>
        <p class="field-help">人物档案的规则是排除直接回复和纯转发，保留原创、长帖和作者自己的引用正文。当前服务端不支持在这里全局修改这些规则。</p></section>
    </div>`;
}
function managementScheduleSettings(){
  const {start='08:00',end='18:00'}=settings.work_window||{};
  return settingsHeading('调度与限流','默认周期用于新计划，不会修改已有计划或解除暂停。')+`
    <div class="settings-body"><form id="settings-form">
      <label for="default-schedule">新博主的默认更新频率</label><select id="default-schedule" aria-describedby="schedule-help">${scheduleOptions(settings.default_schedule)}</select>
      <p id="schedule-help" class="field-help">月、季度和年按日历计算。保存后下次新建计划时生效。</p>
      <div class="settings-save"><button class="primary" type="submit">保存</button></div>
    </form><section id="schedule-window" class="connection" tabindex="-1"><h3>自动工作窗口</h3><p class="field-help">${esc(settings.timezone==='Asia/Shanghai'||!settings.timezone?'北京时间':settings.timezone)} ${esc(start)}–${esc(end)}。手动更新只入队，不缩短服务端冷却。工作窗口与限流阈值当前只读。</p></section>
    <section id="schedule-cooldown" class="connection" tabindex="-1"><h3>限流状态</h3><p class="field-help">${settings.cooldown_until>Date.now()/1000?`共享冷却至 ${esc(date(settings.cooldown_until))}。`:'当前没有共享冷却。单账号冷却可在账号组查看。'}</p></section></div>`;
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
        <div class="settings-save actions"><button class="primary" type="submit">保存连接密码</button>${configured?'<button class="quiet danger" id="clear-connection-password" type="button">清空连接密码</button>':''}</div>
      </form>
      <section class="connection">
        <h3>浏览器脚本</h3>
        <a class="install-script" href="/integrations/xarchive.user.js" target="_blank" rel="noopener">安装 / 更新脚本猫脚本 ${icon('external')}</a>
        <label for="server-origin">归档网站地址</label>
        <input id="server-origin" value="${esc(location.origin)}" readonly>
        <p class="field-help">安装后刷新 X。在拾存浮窗的「连接设置」填写本站地址及连接密码，点击「验证并保存」。</p>
      </section>
      <details id="scriptcat-clients" class="connection" tabindex="-1"><summary>旧版连接管理（${clients.length}）</summary><p class="field-help">${clients.length?'已授权的旧连接仍可使用，也可以单独撤销。':'当前没有旧客户端令牌。'}</p>${oldClients}</details>
    </div>`;
}
const libraryStatsLoading='<p class="field-help" role="status">正在读取全库统计…</p>';
const storageLoading='<p class="field-help" role="status">正在读取存储空间…</p>';
function storageSettings(){
  return settingsHeading('资料库与存储','查看全库收录、媒体空间和备份位置。')+`
    <section class="settings-body management-library" aria-labelledby="library-stats-title"><h3 id="library-stats-title">全库统计</h3><div id="management-library-stats" aria-live="polite" tabindex="-1">${libraryStatsLoading}</div></section>
    <section id="management-storage" class="settings-body management-storage" aria-label="存储空间" aria-live="polite" tabindex="-1">${storageLoading}</section>
    ${managementToolPanel('maintenance','媒体巡检与重复文件清理','检查归档媒体。重新下载和硬链接去重仅操作可写的新下载文件。')}
    ${managementToolPanel('backups','数据库热备快照','备份期间服务继续运行。快照仅含数据库，不包含媒体文件。')}
    <dl class="storage-facts">
      <div><dt>下载引擎</dt><dd>gallery-dl ${esc(settings.engine_version)}</dd></div>
      <div><dt>数据位置</dt><dd><code>${esc(settings.data_dir)}</code></dd></div>
      <div id="storage-legacy" tabindex="-1"><dt>旧媒体卷</dt><dd>${settings.legacy_attached?'已配置，只读':'未配置'}</dd></div>
    </dl>
    <div class="settings-body backup-note"><p>${settings.legacy_attached?'备份时请同时保留旧媒体目录和当前数据目录。':'备份整个数据目录即可保留当前归档。'} 订阅、登录设置、书签、标签和备注都保存在当前数据目录中。</p></div>`;
}
function managementLibraryOverview(data){
  const fields={posts:'帖子',media:'媒体',bloggers:'博主',subscriptions:'订阅计划'};
  return `<dl class="library-stats-grid">${Object.entries(fields).map(([key,label])=>`<div><dt>${label}</dt><dd>${data[key]==null?'—':managementCount(data[key])}</dd></div>`).join('')}</dl>`;
}
function managementStorageOverview(data){
  const downloads=managementNumber(data.downloads_bytes),legacy=managementNumber(data.legacy_bytes),used=downloads+legacy;
  const fresh=used?Math.round(downloads/used*1000)/10:0,old=used?Math.round(1000-fresh*10)/10:0;
  const top=(data.top_bloggers||[]).slice(0,20).map((item,index)=>{
    const user=esc(item.user),legacyBytes=managementNumber(item.legacy_bytes),bytes=managementNumber(item.media_bytes);
    return `<li><span class="storage-rank" aria-hidden="true">${index+1}</span>
      <button class="directory-identity" data-action="user" data-user="${user}" aria-label="查看 @${user} 的归档">${avatar(item.user,item.display_name)}<span><strong>${esc(item.display_name||item.user)}</strong><small>@${user} · ${managementCount(item.post_count)} 篇帖子 · ${managementCount(item.media_count)} 份媒体</small></span></button>
      <div class="storage-breakdown"><strong>${formatBytes(bytes)}</strong><small>新下载 ${formatBytes(bytes-legacyBytes)} · 只读旧媒体 ${formatBytes(legacyBytes)}</small></div></li>`;
  }).join('');
  return `<div class="storage-overview"><div class="storage-totals"><h3>已索引媒体体积</h3><strong>${formatBytes(data.total_bytes)}</strong><span>${managementCount(data.total_media)} 份媒体</span></div>
    <progress class="storage-share-bar" aria-label="新下载媒体占比" aria-valuetext="${used?`新下载 ${fresh}%，只读旧媒体 ${old}%`:'暂无已索引媒体'}" value="${downloads}" max="${used||1}"${used?'':' data-empty'}></progress>
    <dl class="storage-legend"><div><dt>新下载</dt><dd>${formatBytes(downloads)} <span>${fresh}%</span></dd></div><div><dt>只读旧媒体</dt><dd>${formatBytes(legacy)} <span>${old}%</span></dd></div></dl>
  </div><div class="storage-leaders"><h3>空间占用 Top 20 博主</h3>${top?`<ol>${top}</ol>`:'<p class="field-help">暂无归档媒体。</p>'}</div>`;
}
async function loadManagementSettingsPanel(id,path,loading,render,fallback){
  const panel=$(id),sequence=renderSequence;
  if(!panel||state.view!=='settings'||managementSettingsGroup()!=='storage')return;
  panel.innerHTML=loading;
  const current=()=>sequence===renderSequence&&panel===$(id);
  try{const data=await api(path,'GET',undefined,routeController?.signal);if(current())panel.innerHTML=render(data);}
  catch(error){if(current()&&error.name!=='AbortError')panel.innerHTML=`<p class="error" role="alert">${esc(error.message||fallback)}</p><button type="button" data-action="${id}-retry">重试</button>`;}
}
function loadManagementLibraryStats(){
  return loadManagementSettingsPanel('management-library-stats','/stats',libraryStatsLoading,managementLibraryOverview,'暂时无法读取全库统计');
}
function loadManagementStorage(){
  return loadManagementSettingsPanel('management-storage','/storage/summary',storageLoading,managementStorageOverview,'暂时无法读取存储空间');
}

const managementToolSpecs={
  accounts:{section:'accounts',path:'/accounts',render:managementAccounts,act:managementAccountAction,
    fallback:'账号池暂不可用。主账号表单仍可使用。'},
  maintenance:{section:'storage',path:'/maintenance/report',render:managementScan,act:managementScanAction,
    running:data=>data?.status==='running',fallback:'暂时无法读取媒体巡检。'},
  backups:{section:'storage',path:'/backups',render:managementBackups,act:managementBackupAction,
    running:data=>data?.task?.running,fallback:'暂时无法读取数据库热备。'}
};
const managementToolViews=new Map();
function managementToolPanel(kind,title,description){
  return `<section id="management-${kind}" class="settings-body management-tool" aria-labelledby="management-${kind}-title" tabindex="-1">
    <h3 id="management-${kind}-title">${title}</h3><p class="field-help">${description}</p>
    ${kind==='maintenance'?'<div class="management-tool-actions"><button type="button" data-action="management-library-health">只读资料库巡检</button></div>':''}
    <div id="management-${kind}-content"><p class="field-help" role="status">正在读取…</p></div>
    <p id="management-${kind}-status" class="management-tool-status" role="status"></p></section>`;
}
function managementToolCurrent(view){
  return managementToolViews.get(view.kind)===view&&view.sequence===renderSequence&&!view.signal?.aborted&&view.panel===$(`management-${view.kind}-content`);
}
function managementToolMessage(view,message,error=false){
  if(!managementToolCurrent(view))return;
  view.status.textContent=message;
  view.status.dataset.error=String(error);
}
function renderManagementTool(view){
  if(managementToolCurrent(view))view.panel.innerHTML=view.spec.render(view.data,view);
}
function loadManagementTool(kind){
  const spec=managementToolSpecs[kind],panel=$(`management-${kind}-content`);
  if(!panel||state.view!=='settings'||managementSettingsGroup()!==spec.section)return;
  clearTimeout(managementToolViews.get(kind)?.timer);
  const view={kind,spec,panel,status:$(`management-${kind}-status`),sequence:renderSequence,signal:routeController?.signal,read:0};
  managementToolViews.set(kind,view);
  view.signal?.addEventListener('abort',()=>clearTimeout(view.timer),{once:true});
  return refreshManagementTool(view);
}
async function refreshManagementTool(view){
  if(!managementToolCurrent(view))return;
  clearTimeout(view.timer);
  const read=++view.read,current=()=>managementToolCurrent(view)&&view.read===read;
  try{
    const data=await api(view.spec.path,'GET',undefined,view.signal);
    if(!current())return;
    view.data=data;view.ready=true;
    renderManagementTool(view);
    if(view.pendingBackup&&!data?.task?.running&&data?.task?.finished_at){
      view.pendingBackup=false;
      managementToolMessage(view,data.task.error?'热备未完成。':'热备已完成。',Boolean(data.task.error));
    }
    if(view.spec.running?.(data))view.timer=setTimeout(()=>refreshManagementTool(view),1800);
  }catch(error){
    if(!current()||error.name==='AbortError')return;
    view.ready=false;
    view.panel.innerHTML=`<p class="field-help">${view.spec.fallback}</p><button type="button" data-action="management-${view.kind}-retry">重试</button>`;
  }
}
async function runManagementTool(kind,operation,data){
  const view=managementToolViews.get(kind);
  if(!view||!managementToolCurrent(view)||view.busy)return;
  if(operation==='retry')return refreshManagementTool(view);
  if(!view.ready)return;
  view.busy=true;view.panel.setAttribute('aria-busy','true');
  try{await view.spec.act(view,operation,data);}
  catch(error){if(error.name!=='AbortError')managementToolMessage(view,error.message||'暂时无法完成，请重试。',true);}
  finally{view.busy=false;view.panel.setAttribute('aria-busy','false');}
}

function managementAccountStatus(account){
  if(!account.enabled)return ['','已停用'];
  if(!account.configured)return ['','未配置'];
  if(account.cooldown_until>Date.now()/1000)return ['retry',`冷却中 · ${date(account.cooldown_until)} 恢复`];
  if(account.auth_state==='invalid')return ['failed','失效'];
  return account.auth_state==='ok'?['succeeded','有效']:['','未验证'];
}
function managementAccounts(data){
  const rows=(data.items||[]).map(account=>{
    const id=esc(account.id),[tone,status]=managementAccountStatus(account);
    return `<li class="management-tool-row"><div><strong>${esc(account.label)}</strong>${account.is_primary&&account.label!=='主账号'?' <span class="badge">主账号</span>':''}
      <small>${account.screen_name?`@${esc(account.screen_name)} · `:''}优先级 ${managementCount(account.priority)}</small></div><span class="badge ${tone}">${esc(status)}</span>
      <div class="management-tool-actions"><button type="button" data-action="management-accounts-test" data-id="${id}"${!account.enabled||!account.configured?' disabled':''}>测试</button>
      <details><summary aria-label="管理 ${esc(account.label)}">管理</summary><div class="management-tool-actions">
        <button type="button" data-action="management-accounts-edit" data-id="${id}">编辑账号</button>
        <button type="button" data-action="management-accounts-cookie" data-id="${id}">更新 Cookie</button>
        <button type="button" data-action="management-accounts-toggle" data-id="${id}">${account.enabled?'停用':'启用'}</button>
        ${account.is_primary?'':`<button class="quiet danger" type="button" data-action="management-accounts-delete" data-id="${id}">删除</button>`}
      </div></details></div></li>`;
  }).join('');
  return `${rows?`<ul class="management-tool-list">${rows}</ul>`:'<p class="field-help">尚无账号。</p>'}
    <div class="management-tool-actions"><button type="button" data-action="management-accounts-add">添加备用账号</button></div>`;
}
function editManagementAccount(view,account){
  const base=view.spec.path,path=account?`${base}/${encodeURIComponent(account.id)}`:base;
  showEdit(account?'更新 Cookie · '+account.label:'添加备用账号',`${account?'':'<label for="management-account-label">账号名称</label><input id="management-account-label" maxlength="100" required>'}
    <label for="management-account-cookie">X Cookie</label><textarea id="management-account-cookie" maxlength="100000" autocomplete="off" spellcheck="false" required></textarea>
    <p class="field-help">支持 Cookie 请求头或 cookies.txt 内容。保存后不会回显。</p>`,async()=>{
      const input=$('management-account-cookie'),cookies=input.value.trim();
      if(!cookies)throw Error('请粘贴 X Cookie');
      const label=account?null:$('management-account-label').value.trim();
      if(!account&&!label)throw Error('请填写账号名称');
      await api(path,account?'PATCH':'POST',account?{cookies}:{label,cookies},view.signal);
      input.value='';
    });
  const input=$('management-account-cookie');
  $('edit-dialog')?.addEventListener?.('close',()=>{input.value='';},{once:true});
}
async function managementAccountAction(view,operation,{id}){
  if(operation==='add')return editManagementAccount(view);
  const account=view.data.items?.find(item=>item.id===id);
  if(!account)return;
  const path=`${view.spec.path}/${encodeURIComponent(id)}`;
  if(operation==='cookie')return editManagementAccount(view,account);
  if(operation==='edit')return showEdit('编辑账号',`<label for="management-account-name">名称</label><input id="management-account-name" maxlength="100" value="${esc(account.label)}" required>
    <label for="management-account-priority">优先级</label><input type="number" min="0" step="1" id="management-account-priority" value="${managementNumber(account.priority)}" required>`,()=>{
    const label=$('management-account-name').value.trim(),priority=Number($('management-account-priority').value);
    if(!label||!Number.isSafeInteger(priority)||priority<0)throw Error('请填写有效的名称与优先级');
    return api(path,'PATCH',{label,priority},view.signal);
  });
  if(operation==='test'&&account.enabled&&account.configured){
    const started=Date.now();
    managementToolMessage(view,'正在测试账号…');
    try{
      const result=await api(path+'/test','POST',undefined,view.signal);
      managementToolMessage(view,result.ok?`测试通过 · ${managementCount(result.latency_ms??(Date.now()-started))} ms${result.screen_name?' · @'+result.screen_name:''}`:'暂未验证登录',!result.ok);
    }finally{await refreshManagementTool(view);}
  }else if(operation==='toggle'){
    await api(path,'PATCH',{enabled:!account.enabled},view.signal);
    managementToolMessage(view,account.enabled?'账号已停用。':'账号已启用。');
    await refreshManagementTool(view);
  }else if(operation==='delete'&&!account.is_primary&&confirm(`删除账号「${account.label}」及其保存的 Cookie？`)){
    await api(path,'DELETE',undefined,view.signal);
    managementToolMessage(view,'备用账号已删除。');
    await refreshManagementTool(view);
  }
}

const libraryHealthPath='/maintenance/library-health';
const libraryHealthKinds={missing:'缺失文件',zero:'零字节文件',orphan:'未索引候选',invalid:'无效引用'};
const libraryHealthSources={downloads:'新下载',legacy:'旧归档'};
const libraryHealthReasons={
  not_configured:'未配置', root_unavailable:'目录不可访问', legacy_unverified:'旧卷未挂载、已断开或无法验活',
  active_authors:'跳过正在下载的作者', active_scope_unknown:'当前无法确认活跃下载范围',
  unsafe_scope:'范围不安全', mount_status_unavailable:'无法确认挂载边界', root_changed:'目录已切换',
  inventory_changed:'文件在检查中变化', index_changed:'数据库在检查中变化',
  hardlinks_skipped:'跳过无法证实的硬链接', links_skipped:'跳过链接或重解析点', alias_unverified:'存在无法核实的别名或无效路径',
  inventory_unavailable:'无法完整读取文件目录', reference_unavailable:'部分引用无法读取', reference_limit:'达到引用上限',
  entry_limit:'达到遍历上限', candidate_limit:'达到候选上限', time_limit:'达到时限',
};
let libraryHealthDialog;

function renderLibraryHealth(data){
  if(!data||data.status==='running')return '<p role="status">正在只读巡检…关闭窗口不会中断后台检查。</p><progress class="management-tool-progress" aria-label="巡检进行中"></progress>';
  const restart='<button type="button" data-library-health="start">重新巡检</button>';
  if(data.status!=='completed'||!data.report)return `<p class="error" role="status">巡检未完成，请重试。</p><div class="management-tool-actions">${restart}</div>`;
  const {roots={},issues=[],truncated,samples_omitted,references_checked,files_checked,duration_ms}=data.report;
  const coverages=Object.entries(libraryHealthSources).map(([key,label])=>{
    const scope=roots[key],reason=(scope?.reasons||[]).map(value=>libraryHealthReasons[value]||'范围不确定').join('、');
    const cover=scope?.coverage==='complete'?'已查完':scope?.coverage==='partial'?'部分检查':'已跳过';
    return `<li>${label} · ${cover}${reason?`（${reason}）`:''}</li>`;
  }).join('');
  const cards=Object.entries(libraryHealthKinds).map(([kind,label])=>`<div><dt>${label}</dt>${Object.entries(libraryHealthSources).map(([key,source])=>{
    const scope=roots[key],value=scope?.counts?.[kind];
    const count=value==null?'未判定':managementCount(value)+(scope.coverage==='complete'?'':'（仅已查范围）');
    return `<dd>${source} ${count}</dd>`;
  }).join('')}</div>`).join('');
  const details=Object.entries(libraryHealthKinds).map(([kind,label])=>{
    const examples=issues.filter(row=>row.kind===kind);
    return examples.length?`<details class="library-health-details"><summary>${label} · ${managementCount(examples.length)} 条样例</summary><ol>${examples.map(row=>
      `<li>${libraryHealthSources[row.source]||'储存卷'} · ${row.path?`<code>${esc(row.path)}</code>`:'路径不显示'}${row.media_id!=null?` · 媒体 #${esc(row.media_id)}`:''}</li>`).join('')}</ol></details>`:'';
  }).join('');
  return `<p role="status">已检查 ${managementCount(references_checked)} 条引用、${managementCount(files_checked)} 个磁盘媒体，耗时 ${(managementNumber(duration_ms)/1000).toFixed(2)} 秒。</p>
    <ul class="field-help">${coverages}</ul><dl class="library-health-summary">${cards}</dl>
    ${truncated?'<p class="field-help">达到扫描限制，所示计数仅代表部分范围，“未判定”不等于零。</p>':''}
    ${samples_omitted?'<p class="field-help">问题样例有限，未全部列出。</p>':''}
    <p class="field-help">未索引文件是待复核候选，不能据此删除。本报告不检查视频或图片内容。</p>${details}
    <div class="management-tool-actions">${restart}<button type="button" data-library-health="copy">复制报告</button>
    <button type="button" data-library-health="export">下载 JSON</button></div>`;
}

function libraryHealthCurrent(view){
  return libraryHealthDialog===view&&view.dialog.open&&!view.abort.signal.aborted;
}
async function loadLibraryHealth(view,method='GET',startIfIdle=false){
  if(!libraryHealthCurrent(view)||view.pending)return;
  const {abort,content}=view;
  clearTimeout(view.timer);
  view.pending=true;
  try{
    let data=await api(libraryHealthPath,method,undefined,abort.signal);
    if(!libraryHealthCurrent(view))return;
    if(data?.status==='idle'&&startIfIdle)data=await api(libraryHealthPath,'POST',undefined,abort.signal);
    if(!libraryHealthCurrent(view))return;
    view.report=data?.status==='completed'?data.report:null;
    content.innerHTML=renderLibraryHealth(data);
    if(data?.status==='running')view.timer=setTimeout(()=>loadLibraryHealth(view),1000);
  }catch(error){
    if(libraryHealthCurrent(view)&&error.name!=='AbortError'){
      view.report=null;
      content.innerHTML='<p class="error" role="alert">未完成读取，请重试。</p><button type="button" data-library-health="retry">重试</button>';
    }
  }finally{
    view.pending=false;
  }
}

function openLibraryHealth(){
  if(libraryHealthDialog?.dialog.open)return;
  const dialog=document.createElement('dialog'),abort=new AbortController(),routeSignal=routeController?.signal;
  dialog.className='library-health-dialog';
  dialog.setAttribute('aria-labelledby','library-health-title');
  dialog.innerHTML=`<div class="dialog-heading"><h2 id="library-health-title">只读资料库巡检</h2><button type="button" data-library-health="close" autofocus>关闭</button></div>
    <div data-library-health-content>${renderLibraryHealth(null)}</div><p class="field-help" data-library-health-message role="status"></p>`;
  const view={dialog,abort,content:dialog.querySelector('[data-library-health-content]')};
  libraryHealthDialog=view;
  const stop=()=>{clearTimeout(view.timer);abort.abort();};
  const close=()=>{stop();if(dialog.open)dialog.close();};
  routeSignal?.addEventListener('abort',close,{once:true});
  dialog.addEventListener('cancel',stop,{once:true});
  dialog.addEventListener('close',()=>{
    stop();routeSignal?.removeEventListener('abort',close);
    if(libraryHealthDialog===view)libraryHealthDialog=null;
    dialog.remove();
  },{once:true});
  dialog.onclick=event=>{
    const action=event.target.closest('[data-library-health]')?.dataset.libraryHealth;
    if(action==='close')close();
    else if(action)runLibraryHealthAction(action);
  };
  document.body.append(dialog);
  dialog.showModal();
  return loadLibraryHealth(view,'GET',true);
}

async function runLibraryHealthAction(action){
  const view=libraryHealthDialog;
  if(!view||!libraryHealthCurrent(view)||view.pending)return;
  const note=view.dialog.querySelector('[data-library-health-message]');
  if(action==='start'||action==='retry'){
    view.report=null;
    note.textContent='';
    view.content.innerHTML=renderLibraryHealth(null);
    return loadLibraryHealth(view,action==='start'?'POST':'GET',action==='retry');
  }
  if(!view.report)return;
  const text=JSON.stringify(view.report,null,2);
  if(action==='copy'){
    try{
      await navigator.clipboard.writeText(text);
      if(libraryHealthCurrent(view))note.textContent='已复制本次报告。';
    }catch{
      if(!libraryHealthCurrent(view))return;
      // The private site can run on plain HTTP, where navigator.clipboard is unavailable.
      const active=document.activeElement,field=document.createElement('textarea');
      field.readOnly=true;field.value=text;
      field.setAttribute('aria-label','巡检报告文本');
      view.dialog.append(field);field.select();
      let copied=false;
      try{copied=document.execCommand?.('copy')===true;}catch{}
      field.remove();active?.focus({preventScroll:true});
      note.textContent=copied?'已复制本次报告。':'无法访问剪贴板，请下载 JSON。';
    }
  }else if(action==='export'){
    const url=URL.createObjectURL(new Blob([text],{type:'application/json'})),link=document.createElement('a');
    try{
      link.href=url;link.download='xarchive-library-health.json';
      document.body.append(link);link.click();
      note.textContent='已发起本地下载。';
    }finally{
      link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
  }
}

function managementRepairIds(report){
  return (report.anomalies||[]).filter(item=>item.source==='downloads'&&['missing','zero','corrupt'].includes(item.status)).map(item=>item.media_id);
}
function managementScan(report,view){
  const running=report?.status==='running';
  const controls=`<div class="management-tool-actions"><button type="button" data-action="management-maintenance-scan" data-mode="quick"${running?' disabled':''}>快速巡检</button>
    <button type="button" data-action="management-maintenance-scan" data-mode="deep"${running?' disabled':''}>深度巡检（含重复检测）</button></div>`;
  if(!report)return controls+'<p class="field-help">暂无巡检报告。</p>';
  if(running){
    const total=managementNumber(report.total),scanned=managementNumber(report.scanned),checking=report.mode==='deep'&&total&&scanned>=total;
    return controls+`<p class="field-help" role="status">${checking?'正在核对重复内容':`正在${report.mode==='deep'?'深度':'快速'}巡检${total?` · 已扫描 ${managementCount(scanned)} / ${managementCount(total)}`:''}`}…</p>
      <progress class="management-tool-progress" aria-label="媒体巡检进度"${total&&!checking?` value="${Math.min(scanned,total)}" max="${total}"`:''}></progress>`;
  }
  if(report.status!=='completed')return controls+`<p class="error" role="status">${esc(report.error||'巡检未完成，请重试。')}</p>`;
  const summary=Object.entries({downloads:'新下载',legacy:'只读旧媒体'}).map(([source,label])=>{
    const counts=report.summary?.[source]||{};
    const unreadable=managementNumber(counts.inaccessible)+managementNumber(counts.unavailable);
    return `<div><dt>${label}</dt><dd>正常 ${managementCount(counts.ok)} · 缺失 ${managementCount(counts.missing)} · 损坏 ${managementCount(managementNumber(counts.zero)+managementNumber(counts.corrupt))}${unreadable?` · 无法检查 ${managementCount(unreadable)}`:''}</dd></div>`;
  }).join('');
  const preview=view.preview?.report_id===report.job_id?view.preview:null;
  const plan=preview?.plan||[];
  const duplicate=report.mode==='deep'?`<p class="field-help">重复文件 ${managementCount(report.duplicate_group_total)} 组 · 巡检时预计可释放 ${formatBytes(report.reclaimable_bytes)}${report.duplicate_groups_truncated?' · 仅展示部分组':''}。</p>`:'';
  return controls+`<dl class="management-tool-facts">${summary}</dl>
    ${report.legacy_warning?`<p class="management-tool-warning" role="status">${esc(report.legacy_warning)}</p>`:''}${duplicate}
    ${report.anomalies_truncated?'<p class="field-help">异常较多，本报告只能修复已列出的新下载文件。</p>':''}
    <div class="management-tool-actions">
    ${managementRepairIds(report).length?'<button type="button" data-action="management-maintenance-repair">一键重新入队修复</button>':''}
    ${report.mode==='deep'&&report.reclaimable_bytes>0&&view.dedupeDone!==report.job_id?'<button type="button" data-action="management-maintenance-preview">预览去重</button>':''}</div>
    ${preview?`<div class="management-tool-preview"><strong>去重预览</strong><p class="field-help">可合并 ${managementCount(plan.length)} 份新下载文件，预计释放 ${formatBytes(preview.reclaimable_bytes)}，跳过 ${managementCount(preview.skipped?.length)} 项。</p>
    ${plan.length?`<ul>${plan.slice(0,8).map(item=>`<li>${esc(item.path||'媒体 '+item.media_id)}</li>`).join('')}${plan.length>8?'<li>仅列出前 8 份</li>':''}</ul>`:''}
    ${plan.length&&preview.reclaimable_bytes>0?'<p class="field-help">使用硬链接合并，只读旧媒体不会被修改。</p><button type="button" data-action="management-maintenance-execute">执行安全去重</button>':''}</div>`:''}`;
}
async function managementScanAction(view,operation,{mode}){
  const report=view.data;
  if(operation==='scan'&&report?.status!=='running'&&['quick','deep'].includes(mode)){
    await api('/maintenance/scan','POST',{mode},view.signal);
    view.preview=null;managementToolMessage(view,'');
    return refreshManagementTool(view);
  }
  if(report?.status!=='completed')return;
  const report_id=report.job_id;
  if(operation==='repair'){
    const media_ids=managementRepairIds(report);
    if(!media_ids.length)return;
    const result=await api('/maintenance/repair','POST',{report_id,media_ids},view.signal);
    const added=result.queued_tasks?.length||0,existing=result.existing_tasks?.length||0;
    const message=`新入队 ${added} 项，已在队列 ${existing} 项，跳过 ${result.skipped?.length||0} 项。`;
    managementToolMessage(view,message);
    if(managementToolCurrent(view)&&(added||existing))window.xarchiveQueue?.notifyQueued?.({message});
  }else if(report.mode==='deep'&&report.reclaimable_bytes>0&&view.dedupeDone!==report_id){
    if(operation==='preview'){
      const result=await api('/maintenance/dedupe','POST',{report_id,execute:false},view.signal);
      view.preview={...result,report_id};managementToolMessage(view,'');renderManagementTool(view);
    }else if(operation==='execute'&&view.preview?.report_id===report_id&&view.preview.reclaimable_bytes>0){
      const group_hashes=[...new Set((view.preview.plan||[]).map(item=>item.sha256))];
      if(!group_hashes.length||!confirm(`用硬链接合并已预览的重复文件，预计释放 ${formatBytes(view.preview.reclaimable_bytes)}。只读旧媒体不会被修改。确认执行？`))return;
      const result=await api('/maintenance/dedupe','POST',{report_id,group_hashes,execute:true},view.signal);
      view.preview=null;view.dedupeDone=report_id;renderManagementTool(view);
      managementToolMessage(view,`已合并 ${managementCount(result.media_ids?.length)} 份文件，释放 ${formatBytes(result.released_bytes)}，跳过 ${managementCount(result.skipped?.length)} 项。`);
    }
  }
}

function managementBackups(data){
  const schedule=data.schedule||{},task=data.task||{};
  const time=[schedule.hour,schedule.minute].map(value=>String(value).padStart(2,'0')).join(':');
  const items=(data.items||[]).map(item=>{
    const id=encodeURIComponent(item.id),verified=item.status==='verified',corrupt=item.status==='corrupt';
    return `<li class="management-tool-row"><div><strong>${esc(item.created_at?new Date(item.created_at).toLocaleString('zh-CN',{hour12:false}):'创建时间未知')}</strong><small>${formatBytes(item.size)}</small></div>
      <span class="badge ${verified?'succeeded':corrupt?'failed':''}">${verified?'已校验':corrupt?'校验异常':'待校验'}</span>
      <div class="management-tool-actions">${verified?`<a href="/api/v1/backups/${id}/download" download aria-describedby="management-backups-notice">下载快照</a>`:''}
      <button class="quiet danger" type="button" data-action="management-backups-delete" data-id="${esc(item.id)}">删除快照</button></div></li>`;
  }).join('');
  return `<p class="field-help">${schedule.enabled?'已开启自动备份':'自动备份未运行'}${Number.isInteger(schedule.hour)&&Number.isInteger(schedule.minute)?` · 每日 ${esc(time)}（北京时间），留存最近 ${managementCount(schedule.retain)} 份。`:'。'}</p>
    <div class="management-tool-actions"><button type="button" data-action="management-backups-start"${task.running?' disabled':''}>${task.running?'正在热备…':'立即热备'}</button></div>
    ${task.running?'<progress class="management-tool-progress" aria-label="数据库正在热备"></progress>':task.error?`<p class="error" role="status">上次热备未完成。${esc(task.error)}</p>`:''}
    <p id="management-backups-notice" class="management-tool-warning">快照含登录 Cookie 与凭据，请像密码一样妥善保管。</p>
    ${items?`<ul class="management-tool-list">${items}</ul>`:'<p class="field-help">暂无数据库快照。</p>'}`;
}
async function managementBackupAction(view,operation,{id}){
  if(operation==='start'&&!view.data.task?.running){
    try{
      const result=await api('/backups','POST',undefined,view.signal);
      if(result.status==='accepted'){
        view.pendingBackup=true;
        managementToolMessage(view,'已提交热备，快照完成后会出现在列表中。');
      }
    }catch(error){
      if(error.status!==409)throw error;
      managementToolMessage(view,'已有热备任务正在进行，请等待完成。');
    }
    return refreshManagementTool(view);
  }
  if(operation==='delete'&&view.data.items?.some(item=>item.id===id)&&confirm('删除这份数据库快照？不会影响当前数据库或媒体。')){
    view.pendingBackup=false;
    try{
      await api('/backups/'+encodeURIComponent(id),'DELETE',undefined,view.signal);
      managementToolMessage(view,'快照已删除。');
    }catch(error){
      if(error.status!==409)throw error;
      managementToolMessage(view,'快照正在下载，下载结束后可以再删除。',true);
    }
    return refreshManagementTool(view);
  }
}

const managementSettingsGroups={accounts:'账号',capture:'抓取',schedule:'调度',ai:'AI 与导出',scriptcat:'ScriptCat',storage:'存储与巡检',appearance:'界面与阅读','product-info':'关于'};
const managementSettingsAliases={account:'accounts',updates:'capture',connections:'scriptcat',about:'storage'};
const managementSettingsFields={
  accounts:[['cookies','主账号 X Cookie','cookies 登录态 凭证 清除 替换 登录'],['management-accounts','多账号池','account 备用账号 新增 编辑 停用 删除 单号测速 独立冷却']],
  capture:[['proxy','X 下载代理','代理 HTTP HTTPS proxy 直连 清除代理'],['management-connection-test','X 连接测试','测试连接 测速 延迟 connection'],['capture-timeout','抓取超时','timeout 时长 分钟'],['capture-rules','默认采集策略','capture 预检 首次 历史 回复 转发 引用 reply repost quote']],
  schedule:[['default-schedule','默认追更周期','schedule 订阅 更新频率 季度 每周 月更 年更 暂停'],['schedule-window','自动工作窗口','window 时区 北京时间 开始 结束'],['schedule-cooldown','限流与冷却','rate limit cooldown 重试 等待']],
  ai:[['export-template','默认导出模板','template 档案 Markdown JSONL 格式 zip'],['export-token-budget','每卷 Token 预算','token 分卷 上下文 预留 32K'],['analysis-connections','分析端口','Webhook OpenAI API 密钥 模型 endpoint 测试连接 连接管理']],
  scriptcat:[['server-origin','安装脚本与站点地址','ScriptCat 脚本猫 安装 更新 地址 内网 公网'],['connection-password','ScriptCat 连接密码','password 密码 修改 清空 验证'],['scriptcat-clients','旧客户端令牌','token 客户端 撤销 连接']],
  storage:[['management-library-stats','资料库统计','library 归档 帖子 博主 计划'],['management-storage','媒体空间与排行','storage 体积 容量 硬盘 Top 20'],['storage-legacy','新旧媒体卷','legacy 挂载 只读 下载卷'],['management-maintenance','媒体巡检、修复与去重','scan 巡检 快速 深度 零字节 坏文件 修复 去重 重复 硬链接 资料库健康 只读巡检 缺失引用 未索引 孤儿'],['management-backups','SQLite 数据库热备','backup 快照 数据库 备份 热备 下载 删除']],
  appearance:[['settings-theme','外观主题','theme 深色 暗色 浅色 跟随系统 深浅 系统 light dark'],['settings-feed-layout','默认阅读布局','layout 归档 动态 列表 网格 图片墙'],['settings-feed-loading','加载方式','pagination 分页 续加载 无限滚动']],
  'product-info':[['settings-current-version','当前版本','关于 拾存 网站版本 站点版本 脚本版本 version'],['settings-version-intro','版本介绍','功能介绍 拾存简介'],['settings-release-notes','版本更新','更新记录 更新日志 发行说明 changelog']],
};
const managementSettingsIndex=Object.freeze(Object.entries(managementSettingsFields).flatMap(([group,entries])=>entries.map(([field,label,keywords])=>Object.freeze({group,field,label,keywords}))));
const getSettingsSearchIndex=()=>managementSettingsIndex.slice();
const managementGroupKey=group=>Object.hasOwn(managementSettingsGroups,group)?group:Object.hasOwn(managementSettingsAliases,group)?managementSettingsAliases[group]:undefined;
const managementSettingParams=()=>new URLSearchParams(location.search);
function managementSettingsGroup(){
  const params=managementSettingParams();
  return managementGroupKey(params.get('group')||params.get('section'))||managementGroupKey(state.section)||'accounts';
}
function managementSettingsMatches(query){
  const terms=String(query||'').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if(!terms.length)return [];
  return managementSettingsIndex.filter(({group,field,label,keywords})=>{
    const text=`${managementSettingsGroups[group]} ${group} ${field} ${label} ${keywords}`.toLowerCase();
    return terms.every(term=>text.includes(term));
  });
}
function openSettings({group,query,field}={}){
  query=String(query||'').trim().slice(0,100);
  const key=managementGroupKey(group)||managementSettingsMatches(query)[0]?.group;
  return navigate('settings',{section:key,settings_q:query,settings_field:field});
}
function managementSettingsResults(query){
  const results=managementSettingsMatches(query);
  if(!query.trim())return '';
  return results.length?results.map(({group,field,label})=>`<button type="button" data-setting-group="${group}" data-setting-field="${field}"><strong>${esc(label)}</strong><span>${esc(managementSettingsGroups[group])}</span></button>`).join(''):'<p class="field-help">没有匹配的设置，试试「Cookie」「热备」或「深色」。</p>';
}
function managementLocal(key){try{return localStorage.getItem(key);}catch{return null;}}
function managementSaveLocal(key,value){try{localStorage.setItem(key,value);return true;}catch{return false;}}
const managementThemes={system:'跟随系统',light:'浅色',dark:'深色'};
function managementTheme(){
  const saved=managementLocal('xarchive_theme');
  return Object.hasOwn(managementThemes,saved)?saved:document.documentElement?.dataset?.theme||'system';
}
const managementSelectOptions=(items,value)=>Object.entries(items).map(([key,label])=>`<option value="${esc(key)}"${String(value)===key?' selected':''}>${esc(label)}</option>`).join('');
function managementAppearanceSettings(){
  const layout=managementLocal('shicun.feedView'),loading=managementLocal('shicun.feedLoadMode');
  return settingsHeading('界面与阅读','偏好只影响本浏览器，不会更改归档或订阅。')+`
    <div class="settings-body"><form id="settings-appearance-form">
      <fieldset class="settings-preference-group"><legend>外观</legend>
        <div class="settings-preference-row"><label for="settings-theme">外观主题</label><select id="settings-theme" aria-describedby="settings-theme-help">${managementSelectOptions(managementThemes,managementTheme())}</select></div>
        <p id="settings-theme-help" class="field-help">切换主题立即生效。</p>
      </fieldset>
      <fieldset class="settings-preference-group"><legend>阅读</legend>
        <div class="settings-preference-row"><label for="settings-feed-layout">默认阅读布局</label><select id="settings-feed-layout">${managementSelectOptions({stream:'动态列表',gallery:'图片网格'},layout==='gallery'?'gallery':'stream')}</select></div>
        <div class="settings-preference-row"><label for="settings-feed-loading">加载方式</label><select id="settings-feed-loading">${managementSelectOptions({infinite:'自动继续加载',pages:'手动分页'},loading==='pages'?'pages':'infinite')}</select></div>
      </fieldset>
      <div class="settings-save"><button class="primary" type="submit">保存阅读偏好</button></div><p id="appearance-feedback" class="field-help" role="status"></p>
    </form></div>`;
}
function managementAboutSettings(){
  return settingsHeading('关于','拾存 · 私人归档','settings-about-heading')+`
    <div class="settings-body settings-about">
      <section aria-labelledby="settings-current-version">
        <h3 id="settings-current-version" tabindex="-1">当前版本</h3>
        <dl><dt>网站版本</dt><dd>${esc(settings.site_version||'未标记的构建')}</dd>
        <dt>ScriptCat（本站可安装）</dt><dd>${esc(settings.scriptcat_version||'暂无法读取')}</dd></dl>
      </section>
      <section aria-labelledby="settings-version-intro">
        <h3 id="settings-version-intro" tabindex="-1">版本介绍</h3>
        <p>拾存用于归档 X 帖子，把图片和视频保存为本地媒体。订阅计划支持自动批量抓取，在工作台可查看进度、处理任务并浏览归档。</p>
      </section>
      <section aria-labelledby="settings-release-notes">
        <h3 id="settings-release-notes" tabindex="-1">版本更新</h3>
        <p class="field-help">重建源码的更新记录。XA 编号不是网站或脚本的发行版本。</p>
        <ul>
          <li><strong>XA-6</strong> 手机可直达媒体库、工作台、搜索和设置。筛选面板即时更新结果，阅读流和图片网格不再挤在桌面布局里。</li>
          <li><strong>XA-1</strong> 自动任务可跨天分批继续，沿用已保存进度。</li>
          <li><strong>XA-2</strong> 删除临时状态快照失败时，保留原有冷却和鉴权状态。</li>
          <li><strong>XA-3</strong> 对齐重试行为，并用索引加快大库查询。</li>
          <li><strong>XA-4</strong> 设置新增「关于」，集中查看版本和更新说明。</li>
          <li><strong>XA-5</strong> 统一桌面与移动端的外观，重排设置分组，改善键盘焦点和移动导航。</li>
        </ul>
      </section>
    </div>`;
}
const managementExportDefaultsKey='xarchive_export_defaults';
function managementExportDefaults(){
  let data;
  try{data=JSON.parse(managementLocal(managementExportDefaultsKey));}catch{}
  const {format,token_budget,reply_reserve}=data||{};
  const budget=Number.isInteger(token_budget)&&token_budget>=1024&&token_budget<=100000?token_budget:32000;
  return {format:['markdown','jsonl','txt','zip'].includes(format)?format:'markdown',token_budget:budget,
    reply_reserve:Number.isInteger(reply_reserve)&&reply_reserve>=0&&reply_reserve<budget?reply_reserve:Math.min(budget-1,4000),template_version:'v1'};
}
function managementAiSettings(){
  const prefs=managementExportDefaults();
  return settingsHeading('AI 与导出','设置本浏览器的导出默认值。分析端口需要另行配置和确认，不会自动外发。')+`
    <div class="settings-body"><form id="settings-ai-form">
      <label for="export-template">默认导出模板</label><select id="export-template"><option value="v1">人物档案与出处 v1</option></select>
      <label for="export-format">默认下载格式</label><select id="export-format">${managementSelectOptions({markdown:'Markdown',jsonl:'JSONL',txt:'纯文本',zip:'ZIP'},prefs.format)}</select>
      <label for="export-token-budget">每卷 Token 预算</label><input type="number" id="export-token-budget" min="1024" max="100000" step="1" value="${prefs.token_budget}" required>
      <label for="export-reply-reserve">回复预留 Token</label><input type="number" id="export-reply-reserve" min="0" max="99999" step="1" value="${prefs.reply_reserve}" required>
      <div class="settings-save"><button class="primary" type="submit">保存导出默认值</button></div><p id="export-defaults-status" class="field-help" role="status"></p>
    </form><section id="analysis-connections" class="connection" tabindex="-1"></section></div>`;
}
const managementMissingEndpoint=error=>[404,405,501].includes(Number(error?.status??error?.statusCode));
async function managementReadGroup(group,signal){
  try{return (await api(`/settings/groups/${group}`,'GET',undefined,signal)).values||{};}
  catch(error){if(!managementMissingEndpoint(error))throw error;return {};}
}
async function managementWriteGroup(group,values,legacy){
  try{return await api(`/settings/groups/${group}`,'PATCH',values);}
  catch(error){if(!legacy||!managementMissingEndpoint(error))throw error;return legacy();}
}
async function renderSettings(sequence=renderSequence,signal){
  const section=managementSettingsGroup(),params=managementSettingParams();
  const query=(params.get('settings_q')??params.get('query')??'').slice(0,100);
  const field=params.get('settings_field')||managementSettingsMatches(query).find(hit=>hit.group===section)?.field||'';
  const detail=!!(params.get('group')||params.get('section')||query||section!=='accounts');
  const [data,values,clients]=await Promise.all([api('/settings','GET',undefined,signal),
    ['capture','schedule'].includes(section)?managementReadGroup(section,signal):{},
    section==='scriptcat'?api('/clients','GET',undefined,signal):null]);
  if(sequence!==renderSequence)return '';
  settings={...data,...values};
  const panels={accounts:accountSettings,capture:downloadSettings,schedule:managementScheduleSettings,ai:managementAiSettings,
    scriptcat:()=>connectionSettings(clients?.items||[]),storage:storageSettings,appearance:managementAppearanceSettings,
    'product-info':managementAboutSettings};
  const glyphs={accounts:'users',capture:'download',schedule:'calendar',ai:'sparkle',scriptcat:'code',storage:'collection',appearance:'monitor','product-info':'info'};
  const navItems=Object.entries(managementSettingsGroups).map(([key,title])=>`<button type="button" data-settings="${key}" aria-current="${section===key?'page':'false'}"><span class="settings-category">${icon(glyphs[key])}<span>${title}</span></span>${icon('chevron')}</button>`);
  const nav=`<div class="settings-group-list" role="group" aria-label="归档与服务">${navItems.slice(0,-2).join('')}</div>
    <div class="settings-group-list" role="group" aria-label="此浏览器与产品">${navItems.slice(-2).join('')}</div>`;
  return `<div id="settings-layout" class="settings-layout settings-split" data-settings-detail="${detail}" data-setting-target="${esc(field)}">
    <div class="settings-search"><label for="settings-search">搜索设置</label><input type="search" id="settings-search" maxlength="100" value="${esc(query)}" placeholder="例如 Cookie、代理或热备" aria-controls="settings-results">
    <div class="settings-results" id="settings-results" role="region" aria-label="设置搜索结果" aria-live="polite"${query.trim()?'':' hidden'}>${managementSettingsResults(query)}</div></div>
    <nav class="settings-nav" aria-label="设置分类">${nav}</nav><section class="settings-panel"><button type="button" class="quiet settings-back" id="settings-back">返回全部设置</button>${panels[section]()}</section></div>`;
}
function bindManagementSettingsSearch(section){
  const layout=$('settings-layout'),input=$('settings-search'),results=$('settings-results'),back=$('settings-back');
  if(!layout||!input||!results||!back)return;
  let highlighted;
  const highlight=(field,focus=false)=>{
    if(!managementSettingsIndex.some(row=>row.group===section&&row.field===field))return;
    const destination=$(field);
    if(!destination)return;
    if(destination.tagName==='DETAILS')destination.open=true;
    const target=destination.closest?.('label')||destination;
    if(highlighted!==target){highlighted?.classList.remove('setting-search-hit');target.classList?.add('setting-search-hit');highlighted=target;}
    if(focus){destination.scrollIntoView?.({block:'nearest'});destination.focus?.({preventScroll:true});}
    return true;
  };
  input.oninput=()=>{
    results.innerHTML=managementSettingsResults(input.value);
    results.hidden=!input.value.trim();
    highlighted?.classList.remove('setting-search-hit');highlighted=undefined;
    highlight(managementSettingsMatches(input.value).find(hit=>hit.group===section)?.field);
  };
  const resultButton=event=>event.target.closest('[data-setting-field]');
  results.onclick=event=>{
    const button=resultButton(event);
    if(button)openSettings({group:button.dataset.settingGroup,query:input.value,field:button.dataset.settingField});
  };
  input.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();results.querySelector('[data-setting-field]')?.click();}};
  back.onclick=async()=>{
    if(!await navigate('settings'))return;
    document.querySelector(`.settings-nav [data-settings="${section}"]`)?.focus({preventScroll:true});
  };
  if(!highlight(layout.dataset.settingTarget,true)&&section==='product-info')$('settings-about-heading')?.focus({preventScroll:true});
}
function bindSettings(){
  const group=managementSettingsGroup();
  bindManagementSettingsSearch(group);
  const form=$('settings-form');
  if(form&&['accounts','capture','schedule'].includes(group))form.onsubmit=async event=>{
    event.preventDefault();const button=event.submitter;button.disabled=true;
    const legacy={default_schedule:settings.default_schedule||'quarterly'};
    let values;
    if(group==='accounts'){
      const cookie=$('cookies').value,clear=$('clear-cookies').checked;
      values=clear?{clear_cookies:true}:cookie.trim()?{cookies:cookie}:{};
      $('cookies').value='';
    }else if(group==='capture'){
      const proxy=$('proxy').value.trim(),clear=$('clear-proxy').checked;
      values=clear?{clear_proxy:true}:proxy?{x_proxy:proxy}:{};
      if(Number.isInteger(settings.timeout_minutes))values.timeout_minutes=Number($('capture-timeout').value);
      $('proxy').value='';
    }else values={default_schedule:$('default-schedule').value};
    try{
      const {timeout_minutes,...available}=values;
      const fallback=timeout_minutes===undefined||timeout_minutes===settings.timeout_minutes?()=>api('/settings','PUT',{...legacy,...available}):null;
      await managementWriteGroup(group,values,fallback);
      toast('设置已保存');await route();
    }catch(error){handleError(error);}finally{button.disabled=false;}
  };
  if(group==='accounts'||group==='capture')bindManagementConnection(group==='accounts'?'account':'updates');
  if(group==='accounts')return loadManagementTool('accounts');
  if(group==='storage')return Promise.all([loadManagementLibraryStats(),loadManagementStorage(),loadManagementTool('maintenance'),loadManagementTool('backups')]);
  if(group==='scriptcat')bindManagementScriptcat();
  if(group==='appearance')bindManagementAppearance();
  if(group==='ai')return bindManagementAi();
}
function bindManagementScriptcat(){
  const form=$('connection-password-form'),clear=$('clear-connection-password');
  if(!form)return;
  const password=$('connection-password'),confirmation=$('connection-password-confirm');
  async function write(button,values,legacy,message){
    if(button.disabled)return;
    button.disabled=true;password.value=confirmation.value='';
    try{await managementWriteGroup('scriptcat',values,legacy);toast(message);await route();}
    catch(error){handleError(error);}finally{button.disabled=false;}
  }
  form.onsubmit=event=>{
    event.preventDefault();
    const value=password.value;
    if(value!==confirmation.value){toast('两次输入的连接密码不一致');confirmation.focus();return;}
    return write(event.submitter,{password:value},()=>api('/connection/password','PUT',{password:value}),'连接密码已保存，在其他浏览器填写同一个密码即可');
  };
  if(clear)clear.onclick=()=>{
    if(confirm('清空连接密码？使用这个密码的脚本将无法连接，旧客户端令牌不会撤销。'))return write(clear,{clear_password:true},null,'连接密码已清空');
  };
}
function bindManagementAppearance(){
  const theme=$('settings-theme');
  theme.onchange=()=>window.dispatchEvent(new CustomEvent('xarchive:set-theme',{detail:{theme:theme.value}}));
  $('settings-appearance-form').onsubmit=event=>{
    event.preventDefault();
    const layout=$('settings-feed-layout').value,loading=$('settings-feed-loading').value;
    if(!['gallery','stream'].includes(layout)||!['pages','infinite'].includes(loading))return;
    if(typeof feedView!=='undefined')feedView=layout;
    if(typeof feedLoadMode!=='undefined')feedLoadMode=loading;
    const savedLayout=managementSaveLocal('shicun.feedView',layout),savedLoading=managementSaveLocal('shicun.feedLoadMode',loading);
    managementText($('appearance-feedback'),savedLayout&&savedLoading?'阅读偏好已保存。':'阅读偏好本次生效，浏览器未允许保存。');
  };
}
window.addEventListener?.('xarchive:theme-change',event=>{
  const select=$('settings-theme'),theme=event.detail?.theme;
  if(select)select.value=Object.hasOwn(managementThemes,theme)?theme:managementTheme();
});
function bindManagementAi(){
  $('settings-ai-form').onsubmit=event=>{
    event.preventDefault();
    const token_budget=Number($('export-token-budget').value),reply_reserve=Number($('export-reply-reserve').value);
    const status=$('export-defaults-status');
    if(!Number.isInteger(token_budget)||token_budget<1024||token_budget>100000||!Number.isInteger(reply_reserve)||reply_reserve<0||reply_reserve>=token_budget){
      managementText(status,'Token 预算必须大于回复预留且介于 1024 和 100000。');return;
    }
    const saved=managementSaveLocal(managementExportDefaultsKey,JSON.stringify({token_budget,reply_reserve,format:$('export-format').value,template_version:$('export-template').value}));
    managementText(status,saved?'默认值已保存，下次打开导出台时生效。':'无法保存，浏览器未开放本地存储。');
  };
  const module=window.XArchiveExportStudio,root=$('analysis-connections');
  if(!root)return;
  if(!module?.mountConnections){managementText(root,'分析端口暂不可用，请刷新后重试。');return;}
  const studio=module.createExportStudio(),view=module.mountConnections(root,studio);
  routeController?.signal.addEventListener('abort',()=>{view.destroy();studio.destroy();},{once:true});
  return view.load();
}
let managementExportMount;
function openExports(context){
  if(state.view!=='exports'){
    const contextValues=context||{}, {scope,user,collection_id,collectionId,post_ids,postIds,filters={}}=contextValues;
    const {view,...values}=filters;
    return navigate('exports',{...values,user:user||values.user,scope,collection_id:collection_id??collectionId??values.collection_id,
      post_ids:post_ids??postIds??values.post_ids,export_view:view});
  }
  const root=$('exports-studio-root');
  if(!root)return;
  if(managementExportMount?.root===root){if(context)managementExportMount.view.setContext(context);return managementExportMount.view;}
  const module=window.XArchiveExportStudio;
  if(!module?.mount){root.innerHTML=empty('导出暂不可用','刷新页面后重试。');return;}
  const view=module.mount(root,{context,defaults:managementExportDefaults()});
  managementExportMount={root,view};
  routeController?.signal.addEventListener('abort',()=>{
    if(managementExportMount?.view===view)managementExportMount=undefined;
    view.destroy();
  },{once:true});
  return view;
}
window.XArchiveManagement={openSettings,openExports,getSettingsSearchIndex,getSettingsIndex:getSettingsSearchIndex};

function setPlanBusy(user,element,busy){
  if(busy)planMutationBusy.add(user);else planMutationBusy.delete(user);
  const current=[...document.querySelectorAll('[data-plan-user]')].filter(row=>row.dataset.planUser===user);
  const original=element.closest?.('[data-plan-user]');if(original&&!current.includes(original))current.push(original);
  current.forEach(row=>row.querySelectorAll('[data-plan], [data-action="toggle-plan"], [data-action="download-user"], [data-action="delete-sub"]').forEach(control=>control.disabled=busy));
}
