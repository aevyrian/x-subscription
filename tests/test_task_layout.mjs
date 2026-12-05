import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const staticRoot = new URL('../xarchive/static/', import.meta.url);
const markup = fs.readFileSync(new URL('index.html', staticRoot), 'utf8');
const scriptNames = Array.from(markup.matchAll(/<script\s+src="\/static\/([\w.-]+\.js)(?:\?[^"]*)?"\s+defer>/g), match => match[1]);
assert.deepEqual(scriptNames, ['viewer.js','video_player.js','feed.js','profile.js','export_studio.js','management.js','queue.js','app.js']);
assert.match(markup, /<div id="queue-anchor"[^>]*>[^]*?<button[^>]*id="rail-more"[^]*?<div id="settings-menu"[^>]*>[^]*?<button[^>]*id="queue-trigger"[^>]*data-action="open-queue"[^>]*aria-controls="xa-queue-drawer"[^>]*>[^\n]*下载队列<\/button>/);
assert.doesNotMatch(markup.match(/<button[^>]*id="queue-trigger"[^>]*>/)?.[0] || '', /data-nav=/);
assert.match(markup, /data-nav="tasks" aria-label="工作台"[^>]*>[^\n]*<span class="x-nav-label">工作台<\/span><\/button>/);
assert.match(markup, /data-nav="exports" aria-label="导出"[^>]*>[^\n]*<span class="x-nav-label">导出<\/span><\/button>/);
assert.match(markup, /<nav id="mobile-nav"[^]*?data-nav="tasks"[^]*?工作台[^]*?<\/nav>/);
assert.match(markup, /<nav id="workbench-nav"[^]*?data-nav="subscriptions"[^]*?data-nav="exports"[^]*?<\/nav>/);
assert.match(markup, /<dialog id="mobile-nav-menu"[^]*?id="mobile-queue-trigger"[^>]*aria-controls="xa-queue-drawer"/);
assert.doesNotMatch(markup, /\bid="(?:queue-badge|rail-task-count|mobile-task-count)"/);
const staticVersions = Array.from(markup.matchAll(/\b(?:href|src)\s*=\s*(["'])(\/static\/[^"']+)\1/g),
  ([,,url]) => new URL(url, staticRoot).searchParams.get('v'));
assert.ok(staticVersions.length && /^\d{8}(?:v|-x)\d+$/.test(staticVersions[0]));
assert.equal(new Set(staticVersions).size, 1, '所有静态资源必须使用同一个非空版本号');
assert.doesNotMatch(markup,/\sstyle\s*=/i);
const scripts = scriptNames.map(filename => new vm.Script(fs.readFileSync(new URL(filename, staticRoot), 'utf8'), {filename}));
const fixture = [
  {id:'running-id',user:'nasa',status:'running',scanned_posts:128,progress:39},
  {id:'failed-id',user:'chengstudio',status:'failed',error:'连接超时'},
  {id:'done-id',user:'spacex',status:'succeeded',new_posts:5,new_media:10}
].map(task => ({created:1792756800,attempts:1,archive_posts:20,...task}));

function harness(saved, denied=false) {
  const nodes = new Map(), values = new Map([['shicun.downloadLayout',saved]]), calls = [], intervals=[],listeners=new Map(),timers=new Map();let serial=0;
  const element = (dataset={}) => ({dataset,hidden:false,value:'',open:false,textContent:'',innerHTML:'',focus(){this.focused=true;},
    append(child){child.parentElement=this;}, insertBefore(child){this.append(child);}, before(child){child.parentElement=this.parentElement;},
    querySelector:selector=>node(selector),querySelectorAll:()=>[],addEventListener(){},
    classList:{items:new Set(),toggle(name,on){if(on)this.items.add(name);else this.items.delete(name);},contains(name){return this.items.has(name);}},
    setAttribute(name,value){this[name]=value;},showModal(){this.open=true;},close(){const wasOpen=this.open;this.open=false;if(wasOpen)this.onclose?.();}});
  const node = id => {if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  node('.task-bulk-actions').parentElement={insertAdjacentHTML(){}};
  const layouts = ['a','b'].map(layout=>element({layout}));
  const filters = ['all','active','confirmation','attention','done'].map(filter=>element({filter}));
  const bulkButtons = ['delete','retry','cancel'].map(operation=>element({operation,scope:'filtered'}));
  const sandbox = {console,URLSearchParams,Map,Set,Date,Number,String,Object,Math,AbortController,
    document:{hidden:false,createElement:()=>element(),body:{append(){}},getElementById:node,addEventListener(type,listener){listeners.set(type,listener);},querySelector(selector){return selector==='.task-bulk-actions'?node(selector):null;},querySelectorAll(selector){return selector==='[data-action="task-layout"]'?layouts:selector==='[data-action="task-filter"]'?filters:selector==='[data-action="task-bulk"]'?bulkButtons:[];}},
    localStorage:{getItem(key){if(denied)throw Error('unavailable');return values.get(key);},setItem(key,value){if(denied)throw Error('unavailable');values.set(key,value);}},
    location:{search:'?view=tasks'},history:{replaceState(state){this.state=state;},pushState(state,title,url){this.state=state;sandbox.location.search=url.includes('?')?url.slice(url.indexOf('?')):'';}},window:{scrollY:0,innerHeight:1000,addEventListener(){},scrollTo(){}},
    ResizeObserver:class{observe(){}},requestAnimationFrame(){},matchMedia:()=>({matches:false}),
    setInterval(fn){intervals.push(fn);},setTimeout(fn,delay){timers.set(++serial,{fn,delay});return serial;},clearTimeout(id){timers.delete(id);},confirm:()=>true,
    fetch:()=>new Promise(()=>{})};
  const context=vm.createContext(sandbox);
  for(const script of scripts)script.runInContext(context);
  context.fixture=fixture;context.calls=calls;
  vm.runInContext(`state={view:'tasks',offset:0};taskItems=fixture;
    api=async(path,method='GET',body)=>{calls.push({path,method,body});
      if(path==='/stats')return {posts:0,media:0,bloggers:0,active_tasks:1,featured_bloggers:[]};
      if(path==='/bloggers')return {items:[]};
      if(path==='/tasks/bulk/preview')return {snapshot_id:'snapshot',matched:1,eligible:1,skipped:0};
      if(path==='/tasks/bulk')return {affected:1,skipped:0};
      if(path.startsWith('/tasks?')){
        const params=new URLSearchParams(path.split('?')[1]),query=(params.get('q')||'').toLowerCase();
        const matches=fixture.filter(row=>(row.user+' '+(row.post_id||'')+' '+row.id).includes(query));
        const groups={all:matches,active:matches.filter(row=>['queued','running','retry'].includes(row.status)),confirmation:matches.filter(row=>row.status==='awaiting_confirmation'),attention:matches.filter(row=>['failed','retry','awaiting_confirmation'].includes(row.status)),done:matches.filter(row=>row.status==='succeeded')};
        const items=groups[params.get('filter')||'all'];
        return {items,total:items.length,counts:Object.fromEntries(Object.entries(groups).map(([key,rows])=>[key,rows.length]))};
      }
      return {};};`,context);
  return {run:code=>vm.runInContext(code,context),node,values,calls,intervals,context,listeners,timers,bulkButtons,
    runTimer(delay){const entry=[...timers].find(([id,timer])=>timer.delay===delay);if(entry){timers.delete(entry[0]);return entry[1].fn();}}};
}

// A slow previous request must not leave the old page visible or overwrite the new page's data.
const navigation=harness();
navigation.run(`state={view:'archive'};$('content').innerHTML='<video src="old.mp4"></video>';
  pending=[];api=(path,method,body,signal)=>new Promise(resolve=>pending.push({path,signal,resolve}));
  location.search='?view=settings';firstRoute=route();`);
assert.doesNotMatch(navigation.node('content').innerHTML,/<video/,'Navigation must remove the old media immediately');
assert.match(navigation.node('content').innerHTML,/role="status"/);
navigation.run(`location.search='?view=tasks';secondRoute=route();`);
assert.equal(navigation.run('pending[0].signal.aborted'),true,'The previous page request should be cancelled');
navigation.run(`pending[1].resolve({items:fixture,total:3,counts:{all:3,active:1,attention:1,done:1}});`);
await navigation.run('secondRoute');
navigation.run(`pending[0].resolve({cookie_configured:true,default_schedule:'weekly'});`);
await navigation.run('firstRoute');
assert.match(navigation.node('content').innerHTML,/@nasa/);
assert.equal(navigation.run('settings.cookie_configured'),undefined,'An obsolete settings response must not replace the current settings');

navigation.run(`location.search='';archiveRoute=route();location.search='?view=bloggers';bloggerRoute=route();
  pending[3].resolve({items:[{user:'current',display_name:'Current',post_count:1}]});`);
await navigation.run('bloggerRoute');
navigation.run(`pending[2].resolve({items:[{id:'old',media:[]}],total:999,snapshot:999});`);
await navigation.run('archiveRoute');
assert.equal(navigation.run('posts.has("old")'),false,'An obsolete archive response must not replace the active post map');
assert.equal(navigation.run('rows.has("current")'),true);
assert.notEqual(navigation.run('total'),999);
navigation.run(`api=async()=>{throw Error('暂时离线')};location.search='?view=settings';failedRoute=route().catch(error=>error);`);
await navigation.run('failedRoute');
assert.match(navigation.node('content').innerHTML,/暂时无法读取设置/,'A failed page request must not remain a loading screen');
assert.match(navigation.node('content').innerHTML,/暂时离线/);

const integration=harness();
integration.run(`window.xarchiveQueue={init(hooks){queueHooks=hooks;},openDrawer(opener){queueOpeners.push(opener);return Promise.resolve();}};queueHooks=null;queueOpeners=[];`);
await integration.run('enter()');
assert.equal(await integration.run(`typeof queueHooks.onTasksChanged`),'function');
await integration.run(`state={view:'favorites'};location.search='?view=favorites';action({dataset:{action:'open-queue'}});`);
assert.equal(integration.run("queueOpeners[0]===$('rail-more')"),true,'The left-side menu opens quick view and restores focus to its trigger');
assert.equal(integration.context.location.search,'?view=favorites');
await integration.run(`queueHooks.openTasks('confirmation')`);
assert.equal(integration.context.location.search,'?view=tasks');
assert.equal(integration.run('taskFilter'),'confirmation');
await integration.run(`location.search='?view=tasks&offset=50';$('mobile-nav-menu').showModal();action({dataset:{action:'open-queue'}});`);
assert.equal(integration.run("queueOpeners[1]===$('mobile-more')"),true,'The mobile menu remains the focus target on the download page');
assert.equal(integration.node('mobile-nav-menu').open,false);
await integration.run("queueHooks.openTasks('active')");
assert.equal(integration.context.location.search,'?view=tasks&offset=50');
assert.equal(integration.node('main-content').focused,true,'The full center link returns focus without a duplicate navigation');
integration.run(`pollTasksView=async()=>{calls.push({path:'task-poll'});};`);
await integration.run('queueHooks.onTasksChanged()');
assert.equal(integration.calls.at(-1).path,'task-poll');
integration.run(`state={view:'archive',user:'example',tab:'downloads'};pollProfileDownloads=async()=>{calls.push({path:'profile-poll'});};`);
await integration.run('queueHooks.onTasksChanged()');
assert.equal(integration.calls.at(-1).path,'profile-poll');
integration.run(`state={view:'settings'};location.search='?view=settings';api=async()=>{throw Error('测试中的归档网络失败');};`);
assert.equal(await integration.run('queueHooks.refreshArchive(false)'),false,'A failed navigation must not advance the archive cursor');
assert.equal(integration.context.location.search,'?order=timeline','Non-archive routes go to the latest unfiltered archive');
integration.run(`api=async()=>({items:[],total:0});`);
assert.equal(await integration.run('queueHooks.refreshArchive(true)'),true);
integration.run(`let releaseArchive, waitingArchive; api=()=>new Promise(resolve=>releaseArchive=resolve);waitingArchive=queueHooks.refreshArchive(true);location.search='?view=settings';api=async()=>({});awayRoute=route();`);
await integration.run('awayRoute');
integration.run(`releaseArchive({items:[],total:0})`);
assert.equal(await integration.run('waitingArchive'),false,'Switching away must not acknowledge a stale archive response');

for(const saved of [undefined,'a','b','invalid']){
  const fixed=harness(saved);fixed.run('renderTaskContent()');
  assert.match(fixed.node('content').innerHTML,/class="task-card/);
  assert.doesNotMatch(fixed.node('content').innerHTML,/class="task-queue/,'Old saved B must still display the original cards');
}
const blocked=harness('b',true);blocked.run('renderTaskContent()');
assert.match(blocked.node('content').innerHTML,/class="task-card/);
assert.doesNotMatch(markup,/data-action="task-layout"/,'The layout selector is no longer part of the page');
assert.doesNotMatch(markup,/id="task-summary"/,'Task counts belong in their filter buttons');

const app=harness();
await app.run(`action({dataset:{action:'task-filter',filter:'attention'}})`);
assert.equal(app.run('selectedTask'),'failed-id');
assert.match(app.node('content').innerHTML,/@chengstudio/);
await app.run(`taskFilter='all';taskQuery='spacex';route()`);
assert.equal(app.run('selectedTask'),'done-id');
await app.run(`taskQuery='missing';route()`);
assert.equal(app.run('selectedTask'),'');
assert.match(app.node('content').innerHTML,/没有匹配任务/);

await app.run(`taskQuery='cheng';taskFilter='all';selectedTask='failed-id';route()`);
await app.intervals[0]();
assert.equal(app.run('taskQuery'),'cheng');
assert.equal(app.run('selectedTask'),'failed-id');
assert.equal(app.node('task-search').value,'cheng');
app.context.matchMedia=()=>({matches:true});
await app.run(`action({dataset:{action:'task-select',id:'failed-id'}})`);
assert.equal(app.node('task-dialog').open,true);
assert.match(app.node('task-dialog-content').innerHTML,/@chengstudio/);
app.calls.length=0;
await app.run(`action({dataset:{action:'retry',id:'failed-id'}})`);
assert.equal(app.calls.filter(call=>call.method==='POST').length,1);
assert.equal(app.calls.find(call=>call.method==='POST').path,'/tasks/failed-id/retry');
assert.equal(app.node('task-dialog').open,false);
app.calls.length=0;
let confirmations=0;app.context.confirm=()=>{confirmations++;return true;};
await app.run(`action({dataset:{action:'cancel',id:'running-id'}})`);
assert.equal(app.calls.find(call=>call.method==='POST').path,'/tasks/running-id/cancel');
assert.equal(confirmations,0,'Task actions must not ask for a second confirmation');
assert.match(app.run(`taskActions(fixture[1])`),/data-action="delete"/);
assert.match(app.run(`taskActions(fixture[1])`),/data-action="cancel"/);
assert.doesNotMatch(app.run(`taskActions(fixture[0])`),/data-action="delete"/,'Active records must be cancelled before deleting');
app.calls.length=0;
await app.run(`action({dataset:{action:'delete',id:'failed-id'}})`);
assert.equal(app.calls.find(call=>call.method==='POST').path,'/tasks/failed-id/delete');

const dto=harness();
dto.run(`record={...fixture[1],status:'retry',status_label:'后端等待标签',wait_reason:'仅此任务冷却',progress_summary:'已扫描 18 条， 总帖数未知',
  actions:{can_retry:true,can_cancel:false,can_delete:false,can_confirm:false}}`);
for(const surface of ['taskCard(record)','taskDetails(record)','profileTaskDetail(record)']){
  const html=dto.run(surface);
  assert.match(html,/后端等待标签/);
  assert.match(html,/仅此任务冷却/);
  assert.match(html,/已扫描 18 条， 总帖数未知/);
  assert.match(html,/重试<\/button>/);
  const visible=html.replace(/<button\b[^>]*\shidden(?=[\s>])[^>]*>[^]*?<\/button>/g,'');
  assert.doesNotMatch(visible,/取消(?:任务)?<\/button>|删除记录<\/button>/);
}

for(const operation of ['delete','retry','cancel']){
  const bulk=harness();bulk.context.operation=operation;
  bulk.run(`taskFilter='attention';taskQuery='cheng';taskItems=[fixture[1]];total=123;
    api=async(path,method='GET',body)=>{calls.push({path,method,body});
      if(path==='/tasks/bulk/preview')return {snapshot_id:'p123',matched:123,eligible:120,skipped:3};
      if(path==='/tasks/bulk')return {affected:120,skipped:3,matched:123};
      if(path.startsWith('/tasks?'))return {items:[fixture[1]],total:123,counts:{all:123,active:3,attention:123,done:0}};
      if(path==='/stats')return {posts:0,media:0,bloggers:0,active_tasks:0,featured_bloggers:[]};
      if(path==='/bloggers')return {items:[]};return {};};
    confirm=()=>{throw Error('Unexpected native batch confirmation');};`);
  await bulk.run(`action({dataset:{action:'task-bulk',operation,scope:'filtered'}})`);
  assert.equal(bulk.calls.filter(call=>call.method==='POST').length,1);
  assert.match(bulk.node('task-bulk-confirm-summary').textContent,/123.*120.*3/s);
  await bulk.node('task-bulk-approve').onclick();
  const calls=bulk.calls.filter(call=>call.method==='POST');
  assert.deepEqual(calls.map(row=>row.path),['/tasks/bulk/preview','/tasks/bulk']);
  assert.equal(JSON.stringify(calls[0].body),JSON.stringify({action:operation,scope:'filtered',filter:'attention',q:'cheng'}));
  assert.equal(calls[1].body.snapshot_id,'p123');
  assert.match(bulk.node('toast').textContent,/120/);
  assert.match(bulk.node('toast').textContent,/跳过 3/);
  assert.equal(bulk.run('total'),123);
  assert.match(bulk.calls.find(call=>call.path.startsWith('/tasks?')).path,/filter=attention/);
}
const driftBatch=harness();
driftBatch.run(`total=3;normalApi=api;api=(path,method,body,signal)=>{
  if(path==='/tasks/bulk'){calls.push({path,method,body});throw Object.assign(Error('drift'),{status:409});}
  return normalApi(path,method,body,signal);};`);
await driftBatch.run(`action({dataset:{action:'task-bulk',operation:'cancel',scope:'filtered'}})`);
await driftBatch.node('task-bulk-approve').onclick();
assert.match(driftBatch.node('task-bulk-confirm-summary').textContent,/任务状态已变化/);
assert.equal(driftBatch.node('task-bulk-confirmation').hidden,false);
assert.equal(driftBatch.calls.filter(call=>call.path==='/tasks/bulk').length,1);
assert.equal(driftBatch.calls.filter(call=>call.path.startsWith('/tasks?')).length,1);
const pendingBatch=harness();
pendingBatch.run(`taskBulkSelected.add('running-id');normalApi=api;api=(path,method,body)=>{if(path==='/tasks/bulk'){calls.push({path,method,body});return new Promise(resolve=>finishBatch=resolve);}return normalApi(path,method,body);};`);
await pendingBatch.run(`action({dataset:{action:'task-bulk',operation:'cancel',scope:'selected'}})`);
const firstBatch=pendingBatch.node('task-bulk-approve').onclick();
await pendingBatch.run(`action({dataset:{action:'task-bulk',operation:'delete',scope:'selected'}})`);
assert.equal(pendingBatch.calls.filter(call=>call.method==='POST').length,2,'An in-flight batch must block a second task mutation');
pendingBatch.run(`finishBatch({affected:1,skipped:0,matched:1})`);await firstBatch;
pendingBatch.run(`taskBulkSelected.add('running-id');api=(path,method,body)=>path==='/tasks/bulk'?Promise.reject(Error('fixture offline')):normalApi(path,method,body);`);
await pendingBatch.run(`action({dataset:{action:'task-bulk',operation:'cancel',scope:'selected'}})`);
await pendingBatch.node('task-bulk-approve').onclick();
assert.match(pendingBatch.node('task-bulk-confirm-summary').textContent,/fixture offline/);
assert.equal(pendingBatch.run('taskMutationBusy'),false,'A failed batch must release the action controls');

assert.match(app.run('scheduleOptions()'),/value="quarterly" selected/);
assert.doesNotMatch(app.run('scheduleOptions()'),/value="daily"/);
assert.match(app.run(`scheduleOptions('daily')`),/每天（旧计划）/);
for(const value of ['three_days','weekly','monthly','quarterly','yearly','once'])assert.match(app.run('scheduleOptions()'),new RegExp('value="'+value+'"'));

const pausedPlan=harness();
pausedPlan.run(`rows=new Map([['example',{user:'example',schedule:'monthly',enabled:false}]]);route=async()=>{};`);
await pausedPlan.run(`action({dataset:{action:'toggle-plan',user:'example'}})`);
assert.ok(pausedPlan.calls.some(call=>call.path==='/subscriptions/example'),'Resuming a plan must update it');
assert.deepEqual(JSON.parse(JSON.stringify(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body)),{schedule:'monthly',enabled:true},'Resuming a plan must preserve its frequency');
pausedPlan.calls.length=0;
pausedPlan.run(`rows.get('example').enabled=false`);
await pausedPlan.listeners.get('change')({target:{id:'',dataset:{plan:'example'},value:'weekly',disabled:false,matches:()=>true}});
assert.equal(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body.enabled,false,'Changing a paused plan frequency must keep it paused');
pausedPlan.calls.length=0;
pausedPlan.run(`rows.get('example').enabled=true;rows.get('example').schedule='monthly'`);
await pausedPlan.run(`action({dataset:{action:'toggle-plan',user:'example'}})`);
assert.equal(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body.enabled,false,'Pausing must disable the recurring plan');
assert.equal(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body.schedule,'monthly');
pausedPlan.calls.length=0;
pausedPlan.run(`rows.get('example').schedule='once';rows.get('example').enabled=false`);
await pausedPlan.listeners.get('change')({target:{id:'',dataset:{plan:'example'},value:'weekly',disabled:false,matches:()=>true}});
assert.equal(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body.enabled,true,'Choosing a recurring frequency for a once plan enables it');
pausedPlan.context.closeMedia=()=>{};
pausedPlan.run(`rows.get('example').schedule='monthly';rows.get('example').enabled=false`);
await pausedPlan.run(`action({dataset:{action:'plan-user',user:'example'}})`);
pausedPlan.node('edit-schedule').value='weekly';pausedPlan.calls.length=0;
await pausedPlan.run('editSave()');
assert.equal(pausedPlan.calls.find(call=>call.path==='/subscriptions/example').body.enabled,false,'Editing frequency through blogger search must keep a paused plan paused');
pausedPlan.run(`api=async()=>({items:[{user:'example',display_name:'Example',schedule:'monthly',enabled:0,next_run:0}]})`);
assert.match(await pausedPlan.run('renderSubscriptions()'),/data-action="toggle-plan"[^>]*>恢复/,'Paused recurring plans expose resume');

const planRace=harness();
planRace.run(`rows=new Map([['example',{user:'example',schedule:'monthly',enabled:true}]]);route=async()=>{};
  api=(path,method,body)=>{calls.push({path,method,body});return new Promise(resolve=>finishPlan=resolve);};`);
const planToggle={dataset:{action:'toggle-plan',user:'example'},disabled:false};
const planSelect={id:'',dataset:{plan:'example'},value:'monthly',disabled:false,matches:()=>true};
const planRow={querySelectorAll:()=>[planToggle,planSelect]};
planToggle.closest=planSelect.closest=()=>planRow;planRace.context.planToggle=planToggle;
const pendingPlan=planRace.run('action(planToggle)');
assert.equal(planToggle.disabled,true,'Pause must lock both plan controls');
assert.equal(planSelect.disabled,true,'Pause must lock the frequency control');
planSelect.value='weekly';await planRace.listeners.get('change')({target:planSelect});
assert.equal(planRace.calls.length,1,'A frequency change cannot race a pending pause');
planRace.context.closeMedia=()=>{};
await assert.rejects(planRace.run(`action({dataset:{action:'plan-user',user:'example'}})`),/正在保存/,'Blogger plan edits must also wait for the same plan');
assert.equal(planRace.calls.length,1);
planRace.run('finishPlan({})');await pendingPlan;
assert.equal(planToggle.disabled,false);assert.equal(planSelect.disabled,false);
planRace.calls.length=0;planSelect.value='weekly';
const pendingFrequency=planRace.listeners.get('change')({target:planSelect});
assert.equal(planToggle.disabled,true);assert.equal(planSelect.disabled,true);
await planRace.run('action(planToggle)');
assert.equal(planRace.calls.length,1,'Pause cannot race a pending frequency change');
planRace.run('finishPlan({})');await pendingFrequency;
assert.equal(planToggle.disabled,false);assert.equal(planSelect.disabled,false);

const failedPlan=harness();
failedPlan.run(`rows=new Map([['example',{user:'example',schedule:'monthly',enabled:true}]]);route=async()=>{};api=async()=>{throw Error('offline')};`);
const failedToggle={dataset:{action:'toggle-plan',user:'example'},disabled:false};
const failedSelect={id:'',dataset:{plan:'example'},value:'weekly',disabled:false,matches:()=>true};
const failedRow={querySelectorAll:()=>[failedToggle,failedSelect]};failedToggle.closest=failedSelect.closest=()=>failedRow;
await failedPlan.listeners.get('change')({target:failedSelect});
assert.equal(failedSelect.value,'monthly','A failed frequency update restores the saved value');
assert.equal(failedSelect.disabled,false);assert.equal(failedToggle.disabled,false);
failedPlan.context.failedToggle=failedToggle;
await assert.rejects(failedPlan.run('action(failedToggle)'),/offline/);
assert.equal(failedSelect.disabled,false);assert.equal(failedToggle.disabled,false);
failedSelect.value='weekly';
failedPlan.run(`api=async()=>({});route=async()=>{throw Error('refresh failed')}`);
await failedPlan.listeners.get('change')({target:failedSelect});
assert.equal(failedSelect.value,'weekly','A saved frequency is not rolled back when only refresh fails');
assert.equal(failedSelect.disabled,false);assert.equal(failedToggle.disabled,false);
await assert.rejects(failedPlan.run('action(failedToggle)'),/refresh failed/);
assert.equal(failedPlan.run(`planMutationBusy.has('example')`),false,'A failed refresh releases the plan lock');
assert.equal(failedSelect.disabled,false);assert.equal(failedToggle.disabled,false);
const redrawnPlan=harness();
redrawnPlan.run(`planMutationBusy.add('example');api=async()=>({items:[{user:'example',display_name:'Example',schedule:'monthly',enabled:1,next_run:0}]})`);
const redrawn=await redrawnPlan.run('renderSubscriptions()');
assert.match(redrawn,/data-plan="example"[^>]*disabled/,'A redrawn plan keeps its frequency locked');
assert.match(redrawn,/data-action="toggle-plan"[^>]*disabled/,'A redrawn plan keeps pause locked');

const pendingSearch=harness();
await pendingSearch.run(`taskQuery='cheng';route()`);
assert.equal(pendingSearch.bulkButtons[0].disabled,false);
pendingSearch.calls.length=0;
pendingSearch.listeners.get('input')({target:{id:'task-search',value:''}});
assert.equal(pendingSearch.bulkButtons[0].disabled,true,'Search changes must disable visible batch controls immediately');
await pendingSearch.run(`action({dataset:{action:'task-bulk',operation:'delete',scope:'filtered'}})`);
assert.equal(pendingSearch.calls.some(call=>call.path==='/tasks/bulk'),false,'Changing search must block bulk operations until the new results load');
await pendingSearch.runTimer(200);
assert.equal(pendingSearch.bulkButtons[0].disabled,false);
await pendingSearch.run(`action({dataset:{action:'task-bulk',operation:'delete',scope:'filtered'}})`);
await pendingSearch.node('task-bulk-approve').onclick();
assert.equal(pendingSearch.calls.find(call=>call.path==='/tasks/bulk').body.q,'','Bulk actions resume with the displayed search after it loads');
const lateSearch=harness();
lateSearch.run(`api=(path,method,body,signal)=>new Promise(resolve=>pendingResult={resolve,signal});oldRoute=route();`);
lateSearch.listeners.get('input')({target:{id:'task-search',value:'new'}});
assert.equal(lateSearch.run('pendingResult.signal.aborted'),true,'Typing cancels an older task request');
lateSearch.run(`pendingResult.resolve({items:fixture,total:3,counts:{all:3,active:1,confirmation:0,attention:1,done:1}})`);
await lateSearch.run('oldRoute');
assert.equal(lateSearch.bulkButtons[0].disabled,true,'An old response cannot re-enable bulk controls for a new search');
const failedBatchSearch=harness();await failedBatchSearch.run('route()');
failedBatchSearch.run(`api=(path)=>path==='/tasks/bulk/preview'?new Promise((resolve,reject)=>failBatch=reject):Promise.resolve({});`);
const batchButton=failedBatchSearch.bulkButtons[0];batchButton.dataset.action='task-bulk';
batchButton.closest=selector=>selector==='[data-action]'?batchButton:null;
const failingClick=failedBatchSearch.listeners.get('click')({target:batchButton});
failedBatchSearch.listeners.get('input')({target:{id:'task-search',value:'new'}});
failedBatchSearch.run(`failBatch(Error('offline'))`);await failingClick;
assert.equal(batchButton.disabled,true,'A failed batch must not re-enable controls while new search results are pending');

const search=harness();
search.listeners.get('input')({target:{id:'task-search',value:'spacex'}});
assert.equal(search.calls.length,0,'Search should wait briefly before querying the server');
await search.runTimer(200);
assert.match(search.calls.find(call=>call.path.startsWith('/tasks?')).path,/q=spacex/);
assert.equal(search.run('selectedTask'),'done-id');
search.listeners.get('input')({target:{id:'task-search',value:'nasa'}});
await search.run(`location.search='?view=settings';route()`);
assert.equal([...search.timers.values()].some(timer=>timer.delay===200),false,'Leaving tasks must cancel a pending search');

const intake=harness();intake.node('intake-url').value='https://x.com/example/status/123';intake.node('intake-schedule').value='quarterly';
intake.run(`location.search='?view=bloggers';addNotices=[];window.xarchiveQueue={notifyQueued:data=>addNotices.push(data)};`);
await intake.node('intake-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
assert.equal(intake.calls.find(call=>call.method==='POST').body.schedule,'once','A single post never starts an automatic schedule');
assert.equal(intake.calls.find(call=>call.method==='POST').body.on_duplicate,'reuse');
assert.equal(intake.context.location.search,'?view=bloggers','Adding a post keeps the current route');
assert.deepEqual(intake.calls.map(call=>call.path),['/tasks']);
assert.equal(intake.run('addNotices.length'),1);
app.calls.length=0;
await app.run(`action({dataset:{action:'download-user',user:'spacex'}})`);
const submit=app.calls.find(call=>call.method==='POST');
assert.equal(submit.path,'/tasks');
assert.equal(submit.body.url,'@spacex');
assert.equal(submit.body.mode,'update','Immediate updates must not return the waiting history task');

app.run(`taskItems=[{id:'single-post',user:'example',post_id:'123',url:'https://x.com/example/status/123',status:'succeeded'}]`);
assert.match(app.run(`taskActions(taskItems[0])`),/data-action="download-task"/);
app.calls.length=0;
await app.run(`action({dataset:{action:'download-task',id:'single-post'}})`);
assert.equal(app.calls.find(call=>call.method==='POST').body.url,'https://x.com/example/status/123','Checking one post must keep the original target');
assert.equal(app.calls.find(call=>call.method==='POST').body.mode,'download','Checking a saved task preserves the existing download intake');
assert.equal(app.calls.find(call=>call.method==='POST').body.on_duplicate,'recheck','Explicit recheck must remain available');

await test('重复提交精确定位不在当前筛选或分页的任务，并读到点击时的真实状态',async()=>{
  const duplicate=harness();
  duplicate.run(`state={view:'tasks',offset:150};location.search='?view=tasks&offset=150';taskFilter='done';taskQuery='@someone';
    const originalApi=api;
    const old={id:'hidden-task',user:'fixture',post_id:'123',status:'running',progress:0,created:1792756800};
    api=async(path,method,body)=>{
      if(path==='/tasks/hidden-task'){calls.push({path,method});return {task:old};}
      if(path.startsWith('/tasks?')&&new URLSearchParams(path.split('?')[1]).get('q')==='hidden-task'){
        calls.push({path,method});return {items:[old],total:1,counts:{all:1,active:1}};
      }
      return originalApi(path,method,body);
    };
    notifyQueued({duplicate:true,outcome:{kind:'pending',task_id:'hidden-task'},task:{id:'hidden-task',status:'queued'}});
  `);
  assert.match(duplicate.node('intake-notice-text').textContent,/已在队列.*未重复添加/);
  assert.equal(duplicate.node('intake-notice-open').focused,true);
  await duplicate.node('intake-notice-open').onclick();
  assert.equal(duplicate.context.location.search,'?view=tasks&task=hidden-task');
  assert.match(duplicate.node('content').innerHTML,/data-task-id="hidden-task" data-task-target/);
  assert.match(duplicate.node('task-dialog-content').innerHTML,/下载中/);
  assert.equal(duplicate.node('task-dialog').open,true);
  assert.deepEqual(duplicate.calls.map(call=>call.path),['/tasks/hidden-task','/tasks?filter=all&q=hidden-task&limit=50&offset=0']);
  assert.ok(duplicate.calls.every(call=>call.method!=='POST'));
  await duplicate.run("navigate('tasks')");
  assert.equal(duplicate.run('taskQuery'),'');
});

await test('归档重复只打开真实帖子，缺失时保留现场且旧请求不会覆盖新提示',async()=>{
  const archive=harness();
  archive.run(`state={view:'bloggers'}; location.search='?view=bloggers';
    api=async(path,method)=>{calls.push({path,method});return {items:[{id:'123'}]};};
    navigate=async(view,values)=>{calls.push({view,values});posts.set('123',{id:'123'});return true;};
    notifyQueued({duplicate:true,task:null,outcome:{kind:'archived',post_id:'123'},archive_path:'javascript:alert(1)'});
  `);
  assert.equal(archive.node('intake-notice-open').textContent,'查看归档帖子');
  assert.match(archive.node('intake-notice-text').textContent,/已归档/);
  await archive.node('intake-notice-open').onclick();
  assert.equal(archive.calls[0].path,'/posts?post=123&limit=1&include_bloggers=false');
  assert.equal(archive.calls[1].view,'archive');
  assert.equal(archive.calls[1].values.post,'123');
  archive.calls.length=0;
  archive.run(`api=async(path)=>{calls.push({path});return {items:[]};};notifyQueued({duplicate:true,outcome:{kind:'archived',post_id:'124'}});`);
  await archive.node('intake-notice-open').onclick();
  assert.equal(archive.calls.length,1);
  assert.match(archive.node('intake-notice-text').textContent,/归档帖子已不存在/);
  assert.equal(archive.node('intake-notice-open').hidden,true);
  assert.equal(archive.node('intake-notice-dismiss').focused,true);
  archive.run(`
    let resolveOld;api=()=>new Promise(resolve=>{resolveOld=resolve;});
    notifyQueued({duplicate:true,outcome:{kind:'archived',post_id:'125'}});
    oldNotice=$('intake-notice-open').onclick();
    notifyQueued({duplicate:true,outcome:{kind:'completed',task_id:'completed'}});
    resolveOld({items:[{id:'125'}]});
  `);
  await archive.run('oldNotice');
  assert.match(archive.node('intake-notice-text').textContent,/完成记录.*未找到归档/);
  assert.equal(archive.node('intake-notice-open').textContent,'定位下载任务');
  assert.equal(archive.calls.length,1,'较早的读取不能执行跳转');
});

await test('被删除的重复任务不跳转，可疑目标和未验证文案不会变成链接',async()=>{
  const missing=harness();
  missing.run(`
    api=async()=>{throw Object.assign(Error('<img src=x onerror=alert(1)>'),{status:404});};
    notifyQueued({duplicate:true,task:{id:'existing'},archive_path:'javascript:alert(1)'});
  `);
  await missing.node('intake-notice-open').onclick();
  assert.equal(missing.context.location.search,'?view=tasks');
  assert.equal(missing.node('intake-notice-open').hidden,true);
  assert.equal(missing.node('intake-notice-text').textContent,'这条下载记录已不存在。');
  missing.run(`notifyQueued({duplicate:true,outcome:{kind:'archived',post_id:'../not-a-post'}});`);
  assert.equal(missing.node('intake-notice-open').hidden,true);
});

await test('详情使用已有定时刷新进度和终态，保留可继续操作的按钮和键盘焦点',async()=>{
  const details=harness(),content=details.node('task-dialog-content');
  const keep=details.node('demo-view-archive'),cancel=details.node('demo-cancel'),remove=details.node('demo-delete');
  cancel.dataset.taskWhen='cancel';remove.dataset.taskWhen='remove';remove.hidden=true;keep.disabled=true;
  content.querySelectorAll=()=>[cancel,remove];
  details.context.document.activeElement=keep;
  await details.run(`
    initial={...fixture[0],status:'queued',wait_reason:'等待账号等候',progress:0};
    current={...initial};taskItems=[initial];
    api=async(path,method)=>{calls.push({path,method});return {task:current};};
    showTaskSelection(initial.id);
  `);
  const originalMarkup=content.innerHTML;
  details.run(`current={...initial,status:'running',wait_reason:'',progress:8,scanned_posts:9,progress_summary:'已扫描 9 条帖子'};`);
  await details.intervals[0]();
  assert.deepEqual(details.calls.map(call=>call.path),['/tasks/running-id']);
  assert.match(details.node('.task-detail-result').innerHTML,/下载中|正在下载/);
  assert.match(details.node('.task-detail-result').innerHTML,/8 条帖子/);
  details.run(`current={...current,status:'succeeded',wait_reason:'等待账号等候',new_posts:2};`);
  await details.intervals[0]();
  assert.match(details.node('.task-detail-result').innerHTML,/已完成.*新增 2 篇帖子/);
  assert.doesNotMatch(details.node('.task-detail-result').innerHTML,/等待账号等候|task-progress-bar/);
  assert.equal(content.innerHTML,originalMarkup,'不会替换详情根节点');
  assert.equal(details.context.document.activeElement,keep);
  assert.equal(keep.disabled,true,'保留其他控件自己的禁用状态');
  assert.equal(cancel.hidden,true);
  assert.equal(remove.hidden,false);
  assert.equal(details.intervals.length,1);
});

await test('详情丢弃关闭重开、切换选中任务与离页后晚到的旧响应',async()=>{
  const details=harness();
  await details.run(`
    detailReads=[];
    api=(path,method,body,signal)=>new Promise(resolve=>detailReads.push({path,signal,resolve}));
    showTaskSelection('running-id');
  `);
  details.run(`oldPoll=pollTasksView(); duplicatePoll=pollTasksView();`);
  assert.equal(details.run('detailReads.length'),1,'同一个详情不重叠请求');
  await details.run(`$('task-dialog').close();showTaskSelection('running-id');`);
  assert.equal(details.run('detailReads[0].signal.aborted'),true);
  details.run(`newPoll=pollTasksView();`);
  assert.equal(details.run('detailReads.length'),2);
  details.run(`detailReads[1].resolve({task:{...fixture[0],status:'succeeded',new_posts:6}});`);
  await details.run('newPoll');
  details.run(`detailReads[0].resolve({task:{...fixture[0],status:'queued',wait_reason:'过期排队状态'}});`);
  await details.run('oldPoll');
  assert.match(details.node('.task-detail-result').innerHTML,/新增 6 篇帖子/);
  assert.equal(details.run('linkedTask.status'),'succeeded');
  assert.equal(details.run("taskItems.find(task=>task.id==='running-id').status"),'succeeded');
  details.run(`pollBeforeSelection=pollTasksView();`);
  await details.run(`showTaskSelection('failed-id');`);
  details.run(`detailReads[2].resolve({task:{...fixture[0],status:'retry'}});`);
  await details.run('pollBeforeSelection');
  assert.equal(details.run('linkedTask.id'),'failed-id');
  assert.match(details.node('task-dialog-content').innerHTML,/@chengstudio/);
  details.run(`pollBeforeLeave=pollTasksView();state={view:'archive'};$('task-dialog').close();detailReads[3].resolve({task:{...fixture[1],status:'succeeded'}});`);
  await details.run('pollBeforeLeave');
  assert.equal(details.node('task-dialog').open,false);
  assert.doesNotMatch(details.node('.task-detail-result').innerHTML,/检查完成/);
});

await test('上次对话框晚到的原生 close 事件不会取消仍在加载的新详情',async()=>{
  const details=harness();
  await details.run(`showTaskSelection('running-id');`);
  details.node('task-dialog').open=false; // Browser has closed, but hasn't yet dispatched the close event.
  details.run(`
    api=(path,method,body,signal)=>new Promise(resolve=>{offPageRequest={path,signal,resolve};});
    reopening=showTaskSelection('off-page',new AbortController().signal);
  `);
  details.node('task-dialog').onclose();
  assert.equal(details.run('offPageRequest.signal.aborted'),false);
  details.run(`offPageRequest.resolve({task:{...fixture[1],id:'off-page'}});`);
  await details.run('reopening');
  assert.equal(details.run('linkedTask.id'),'off-page');
  assert.equal(details.node('task-dialog').open,true);
});

await test('归档详情只从可信的现有单帖渲染显式重查，连续激活只提交一次',async()=>{
  const check=harness(),button=check.node('recheck-action');
  button.dataset={action:'recheck-post',id:'9905'};
  check.run(`
    state={view:'archive',post:'9905'};
    const saved={id:'9905',user:'current',display_name:'测试',url:'https://x.com/source/status/9905',media:[]};
    posts.set(saved.id,saved);
    api=(path,method,body)=>new Promise(resolve=>{calls.push({path,method,body});finishRecheck=resolve;});
  `);
  assert.match(check.run("postCard(saved,true)"),/data-action="recheck-post".*再次检查此帖/);
  assert.doesNotMatch(check.run("postCard(saved,false)"),/recheck-post/);
  assert.doesNotMatch(check.run("postCard({...saved,url:'https://x.com/source/status/9906'},true)"),/recheck-post/);
  assert.doesNotMatch(check.run("postCard({...saved,url:'https://x.com.evil.test/source/status/9905'},true)"),/recheck-post/);
  assert.deepEqual(check.calls,[],'渲染或打开详情不会写入队列');
  check.context.button=button;
  check.run('firstTap=action(button);secondTap=action(button);');
  await check.run('secondTap');
  assert.equal(button['aria-disabled'],'true');
  assert.equal(check.calls.length,1);
  const body=check.calls[0].body;
  assert.equal(body.url,'https://x.com/source/status/9905');
  assert.equal(body.on_duplicate,'recheck');
  assert.equal(body.mode,'download');
  check.run(`window.xarchiveQueue={notifyQueued(){}};finishRecheck({task:{id:'real-task'},duplicate:false});`);
  await check.run('firstTap');
  assert.equal(button['aria-disabled'],'false');
  assert.match(check.node('toast').textContent,/已提交再次检查/);
  check.run("state={view:'archive',post:'another'};");
  await assert.rejects(check.run('action(button)'),/找不到这篇归档帖子/);
  assert.equal(check.calls.length,1);
});

app.run(`location.search='?view=settings&section=updates';state={view:'settings',section:'updates'};api=async(path)=>path==='/settings/groups/capture'?{values:{proxy_configured:true}}:{proxy_configured:true,default_schedule:'monthly'}`);
assert.match(await app.run('renderSettings()'),/id="proxy"/);
app.run(`api=async(path,method,body)=>{calls.push({path,method,body});return {proxy_configured:true}};route=async()=>{}`);
app.node('proxy').value='http://proxy.example:7890';
app.node('clear-proxy').checked=false;
app.node('default-schedule').value='monthly';
app.run('bindSettings()');app.calls.length=0;
await app.node('settings-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
assert.equal(app.calls.find(call=>call.method==='PATCH').body.x_proxy,'http://proxy.example:7890');
app.node('proxy').value='';app.node('clear-proxy').checked=true;app.calls.length=0;
await app.node('settings-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
assert.equal(app.calls.find(call=>call.method==='PATCH').body.clear_proxy,true);

const diagnostics=harness();
const diagnosticTask={...fixture[1],user:'example',post_id:'123',url:'javascript:alert(1)'};
diagnostics.context.diagnosticTask=diagnosticTask;
assert.match(diagnostics.run("taskDetails({...diagnosticTask,lane:'fast'})"), /快通道/);
assert.match(diagnostics.run("taskDetails({...diagnosticTask,lane:'slow'})"), /慢通道/);
assert.doesNotMatch(diagnostics.run('taskDetails(diagnosticTask)'), /快通道|慢通道/);
assert.doesNotMatch(diagnostics.run("taskCard({...diagnosticTask,lane:'fast'})"), /快通道/);
for(const render of ['taskCard','taskDetails']){
  const html=diagnostics.run(`${render}(diagnosticTask)`);
  assert.match(html,/href="https:\/\/x\.com\/example\/status\/123"/);
  assert.match(html,/target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html,/href="javascript:/);
}
diagnostics.run(`diagnosticTask.user='evil.test/path';diagnosticTask.post_id='bad'`);
assert.doesNotMatch(diagnostics.run('taskCard(diagnosticTask)'),/href="https:\/\/x\.com/,'Invalid task identities must not create an X link');
diagnostics.run(`taskItems=[{user:'nasa',id:'one',status:'failed'},{user:'nasa_news',id:'two',status:'failed'}];taskFilter='all';taskQuery='@nasa'`);
assert.equal(diagnostics.run('filteredTasks().length'),1,'An @handle task filter must match the exact author');
diagnostics.run(`taskCooldownUntil=Date.now()/1000+3600;later=Date.now()/1000+7200`);
assert.match(diagnostics.run(`taskResult({status:'queued',next_run:0})`),/整个队列/);
assert.equal(diagnostics.run(`taskResult({status:'retry',next_run:later}).includes(date(later))`),true,'A later task retry must not be shown before its own next_run');

const unified=harness();
unified.run(`summary={user:'example',display_name:'Example Summary',post_count:12,media_count:20,favorite_count:3,subscribed:true,enabled:true,schedule:'quarterly',next_run:1792890000,last_success_at:1792700000,last_post_at:'2026-10-23 12:00:00',active_task:null};
  normalApi=api;api=(path,method='GET',body)=>{if(path.startsWith('/posts?')){calls.push({path,method,body});return Promise.resolve({items:[],total:0,snapshot:1,bloggers:[summary],blogger_total:1});}return normalApi(path,method,body);};`);
for(const view of ['archive','favorites','bloggers','subscriptions','tasks','settings']){
  unified.run(`state={view:'${view}',order:'timeline'};location.search='?view=${view}'`);unified.node('search').value='@example';
  unified.node('command-scope').value='archive';unified.run('renderCommandResults()');
  await unified.node('search-form').onsubmit({preventDefault(){}});
  assert.equal(new URLSearchParams(unified.context.location.search).get('view'),null,'Every global search must open the shared archive results');
  assert.equal(new URLSearchParams(unified.context.location.search).get('q'),'@example');
  assert.match(unified.node('content').innerHTML,/Example Summary/);
  assert.match(unified.node('content').innerHTML,/最近成功更新/);
  assert.match(unified.node('content').innerHTML,/内容收录到/);
  assert.match(unified.node('content').innerHTML,/每季度一次/);
  assert.match(unified.node('content').innerHTML,/data-action="plan-user"/);
}
const searchRequests=unified.calls.filter(call=>call.path.startsWith('/posts?')).length;
unified.run(`queuedNotices=[];window.xarchiveQueue={notifyQueued:data=>queuedNotices.push(data)};`);
const searchLocation=unified.context.location.search;
await unified.run(`action({dataset:{action:'download-user',user:'example'}})`);
assert.equal(unified.calls.filter(call=>call.path.startsWith('/posts?')).length,searchRequests,'An update must not reload the visible feed');
assert.equal(unified.context.location.search,searchLocation,'An update leaves the user on the current page');
assert.equal(unified.run('queuedNotices.length'),1,'The queue receives one notification');
await unified.run(`action({dataset:{action:'user-tasks',user:'example'}})`);
assert.equal(unified.run('taskQuery'),'@example');
assert.match(unified.calls.findLast(call=>call.path.startsWith('/tasks?')).path,/q=%40example/);
unified.run(`summary.last_success_at=null;state={view:'archive',q:'example',offset:0}`);
assert.match(await unified.run('renderArchive()'),/暂无记录/);
unified.run(`summary.subscribed=false;summary.enabled=false;summary.schedule='quarterly'`);
const pausedSummary=unified.run('searchBloggerCard(summary)');
assert.match(pausedSummary,/每季度一次/);
assert.match(pausedSummary,/已暂停/);
assert.doesNotMatch(pausedSummary,/未设计划/,'A paused plan still has its saved frequency');
unified.run(`summary.schedule='once'`);
const onceSummary=unified.run('searchBloggerCard(summary)');
assert.match(onceSummary,/仅下载这一次/);
assert.match(onceSummary,/不自动更新/);
assert.doesNotMatch(onceSummary,/未设计划/,'A once plan is present even though it is not automatically enabled');
const draftSearch=harness();await draftSearch.run('route()');draftSearch.node('search').value='@draft';
await draftSearch.intervals[0]();
assert.equal(draftSearch.node('search').value,'@draft','Background task refresh must not erase an unsubmitted global search');

const overview=harness();
overview.run(`state={view:'archive',order:'timeline'};
  window.xarchiveQueue=undefined;
  const stubApi=api;api=(path)=>path==='/stats'
    ?stubApi(path).then(data=>({...data,featured_bloggers:[{user:'nasa',display_name:'NASA'}]}))
    :stubApi(path);`);
await overview.intervals[0]();
assert.deepEqual(overview.calls.map(call=>call.path),['/stats'],'Periodic overview must not request full blogger summaries');
assert.equal(overview.run('overviewData.featured_bloggers[0].display_name'),'NASA');
assert.equal(overview.run('overviewData.active_tasks'),1);
for(const id of ['queue-badge','rail-task-count','mobile-task-count'])assert.equal(overview.node(id).textContent,'');

const history=harness();
history.run(`pendingTask={...fixture[1],id:'history-id',status:'awaiting_confirmation',task_kind:'history',total_posts:null,media_posts:1001,media_complete:false};taskItems=[pendingTask];taskFilter='all';taskQuery='';`);
const historyCard=history.run('taskCard(pendingTask)');
assert.match(historyCard,/待确认/);
assert.match(historyCard,/总帖数未知/);
assert.match(historyCard,/至少 1001 条含媒体帖子/);
assert.match(historyCard,/选择范围/);
assert.doesNotMatch(historyCard,/data-choice=/,'History choices belong in the task dialog');
const historyDetails=history.run('taskDetails(pendingTask)');
for(const choice of ['all','recent300','skip'])assert.match(historyDetails,new RegExp('data-choice="'+choice+'"'));
assert.doesNotMatch(history.run('taskActions(pendingTask)'),/data-action="delete"/,'Pending history must be cancelled before deleting');
history.run(`pendingTask.media_complete=true;pendingTask.total_posts=2048;`);
assert.match(history.run('taskCard(pendingTask)'),/X 显示 2048 条帖子/);
assert.match(history.run('taskCard(pendingTask)'),/已发现 1001 条含媒体帖子/);
assert.doesNotMatch(history.run('taskCard(pendingTask)'),/至少 1001/,'An exhausted media scan has an exact count');
history.run(`taskFilter='confirmation'`);
assert.equal(history.run('filteredTasks().length'),1);
await history.run(`action({dataset:{action:'confirm-history',id:'history-id',choice:'recent300'}})`);
const confirmed=history.calls.find(call=>call.path==='/tasks/history-id/confirm');
assert.equal(confirmed.method,'POST');assert.equal(confirmed.body.choice,'recent300');
assert.match(history.run(`taskCard({...fixture[0],task_kind:'incremental'})`),/增量更新/);
assert.match(history.run(`taskCard({...fixture[0],task_kind:'history',history_choice:'recent300'})`),/最近 300 条/);
assert.doesNotMatch(history.run(`taskActions({...fixture[1],status:'cancelled',history_choice:'skip'})`),/data-action="retry"/,'Skipped history must not silently resume through retry');
assert.match(history.run(`taskResult({...fixture[0],progress:12})`),/已处理 12 条帖子/,'Progress counts posts, not media files');
history.run('taskCooldownUntil=0');
assert.match(history.run(`taskResult({status:'retry',cooldown_scope:'task',cooldown_reason:'查询额度等待',next_run:Date.now()/1000+1800})`),/仅此任务/);

const directory=harness();
directory.run(`
  const allPeople=Array.from({length:91},(_,index)=>({
    user:'user'+String(index).padStart(2,'0'),display_name:'Name '+String(index).padStart(2,'0'),
    enabled:true,schedule:'monthly',featured:index%2,next_run:index,post_count:7
  }));
  api=async(path,method,body)=>{
    calls.push({path,method,body});
    if(method==='PATCH')return {};
    return {items:path==='/bloggers?featured=true'?allPeople.filter(person=>person.featured):allPeople};
  };
  location.search='?view=subscriptions&featured=1&plan_order=name';
`);
await directory.run('route()');
assert.equal((directory.node('content').innerHTML.match(/data-plan-user=/g)||[]).length,30);
assert.match(directory.node('content').innerHTML,/class="badge plan-enabled">已启用/);
await directory.node('next').onclick();
assert.equal((directory.node('content').innerHTML.match(/data-plan-user=/g)||[]).length,15);
assert.equal(directory.run('state.plan_order'),'name');
assert.equal(directory.run('state.featured'),true);
assert.equal(directory.node('next').disabled,true);
await directory.node('previous').onclick();
assert.equal(directory.calls.length,1,'Changing only a directory page must reuse the already loaded rows');
await directory.run('route()');
assert.equal(directory.calls.length,2,'An explicit refresh must fetch the directory again');
await directory.run("action({dataset:{action:'toggle-plan',user:'user01'}})");
assert.equal(directory.calls.filter(call=>call.path==='/subscriptions').length,3,'Mutations refresh subscription data');
await directory.run("navigate('bloggers',{featured:1})");
directory.context.closeMedia=()=>{};
await directory.run("action({dataset:{action:'user',user:'user01'}})");
assert.equal(directory.context.location.search,'?user=user01','Directory identity opens the canonical profile route');
await directory.run("navigate('bloggers',{featured:1})");
await directory.node('next').onclick();
assert.equal((directory.node('content').innerHTML.match(/class="directory-row"/g)||[]).length,15);
assert.equal(directory.calls.filter(call=>call.path==='/bloggers?featured=true').length,2,'Paging reuses already loaded legacy rows');
await directory.run("navigate('bloggers')");
assert.equal(directory.calls.at(-1).path,'/bloggers','Changing a directory filter must fetch the correct list');

console.log('Task cards, history confirmation, count bounds, global author search, X diagnostics, queue cooldown, bulk actions and race-safe navigation passed.');


test('下载列表与深链接详情根据各自 DTO 控制可见的重试按钮', async t => {
  const evidence = process.env.XA3_RETRY_FIXTURE &&
    JSON.parse(fs.readFileSync(process.env.XA3_RETRY_FIXTURE, 'utf8'));
  const id = evidence?.identifier ?? 'fixture-retry';
  const visibleRetry = html => [...html.matchAll(/<button\b[^>]*>/g)].some(([tag]) =>
    tag.includes('data-action="retry"') && tag.includes('data-id="' + id + '"') && !/\shidden(?=[\s>])/.test(tag));
  for (const [phase, allowed] of [['blocked', false], ['available', true]]) {
    const record = {...fixture[1], id, actions:{can_retry:allowed,can_cancel:true,can_delete:true,can_confirm:false}};
    const data = evidence?.[phase] ?? {
      list:{items:[record],total:1,counts:{all:1,attention:1}}, detail:{task:record},
    };
    await t.test(phase + ' list', async () => {
      const page = harness();
      page.context.retryList = data.list;
      await page.run("api=async path=>{if(path.startsWith('/tasks?'))return retryList;throw Error(path)};route()");
      const html = page.node('content').innerHTML;
      assert.ok(html.includes('data-task-id="' + id + '"'));
      assert.equal(visibleRetry(html), allowed);
    });
    await t.test(phase + ' detail', async () => {
      const page = harness();
      page.context.retryDetail = data.detail;
      page.context.retryId = id;
      await page.run(`location.search='?view=tasks&task='+retryId;
        api=async path=>{calls.push({path});if(path.startsWith('/tasks?'))return {items:[],total:0};
          if(path==='/tasks/'+retryId)return retryDetail;throw Error(path)};route()`);
      assert.ok(page.calls.some(call => call.path === '/tasks/' + id));
      assert.equal(page.node('task-dialog').open, true);
      const html = page.node('task-dialog-content').innerHTML;
      assert.match(html, /data-action="delete"/);
      assert.equal(visibleRetry(html), allowed);
    });
  }
});
