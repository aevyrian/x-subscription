import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = new vm.Script(fs.readFileSync(new URL('../xarchive/static/management.js', import.meta.url), 'utf8'));
const backupIdle = {items:[], task:{running:false}, schedule:{enabled:true,hour:3,minute:30,retain:7}};

function management(api) {
  const nodes = new Map(), calls = [], notices = [], navigations = [], timers = [], document = {
    activeElement: null, dialog: null, querySelector(selector) { return selector.includes('dialog') ? this.dialog : selector==='.task-bulk-actions' ? node(selector) : null; },
    querySelectorAll: () => [], addEventListener() {},
  };
  function node(id) {
    if (!nodes.has(id)) {
      let html = '';
      nodes.set(id, { writes: 0, textContent: '', value: '', checked: false, dataset: {}, querySelector: key => id==='.task-bulk-actions'?node(key.slice(1)):null, setAttribute() {}, focus() {},
        parentElement:{insertAdjacentHTML(position,html){node('task-bulk-toolbar').insertion={position,html};}},
        get innerHTML() { return html; }, set innerHTML(value) { this.writes++; html = value; } });
    }
    return nodes.get(id);
  }
  const storage=new Map(),windowEvents=new Map(),themeEvents=[];
  const context = vm.createContext({ URLSearchParams, document, $: node, api: (...args) => (calls.push(args), api(...args)),
    esc: value => String(value ?? '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])),
    date: value => String(value || '—'), icon: () => '', avatar: () => '', xLink: () => '', empty: title => title,
    scheduleOptions: () => '<option value="weekly">每七天一次</option>', toast: message => notices.push(message),
    handleError: error => { throw error; }, route: async () => {}, keepMobileFilters: load => load(), overview: async () => {}, showEdit: () => {},
    navigate: (...args) => navigations.push(args),
    pagination: () => {}, confirm: () => true, window: { scrollY: 200, scrollTo() {},addEventListener(name,fn){windowEvents.set(name,fn);},dispatchEvent(event){themeEvents.push(event);windowEvents.get(event.type)?.(event);} },
    CustomEvent: class {constructor(type,{detail}){this.type=type;this.detail=detail;}},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,val)=>storage.set(key,val)},
    location: { search: '' }, history: { replaceState() {} }, setTimeout: callback => timers.push(callback), clearTimeout() {},
  });
  vm.runInContext(`let state={view:'tasks',offset:0}, renderSequence=0, routeController, total=0, rows, directoryOwner, settings={};
    let taskItems=[], taskFilter='all', taskQuery='', selectedTask='', taskLoadError='', taskCounts={},
    taskSelectionReady=true, taskMutationBusy=false, taskCooldownUntil=0;
    const planMutationBusy=new Set(), cadence={weekly:'每七天一次'}, statuses={running:'下载中',failed:'失败'};`, context);
  source.runInContext(context);
  return { run: code => vm.runInContext(code, context), context, node, calls, notices, document, navigations, timers,storage,themeEvents };
}

test('体积可读，零值和非数字不显示 NaN', () => {
  const { run } = management();
  assert.equal(run('typeof formatBytes'), 'function');
  assert.deepEqual(Array.from(run('[0, 1023, 1536, 448790528, null, -1].map(formatBytes)')),
    ['0 B', '1023 B', '1.5 KB', '428 MB', '0 B', '0 B']);
});

test('八组设置和中英文关键词可直达真实字段与旧链接', () => {
  const m=management();
  const index=m.context.window.XArchiveManagement.getSettingsSearchIndex();
  assert.deepEqual([...new Set(index.map(row=>row.group))],['accounts','capture','schedule','ai','scriptcat','storage','appearance','product-info']);
  for(const [query,group,field] of [['COOKIE','accounts','cookies'],['代理','capture','proxy'],['Webhook','ai','analysis-connections'],['热备','storage','management-backups'],['去重','storage','management-maintenance'],['深色','appearance','settings-theme']]) {
    const hits=m.run(`managementSettingsMatches(${JSON.stringify(query)})`);
    assert.ok(hits.some(row=>row.group===group&&row.field===field),query);
  }
  m.context.window.XArchiveManagement.openSettings({group:'about',query:'热备'});
  assert.equal(m.navigations[0][0],'settings');
  assert.equal(m.navigations[0][1].section,'storage');
  assert.equal(m.navigations[0][1].settings_q,'热备');
});

test('任务在工具栏下确认预览快照，409 页内提示并刷新，不重发', async () => {
  let executeStatus=409;
  const m=management(async (path,method,body)=>{
    if(path==='/tasks/bulk/preview')return {snapshot_id:'snap',expires_at:Date.now()/1000+300,
      ...(body.scope==='selected'?{matched:1,eligible:1,skipped:0}:{matched:81,eligible:17,skipped:64})};
    if(path==='/tasks/bulk'&&executeStatus)throw Object.assign(Error('drift'),{status:executeStatus});
    return {affected:1,skipped:0};
  });
  m.context.confirm=()=>assert.fail('不能弹出原生确认框');
  await m.run(`taskQuery=' @alice ';total=81;runTaskBulk({dataset:{operation:'retry',scope:'filtered'}})`);
  assert.deepEqual(m.calls.map(([path])=>path),['/tasks/bulk/preview']);
  assert.equal(m.node('task-bulk-toolbar').insertion.position,'afterend');
  assert.match(m.node('task-bulk-toolbar').insertion.html,/确认执行.*放弃/s);
  assert.equal(m.node('task-bulk-confirmation').hidden,false);
  assert.match(m.node('task-bulk-confirm-summary').textContent,/全筛选结果.*重试.*81.*17.*64/s);
  assert.match(m.node('task-bulk-confirm-expiry').textContent,/有效/);
  await m.node('task-bulk-approve').onclick();
  assert.deepEqual(m.calls.map(([path])=>path),['/tasks/bulk/preview','/tasks/bulk']);
  assert.equal(m.calls[0][2].scope,'filtered');
  assert.equal(m.calls[1][2].snapshot_id,'snap');
  assert.match(m.node('task-bulk-confirm-summary').textContent,/任务状态已变化，请重新预览确认/);
  assert.equal(m.node('task-bulk-approve').hidden,true);
  assert.equal(m.navigations.at(-1)[0],'tasks');
  executeStatus=0;m.calls.length=0;
  await m.run(`taskBulkSelected.add('safe');runTaskBulk({dataset:{operation:'cancel',scope:'selected'}})`);
  assert.equal(m.calls.length,1);
  assert.equal(JSON.stringify(m.calls[0][2]),JSON.stringify({action:'cancel',scope:'selected',task_ids:['safe']}));
  assert.match(m.node('task-bulk-confirm-summary').textContent,/已选.*1/);
  await m.node('task-bulk-approve').onclick();
  assert.equal(m.calls[1][2].snapshot_id,'snap');
});

test('放弃、筛选变化或快照过期均不会提交任务', async () => {
  let expiresAt=Date.now()/1000+300;
  const m=management(path=>{
    assert.equal(path,'/tasks/bulk/preview');
    return {snapshot_id:'snap',matched:8,eligible:6,skipped:2,expires_at:expiresAt};
  });
  m.run('total=8');
  const preview=()=>m.run(`runTaskBulk({dataset:{operation:'cancel',scope:'filtered'}})`);
  await preview();
  m.node('task-bulk-abandon').onclick();
  assert.equal(m.node('task-bulk-confirmation').hidden,true);
  await m.node('task-bulk-approve').onclick();
  await preview();
  m.run(`taskQuery='其他';renderSequence++;updateTaskControls()`);
  await m.node('task-bulk-approve').onclick();
  expiresAt=Date.now()/1000-1;
  await preview();
  await m.node('task-bulk-approve').onclick();
  assert.match(m.node('task-bulk-confirm-summary').textContent,/已过期/);
  assert.deepEqual(m.calls.map(([path])=>path),Array(3).fill('/tasks/bulk/preview'));
});

test('任务已选可跨页而不跨筛选，离开预览页面后绝不提交快照', async () => {
  let release;
  const m=management(async path=>{
    assert.equal(path,'/tasks/bulk/preview');
    return new Promise(resolve=>{release=resolve;});
  });
  m.run(`updateTaskControls();taskBulkSelected.add('page-one');state.offset=50;updateTaskControls();taskBulkSelected.add('page-two')`);
  assert.equal(m.run('taskBulkSelected.size'),2);
  m.run(`taskQuery='new';updateTaskControls();total=10`);
  assert.equal(m.run('taskBulkSelected.size'),0);
  const waiting=m.run(`runTaskBulk({dataset:{operation:'delete',scope:'filtered'}})`);
  m.run(`renderSequence++;state={view:'settings',section:'accounts'}`);
  release({snapshot_id:'stale',matched:10,eligible:10,skipped:0});
  await waiting;
  assert.deepEqual(m.calls.map(([path])=>path),['/tasks/bulk/preview']);
  assert.equal(m.run('taskMutationBusy'),false);
});

test('设置搜索随输入变化，点击结果携带字段，返回手机分组列表', async () => {
  const m=management(async()=>({}));
  m.run(`state={view:'settings',section:'accounts'}; bindSettings()`);
  m.node('settings-search').value='Webhook';m.node('settings-search').oninput();
  assert.match(m.node('settings-results').innerHTML,/data-setting-group="ai" data-setting-field="analysis-connections"/);
  const target={closest:()=>({dataset:{settingGroup:'ai',settingField:'analysis-connections'}})};
  m.node('settings-results').onclick({target});
  assert.equal(m.navigations.at(-1)[1].settings_field,'analysis-connections');
  m.node('settings-back').onclick();
  assert.deepEqual(m.navigations.at(-1),['settings']);
  assert.match(await m.run('renderSettings()'),/data-settings-detail="false"/);
});

test('抓取、调度走实际分组字段，旧代理回退不覆盖默认计划', async () => {
  let captureAvailable=true;
  const m=management(async (path,method)=>{
    if(path==='/settings')return {default_schedule:'weekly',proxy_configured:true};
    if(path.endsWith('/capture')&&!captureAvailable)throw Object.assign(Error('old server'),{status:404});
    if(path.endsWith('/capture')&&method==='GET')return {values:{timeout_minutes:12}};
    if(path.endsWith('/schedule')&&method==='GET')return {values:{default_schedule:'weekly',work_window:{start:'08:00',end:'18:00'}}};
    return {};
  });
  const submit={preventDefault(){},submitter:{disabled:false}};
  m.run(`state={view:'settings',section:'capture'}`);
  assert.match(await m.run('renderSettings()'),/id="capture-timeout"[^>]*value="12"/);
  m.run('bindSettings()');
  m.node('proxy').value='http://proxy.example.test:8123';m.node('capture-timeout').value='15';
  await m.node('settings-form').onsubmit(submit);
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),JSON.stringify(['/settings/groups/capture','PATCH',{x_proxy:'http://proxy.example.test:8123',timeout_minutes:15}]));
  captureAvailable=false;
  await m.run('renderSettings()');m.run('bindSettings()');
  m.node('clear-proxy').checked=true;
  await m.node('settings-form').onsubmit(submit);
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),JSON.stringify(['/settings','PUT',{default_schedule:'weekly',clear_proxy:true}]));
  m.run(`state.section='schedule'`);
  assert.match(await m.run('renderSettings()'),/工作窗口与限流阈值当前只读/);
  m.run('bindSettings()');m.node('default-schedule').value='weekly';
  await m.node('settings-form').onsubmit(submit);
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),JSON.stringify(['/settings/groups/schedule','PATCH',{default_schedule:'weekly'}]));
});

test('ScriptCat 清密与界面主题同步、导出台携带范围和本机默认值', async () => {
  const m=management(async()=>({}));
  m.run(`state={view:'settings',section:'scriptcat'};bindSettings()`);
  await m.node('clear-connection-password').onclick();
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),JSON.stringify(['/settings/groups/scriptcat','PATCH',{clear_password:true}]));
  m.storage.set('xarchive_theme','dark');m.run(`state.section='appearance'`);
  assert.match(await m.run('renderSettings()'),/value="dark" selected/);
  m.run('bindSettings()');m.node('settings-theme').value='light';m.node('settings-theme').onchange();
  assert.equal(m.themeEvents.at(-1).detail.theme,'light');
  m.context.window.dispatchEvent({type:'xarchive:theme-change',detail:{theme:'system'}});
  assert.equal(m.node('settings-theme').value,'system');
  const ctx={scope:'current',filters:{user:'alice',tag:'研究'}};
  const mgmt=m.context.window.XArchiveManagement;
  mgmt.openExports(ctx);
  assert.equal(m.navigations.at(-1)[0],'exports');
  assert.equal(m.navigations.at(-1)[1].user,'alice');
  m.storage.set('xarchive_export_defaults',JSON.stringify({token_budget:16000,reply_reserve:800,format:'jsonl'}));
  let options,root,switchTo;
  m.context.window.XArchiveExportStudio={mount(node,opts){root=node;options=opts;return {setContext(value){switchTo=value;}};}};
  m.run(`state.view='exports'`);mgmt.openExports(ctx);
  assert.equal(root,m.node('exports-studio-root'));
  assert.equal(options.context,ctx);
  assert.equal(options.defaults.token_budget,16000);
  const other={scope:'selected',postIds:['1','2']};mgmt.openExports(other);
  assert.equal(switchTo,other);
});

test('人物图鉴保留服务端分页、筛选、体积和告警，行内只留星标', async () => {
  const m = management(async () => ({ items: [{ user: 'nasa', media_bytes: 1048576, failed_tasks: 2 }], total: 89 }));
  m.run(`state={view:'bloggers',offset:30,featured:true};
    Object.assign(managementFilters.bloggers,{q:'测试',sort:'size',health:'attention'});`);
  const html = await m.run('renderBloggers()');
  assert.equal(m.calls[0][0], '/bloggers?featured=true');
  assert.deepEqual(Object.fromEntries(m.calls[0][4]), { q: '测试', sort: 'size', health: 'attention', limit: '30', offset: '30' });
  assert.equal(m.run('total'), 89);
  assert.match(html, /1 MB/);
  assert.match(html, /2 项失败/);
  assert.match(html, /data-action="user" data-user="nasa"/);
  assert.match(html, /data-action="feature-blogger" data-user="nasa"/);
  assert.doesNotMatch(html, /data-action="(?:plan-user|edit-blogger|download-user|management-delete-blogger)"/);
  assert.equal(m.calls.length, 1);
});

test('博主页无筛选才补取十二位精选，接口失败不挡住图鉴', async () => {
  let fail = false;
  const m = management(async (path, method, body, signal, query) => {
    if (path === '/bloggers' && query?.get('limit') === '30') return { items: [{user: 'nasa', featured: true}], total: 1 };
    if (fail) throw Error('精选读取失败');
    return { items: [{user: 'spacex', display_name: '<SpaceX>'}], total: 1 };
  });
  m.run("state={view:'bloggers',offset:0}");
  const html = await m.run('renderBloggers()');
  assert.match(html, /@nasa/);
  assert.match(html, /id="management-featured" hidden/);
  assert.equal(m.calls.length, 1, '主目录先渲染，不等待可选的精选接口');
  await m.timers.shift()();
  const featured = m.node('management-featured');
  const requests = m.calls.map(([path, , , , query]) => path + (query?.size ? (path.includes('?') ? '&' : '?') + query : ''));
  assert.ok(requests.includes('/bloggers?featured=true&limit=12'));
  assert.equal(featured.hidden, false);
  assert.match(featured.innerHTML, /<h2[^>]*>精选博主<\/h2>/);
  assert.match(featured.innerHTML, /(?:data-user="spacex"|href="\/\?user=spacex")[\s\S]*&lt;SpaceX&gt;[\s\S]*@spacex/);
  fail = true;
  featured.hidden = true;
  featured.innerHTML = '';
  const fallback = await m.run('renderBloggers()');
  await m.timers.shift()();
  assert.equal(featured.hidden, true);
  assert.equal(featured.innerHTML, '');
  assert.match(fallback, /@nasa/);
  m.calls.length = 0;
  m.run("managementFilters.bloggers.q='nasa'");
  await m.run('renderBloggers()');
  assert.equal(m.calls.length, 1);
});

test('删除博主必须提交确认，默认保留下载文件', async () => {
  const m = management(async path => path.includes('=true') ?
    { ok: true, deleted_posts: 4, deleted_files: 1, legacy_preserved: 2, cleanup_complete: false, failed_files: 3 } :
    { ok: true, deleted_posts: 4, deleted_files: 0, legacy_preserved: 2, cleanup_complete: true, failed_files: 0 });
  const controls = { form: {}, '[type="button"]': {}, '[type="submit"]': {}, '[type="checkbox"]': { checked: false }, '[role="alert"]': {} };
  const dialog = { open: false, setAttribute() {}, addEventListener() {},
    querySelector: selector => controls[selector], showModal() { this.open = true; }, close() { this.open = false; },
  };
  m.document.createElement = () => dialog;
  m.document.body = { append() {} };
  m.context.$ = id => id === 'management-delete-dialog' ? (dialog.open ? dialog : null) : m.node(id);
  m.run(`state={view:'bloggers',offset:0};rows=new Map([['nasa',{user:'nasa'}]]);`);
  const open = () => m.run(`handleManagementAction({dataset:{action:'management-delete-blogger',user:'nasa'}})`);
  await open();
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /只读旧媒体不会被删除/);
  assert.match(dialog.innerHTML, /取消[^<]*未完成的下载任务[^<]*保留历史任务记录[^<]*移除[^<]*订阅[^<]*归档/);
  assert.doesNotMatch(dialog.innerHTML, /type="checkbox"[^>]*checked/);
  controls['[type="button"]'].onclick();
  assert.equal(m.calls.length, 0);
  await open();
  await controls.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(m.calls[0].slice(0, 2), ['/bloggers/nasa?delete_files=false', 'DELETE']);
  assert.match(m.notices[0], /已删除归档记录.*未清理新下载文件.*保留 2 份只读旧媒体/);
  await open();
  controls['[type="checkbox"]'].checked = true;
  await controls.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(m.calls[1].slice(0, 2), ['/bloggers/nasa?delete_files=true', 'DELETE']);
  assert.match(m.notices[1], /归档记录已删除[^。]*3 个本地文件清理失败[^。]*磁盘权限.*占用/);
});

test('订阅批量请求只带选中且去重的账号，仅改周期时发送 schedule', () => {
  const { run } = management();
  assert.equal(run('typeof managementBulkBody'), 'function');
  assert.equal(run(`JSON.stringify(managementBulkBody('schedule',['nasa','example','nasa'],'weekly'))`),
    '{"action":"schedule","users":["nasa","example"],"schedule":"weekly"}');
  assert.equal(run(`JSON.stringify(managementBulkBody('pause',['nasa'],'weekly'))`), '{"action":"pause","users":["nasa"]}');
  assert.throws(() => run(`managementBulkBody('delete',[])`), /选择/);
});

test('星标订阅跨服务端批次精确计数，不把未星标订阅混进第二页', async () => {
  const sample = Array.from({ length: 1000 }, (_, index) => ({ user: `b${index}`, featured: index < 30 }));
  const m = management(async (path, method, body, signal, query) => ({
    items: query.get('offset') === '0' ? sample : [{ user: 'tail', featured: true }], total: 1001,
  }));
  m.run(`state={view:'subscriptions',offset:30,featured:true,plan_order:'name'}`);
  const html = await m.run('renderSubscriptions()');
  assert.deepEqual(m.calls.map(args => [args[4].get('offset'), args[4].get('sort')]), [['0', 'name'], ['1000', 'name']]);
  assert.equal(m.run('total'), 31);
  assert.deepEqual(html.match(/data-plan-user="[^"]+"/g), ['data-plan-user="tail"']);
  assert.doesNotMatch(html, /未来 7 天|已暂停与仅一次/);
});

test('排期按北京时间分组，启用不等于下载，告警直达博主下载记录', async () => {
  const at = value => Date.parse(value) / 1000;
  const items = [
    { user: 'today', enabled: true, schedule: 'quarterly', next_run: at('2026-11-30T14:00:00Z'), needs_attention: true, latest_task_status: 'failed' },
    { user: 'week', enabled: true, schedule: 'monthly', next_run: at('2026-12-07T14:00:00Z') },
    { user: 'later', enabled: true, schedule: 'weekly', next_run: at('2026-12-07T16:00:00Z') },
    { user: 'paused', enabled: false, schedule: 'weekly', next_run: at('2026-11-29T18:00:00Z') },
    { user: 'once', enabled: false, schedule: 'once', next_run: 0 },
  ];
  const m = management(async () => ({items, total: items.length}));
  m.context.now = Date.parse('2026-11-29T17:00:00Z');
  m.run("state={view:'subscriptions',offset:0,plan_order:'featured'};Date.now=()=>now");
  const html = await m.run('renderSubscriptions()');
  assert.equal(m.calls[0][4].get('sort'), 'next');
  assert.match(html, /今天[\s\S]*data-plan-user="today"[\s\S]*未来 7 天[\s\S]*data-plan-user="week"[\s\S]*更晚[\s\S]*data-plan-user="later"[\s\S]*已暂停与仅一次[\s\S]*data-plan-user="paused"[\s\S]*data-plan-user="once"/);
  assert.match(html, /class="badge plan-enabled">已启用/);
  assert.doesNotMatch(html, /运行中|class="badge running"/);
  assert.match(html, /data-action="management-plan-downloads" data-user="today"/);
  await m.run("handleManagementAction({dataset:{action:'management-plan-downloads',user:'today'}})");
  assert.equal(JSON.stringify(m.navigations), '[["archive",{"user":"today","tab":"downloads"}]]');
  m.context.location.search = '?view=subscriptions&plan_order=featured';
  const flat = await m.run('renderSubscriptions()');
  assert.equal(m.calls.at(-1)[4].get('sort'), 'featured');
  assert.doesNotMatch(flat, /未来 7 天|已暂停与仅一次/);
});

test('计划摘要独立读取全量周期，点击需关注会重置搜索和分页', async () => {
  const items = [{ user: 'one', enabled: true, schedule: 'quarterly' }, { user: 'two', enabled: true, schedule: 'monthly', needs_attention: true },
    { user: 'three', enabled: false, schedule: 'monthly' }, { user: 'four', enabled: false, schedule: 'once' }];
  const m = management(async (path, method, body, signal, query) => ({ items: query.get('limit') === '30' ? items.slice(0,1) : items, total: items.length }));
  m.run("state={view:'subscriptions',offset:0};managementFilters.subscriptions.q='one'");
  const html = await m.run('renderSubscriptions()');
  assert.match(html, /id="management-plan-summary"[\s\S]*正在读取/);
  assert.equal(m.calls.length, 1);
  await m.timers.shift()();
  const summary = m.node('management-plan-summary').innerHTML;
  assert.match(summary, /季度[\s\S]*1[\s\S]*月更[\s\S]*1[\s\S]*已暂停[\s\S]*1[\s\S]*data-action="management-plan-attention"[\s\S]*需关注[\s\S]*1/);
  assert.notEqual(m.calls[1][4].get('q'), 'one');
  m.run('state.offset=30');
  await m.run("handleManagementAction({id:'management-plan-attention',dataset:{action:'management-plan-attention'}})");
  assert.equal(m.run('state.offset'), 0);
  assert.equal(m.run('managementFilters.subscriptions.health'), 'attention');
  assert.equal(m.run('managementFilters.subscriptions.q'), '');
});

test('批量立即更新只通知队列一次，不导航离开计划', async () => {
  const m = management(async () => ({ affected: 2, skipped: 1 }));
  const queued = [];
  m.context.window.xarchiveQueue = {notifyQueued: value => queued.push(value)};
  m.run("state={view:'subscriptions',offset:30};managementPlanPage=['nasa','example','third'];managementPlanPage.forEach(user=>managementSelectedUsers.add(user))");
  await m.run("handleManagementAction({dataset:{action:'management-plan-bulk',operation:'update_now'}})");
  assert.equal(JSON.stringify(m.calls[0][2]), '{"action":"update_now","users":["nasa","example","third"]}');
  assert.equal(queued.length, 1);
  assert.match(queued[0].message, /2 项.*1 项/);
  assert.equal(m.notices.length, 0);
  assert.deepEqual(m.navigations, []);
  assert.equal(m.run('state.offset'), 30);
});

test('批量移除再确认，进行中拒绝重复提交，完成汇报处理和跳过数', async () => {
  let reply;
  const m = management(() => new Promise(resolve => { reply = resolve; }));
  m.run(`state={view:'subscriptions',offset:0};managementPlanPage=['nasa','example'];
    managementSelectedUsers.add('nasa');managementSelectedUsers.add('example');`);
  m.context.confirm = () => false;
  const action = () => m.run(`handleManagementAction({dataset:{action:'management-plan-bulk',operation:'delete'}})`);
  await action();
  assert.equal(m.calls.length, 0);
  m.context.confirm = () => true;
  const request = action();
  await action();
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0][0], '/subscriptions/bulk');
  assert.equal(JSON.stringify(m.calls[0][2]), '{"action":"delete","users":["nasa","example"]}');
  reply({ affected: 1, skipped: 1 });
  await request;
  assert.match(m.notices[0], /已处理 1 项，跳过 1 项/);
  assert.equal(m.run('managementSelectedUsers.size'), 0);
});

test('连接按钮测试草稿而不保存，空输入复用服务器设置并显示延迟和登录身份', async () => {
  const m = management(async path => path==='/accounts'?{items:[]}:({ ok: true, proxy_configured: true, cookie_configured: true,
    authenticated: true, screen_name: 'nasa', latency_ms: 156, message: '已连接 X' }));
  await m.run(`state={view:'settings',section:'account'};bindSettings()`);
  m.calls.length=0;
  const button = m.node('management-connection-test');
  assert.equal(typeof button.onclick, 'function');
  m.node('cookies').value = 'draft-example';
  await button.onclick();
  assert.equal(m.calls[0][0], '/settings/test-connection');
  assert.equal(m.calls[0][1], 'POST');
  assert.equal(JSON.stringify(m.calls[0][2]), '{"cookies":"draft-example"}');
  assert.match(m.node('management-connection-result').innerHTML, /156 ms/);
  assert.match(m.node('management-connection-result').innerHTML, /@nasa/);
  assert.doesNotMatch(m.node('management-connection-result').innerHTML, /draft-example/);
  m.run(`state.section='updates';bindSettings()`);
  await button.onclick();
  assert.equal(JSON.stringify(m.calls[1][2]), '{}');
  m.node('proxy').value = ' http://proxy.example:8080 ';
  await button.onclick();
  assert.equal(JSON.stringify(m.calls[2][2]), '{"x_proxy":"http://proxy.example:8080"}');
  m.node('clear-proxy').checked = true;
  await button.onclick();
  assert.equal(JSON.stringify(m.calls[3][2]), '{"use_saved_proxy":false}');
});

test('资料库承接四项全库统计，展示新旧媒体比例与前二十位博主', async () => {
  const m = management(async path => path === '/settings' ? {engine_version: '1.0', data_dir: '/data'} :
    path === '/stats' ? {posts: 31, media: 42, bloggers: 53, subscriptions: 64} :
    path === '/maintenance/report' ? null : path === '/backups' ? backupIdle :
    ({ total_bytes: 4096, downloads_bytes: 3072, legacy_bytes: 1024,
    total_media: 20, legacy_media: 5, top_bloggers: Array.from({ length: 21 }, (_, i) => ({ user: `a${i}`, display_name: '<示例>',
      post_count: 9, media_count: 4, media_bytes: 2048, legacy_bytes: 1024 })) }));
  m.run("state={view:'settings',section:'about'}");
  const page = await m.run('renderSettings()');
  assert.match(page, /data-settings="storage" aria-current="page"><span class="settings-category">[^]*?存储与巡检/);
  assert.match(page, /全库统计[\s\S]*management-storage[\s\S]*下载引擎[\s\S]*备份/);
  const loading = m.run('bindSettings()');
  assert.match(m.node('management-storage').innerHTML, /正在读取/);
  await loading;
  assert.deepEqual(m.calls.map(call=>call[0]), ['/settings', '/stats', '/storage/summary', '/maintenance/report', '/backups']);
  assert.match(m.node('management-library-stats').innerHTML, /帖子[\s\S]*31[\s\S]*媒体[\s\S]*42[\s\S]*博主[\s\S]*53[\s\S]*订阅计划[\s\S]*64/);
  const html = m.node('management-storage').innerHTML;
  assert.match(html, /4 KB/);
  assert.match(html, /75%/);
  assert.match(html, /25%/);
  assert.match(html, /<progress class="storage-share-bar"[^>]*value="3072"[^>]*max="4096"/);
  assert.match(html, /&lt;示例&gt;/);
  assert.match(html, /新下载[^<]*1 KB/);
  assert.match(html, /只读旧媒体[^<]*1 KB/);
  assert.match(html, /data-action="user" data-user="a19"/);
  assert.doesNotMatch(html, /data-user="a20"/);
});

test('全库统计和存储各自完成、各自报错且仅重试失败的一块', async () => {
  const respond = new Map();
  const m = management(path => path === '/maintenance/report' ? Promise.resolve(null) : path === '/backups' ? Promise.resolve(backupIdle) :
    new Promise((resolve, reject) => respond.set(path, {resolve,reject})));
  m.run("state={view:'settings',section:'about'}");
  const loading = m.run('bindSettings()');
  respond.get('/stats').resolve({posts: 31});
  await new Promise(setImmediate);
  assert.match(m.node('management-library-stats').innerHTML, /31/);
  assert.match(m.node('management-storage').innerHTML, /正在读取/);
  respond.get('/storage/summary').reject(Error('空间故障'));
  await loading;
  assert.match(m.node('management-storage').innerHTML, /空间故障/);
  assert.match(m.node('management-library-stats').innerHTML, /31/);
  const retry = m.run("handleManagementAction({dataset:{action:'management-storage-retry'}})");
  respond.get('/storage/summary').resolve({total_bytes:1024,downloads_bytes:1024});
  await retry;
  assert.match(m.node('management-storage').innerHTML, /1 KB/);
  assert.deepEqual(m.calls.map(call=>call[0]), ['/stats','/storage/summary','/maintenance/report','/backups','/storage/summary']);
  const reload = m.run('bindSettings()');
  respond.get('/storage/summary').resolve({total_bytes:2048,legacy_bytes:2048});
  respond.get('/stats').reject(Error('统计故障'));
  await reload;
  assert.match(m.node('management-library-stats').innerHTML, /统计故障/);
  assert.match(m.node('management-storage').innerHTML, /2 KB/);
});

const systemAction = (m, action, data = {}) => {
  m.context.actionFixture = {dataset:{action,...data}};
  return m.run('handleManagementAction(actionFixture)');
};

test('账号池显示安全摘要，主账号不可删除，Cookie 仅作为添加或更新请求字段', async () => {
  const primary = {id:'primary', label:'主账号', is_primary:true, screen_name:'nasa', priority:0, enabled:true, configured:true, auth_state:'ok'};
  const secondary = {id:'spare', label:'备用 <1>', is_primary:false, priority:100, enabled:true, configured:true, auth_state:'invalid'};
  const m = management(async (path, method, body) => {
    if(path==='/accounts' && method==='GET')return {items:[primary,secondary,
      {...secondary,id:'cool',label:'冷却号',cooldown_until:Date.now()/1000+3600},
      {...secondary,id:'off',enabled:false},{...secondary,id:'unconfigured',configured:false}]};
    if(path==='/accounts/spare' && body?.enabled===false)secondary.enabled=false;
    return {ok:true};
  });
  let edit;
  m.context.showEdit=(title, html, save)=>{edit={title,html,save};};
  m.run("state={view:'settings',section:'account'}");
  assert.match(m.run('accountSettings()'),/id="cookies"[\s\S]*测试当前连接[\s\S]*多账号 Cookie 池/);
  await m.run('bindSettings()');
  const html=m.node('management-accounts-content').innerHTML;
  assert.match(html,/主账号[\s\S]*@nasa[\s\S]*优先级 0[\s\S]*有效/);
  assert.match(html,/备用 &lt;1&gt;[\s\S]*失效[\s\S]*冷却中[\s\S]*恢复[\s\S]*已停用[\s\S]*未配置/);
  assert.doesNotMatch(html,/data-action="management-accounts-delete" data-id="primary"/);
  await systemAction(m,'management-accounts-delete',{id:'primary'});
  assert.equal(m.calls.length,1,'不允许通过委托事件删除主账号');
  await systemAction(m,'management-accounts-test',{id:'spare'});
  assert.deepEqual(m.calls[1].slice(0,2),['/accounts/spare/test','POST']);
  await systemAction(m,'management-accounts-toggle',{id:'spare'});
  assert.equal(JSON.stringify(m.calls.find(call=>call[1]==='PATCH').slice(0,3)),'["/accounts/spare","PATCH",{"enabled":false}]');
  await systemAction(m,'management-accounts-add');
  assert.match(edit.html,/id="management-account-label"[\s\S]*<textarea[^>]*id="management-account-cookie"[^>]*><\/textarea>/);
  m.node('management-account-label').value='备用 2';m.node('management-account-cookie').value='opaque-secret';
  await edit.save();
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),'["/accounts","POST",{"label":"备用 2","cookies":"opaque-secret"}]');
  assert.equal(m.node('management-account-cookie').value,'');
  await systemAction(m,'management-accounts-cookie',{id:'primary'});
  assert.doesNotMatch(edit.html,/opaque-secret|management-account-label/);
  m.node('management-account-cookie').value='replacement-secret';
  await edit.save();
  assert.equal(JSON.stringify(m.calls.at(-1).slice(0,3)),'["/accounts/primary","PATCH",{"cookies":"replacement-secret"}]');
  await systemAction(m,'management-accounts-delete',{id:'spare'});
  assert.ok(m.calls.some(call=>call[0]==='/accounts/spare'&&call[1]==='DELETE'));
});

test('账号池 404 不影响原登录表单，也不弹失败提示', async () => {
  const m = management(async () => {throw Object.assign(Error('Not Found'),{status:404});});
  m.run("state={view:'settings',section:'account'}");
  await m.run('bindSettings()');
  assert.match(m.node('management-accounts-content').innerHTML,/账号池暂不可用[\s\S]*主账号/);
  assert.deepEqual(m.notices,[]);
  assert.equal(typeof m.node('settings-form').onsubmit,'function');
});

test('深度巡检异步跟进，修复只提交异常新媒体，去重先预览再确认', async () => {
  const hash='a'.repeat(64), report = {job_id:'a'.repeat(32),mode:'deep',status:'completed', scanned:9,total:9,
    summary:{downloads:{ok:3,missing:2,zero:1,corrupt:1},legacy:{unavailable:2}}, legacy_warning:'旧卷未挂载',
    anomalies:[{media_id:11,source:'downloads',status:'missing'},{media_id:12,source:'legacy',status:'corrupt'},
      {media_id:13,source:'downloads',status:'zero'},{media_id:14,source:'downloads',status:'inaccessible'}],
    duplicate_group_total:1,duplicate_groups:[{sha256:hash}],reclaimable_bytes:2048};
  let current=null;
  const m=management(async (path,method,body)=>{
    if(path==='/maintenance/report')return current;
    if(path==='/maintenance/scan')return current={...report,status:'running',scanned:2};
    if(path==='/maintenance/repair')return {queued_tasks:[{id:'task-1'}],existing_tasks:[{id:'existing'}],skipped:[{}]};
    if(path==='/maintenance/dedupe')return {plan:[{sha256:hash,path:'<replica>',source:'downloads'}],media_ids:[11],skipped:[],reclaimable_bytes:2048,released_bytes:body.execute?2048:0};
    if(path==='/backups')return backupIdle;
    return {};
  });
  m.run("state={view:'settings',section:'about'}");
  const queued=[];m.context.window.xarchiveQueue={notifyQueued:value=>queued.push(value)};
  await m.run('bindSettings()');
  await systemAction(m,'management-maintenance-scan',{mode:'deep'});
  assert.equal(JSON.stringify(m.calls.find(call=>call[0]==='/maintenance/scan').slice(0,3)),'["/maintenance/scan","POST",{"mode":"deep"}]');
  assert.match(m.node('management-maintenance-content').innerHTML,/<progress[^>]*value="2"[^>]*max="9"/);
  current=report;await m.timers.at(-1)();
  assert.match(m.node('management-maintenance-content').innerHTML,/正常 3[\s\S]*缺失 2[\s\S]*损坏 2[\s\S]*旧卷未挂载[\s\S]*重复文件 1 组[\s\S]*2 KB/);
  await systemAction(m,'management-maintenance-repair');
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.find(call=>call[0]==='/maintenance/repair')[2])),{report_id:report.job_id,media_ids:[11,13]});
  assert.match(queued[0].message,/新入队 1 项[\s\S]*已在队列 1 项/);
  await systemAction(m,'management-maintenance-execute');
  assert.equal(m.calls.filter(call=>call[0]==='/maintenance/dedupe').length,0);
  await systemAction(m,'management-maintenance-preview');
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.find(call=>call[0]==='/maintenance/dedupe')[2])),{report_id:report.job_id,execute:false});
  assert.match(m.node('management-maintenance-content').innerHTML,/&lt;replica&gt;[\s\S]*执行安全去重/);
  m.context.confirm=()=>false;await systemAction(m,'management-maintenance-execute');
  assert.equal(m.calls.filter(call=>call[0]==='/maintenance/dedupe').length,1);
  m.context.confirm=()=>true;await systemAction(m,'management-maintenance-execute');
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.filter(call=>call[0]==='/maintenance/dedupe').at(-1)[2])),{report_id:report.job_id,group_hashes:[hash],execute:true});
  assert.match(m.node('management-maintenance-status').textContent,/释放 2 KB/);
  assert.doesNotMatch(m.node('management-maintenance-content').innerHTML,/执行安全去重/);
});

test('热备独立加载，202 后刷新，409 提示正在备份或下载', async () => {
  const id='archive-20261129-033000.sqlite3';
  let status={...backupIdle,items:[{id,created_at:'2026-11-29T03:30:00Z',size:4096,status:'verified'},
    {id:'bad.sqlite3',created_at:'2026-11-28T03:30:00Z',size:3072,status:'corrupt'}]}, conflict=false;
  const m=management(async (path,method)=>{
    if(path==='/maintenance/report')throw Error('巡检不可用');
    if(path==='/backups'&&method==='GET')return status;
    if(path==='/backups'&&method==='POST'){
      if(conflict)throw Object.assign(Error('busy'),{status:409});
      status={...status,task:{running:true}};return {status:'accepted'};
    }
    if(path==='/backups/'+id&&method==='DELETE')throw Object.assign(Error('leased'),{status:409});
    return {};
  });
  m.run("state={view:'settings',section:'about'}");
  assert.match(m.run('storageSettings()'),/management-storage[\s\S]*媒体巡检与重复文件清理[\s\S]*数据库热备快照/);
  await m.run('bindSettings()');
  const html=m.node('management-backups-content').innerHTML;
  assert.match(html,/每日 03:30[\s\S]*最近 7 份/);
  assert.match(html,/快照含登录 Cookie 与凭据，请像密码一样妥善保管/);
  assert.match(html,/4 KB[\s\S]*已校验[\s\S]*href="\/api\/v1\/backups\/archive-20261129-033000\.sqlite3\/download"/);
  assert.match(html,/校验异常/);
  assert.doesNotMatch(html,/bad\.sqlite3\/download/);
  await systemAction(m,'management-backups-start');
  assert.match(m.node('management-backups-content').innerHTML,/正在热备[\s\S]*<progress/);
  assert.match(m.node('management-backups-status').textContent,/已提交/);
  status={...status,task:{running:false,finished_at:'2026-11-29T03:31:00Z',last_backup_id:id}};await m.timers.at(-1)();
  assert.match(m.node('management-backups-status').textContent,/热备已完成/);
  conflict=true;await systemAction(m,'management-backups-start');
  assert.match(m.node('management-backups-status').textContent,/热备任务正在进行/);
  await systemAction(m,'management-backups-delete',{id});
  assert.match(m.node('management-backups-status').textContent,/正在下载/);
  assert.ok(m.calls.some(call=>call[0]==='/backups/'+id&&call[1]==='DELETE'));
});

test('下载卡作者可进入博主主页，保留再次检查的统一队列动作', () => {
  const m = management();
  m.context.xLink = () => '<a href="https://x.com/nasa/status/123">X 原帖</a>';
  const html = m.run("taskCard({id:'one',user:'nasa',post_id:'123',status:'succeeded'})");
  assert.match(html, /data-action="user" data-user="nasa"[^>]*>@nasa/);
  assert.match(html, /X 原帖/);
  assert.match(html, /data-action="download-task" data-id="one">再次检查/);
});
test('任务轮询忽略相同渲染，更新变化内容，并保护弹窗、焦点及切页', async () => {
  const fixture = { id: 'task-1', user: 'nasa', status: 'running', scanned_posts: 12, progress: 5, media_posts: 9 };
  let result = { items: [fixture], counts: { all: 1, active: 1, confirmation: 0, attention: 0, done: 0 }, total: 1 };
  let pending;
  const m = management(async () => pending || result);
  assert.equal(m.run('typeof pollTasksView'), 'function');
  m.node('content').innerHTML = await m.run('renderTasks(renderSequence)');
  const writes = m.node('content').writes;
  await m.run('pollTasksView()');
  assert.equal(m.node('content').writes, writes);
  result = { ...result, items: [{ ...fixture, progress: 8 }] };
  m.document.dialog = {};
  await m.run('pollTasksView()');
  assert.equal(m.node('content').writes, writes);
  m.document.dialog = null;
  m.document.activeElement = { matches: () => true };
  await m.run('pollTasksView()');
  assert.equal(m.node('content').writes, writes);
  m.document.activeElement = null;
  await m.run('pollTasksView()');
  assert.equal(m.node('content').writes, writes + 1);
  assert.match(m.node('content').innerHTML, /已处理 8 条帖子/);
  assert.match(m.node('content').innerHTML, /<progress class="task-progress-bar"/);
  let resolve;
  pending = new Promise(done => { resolve = done; });
  const loading = m.run('pollTasksView()');
  m.run(`state={view:'settings',offset:0};renderSequence++`);
  resolve({ ...result, items: [{ ...fixture, progress: 9 }] });
  await loading;
  assert.equal(m.node('content').writes, writes + 1);
});

test('任务进度使用原生定量和不定量状态，存储空目录显示中性色轨道', () => {
  const {run} = management(async () => ({}));
  assert.match(run(`taskProgress({status:'running',progress:25,scanned_posts:100,media_complete:true})`),
    /<progress class="task-progress-bar"[^>]*value="25"[^>]*max="100"/);
  const indeterminate = run(`taskProgress({status:'running',progress:25,scanned_posts:100})`);
  assert.match(indeterminate, /task-progress-moving/);
  assert.doesNotMatch(indeterminate, /\svalue=/);
  const empty = run(`managementStorageOverview({downloads_bytes:0,legacy_bytes:0})`);
  assert.match(empty, /<progress class="storage-share-bar"[^>]*value="0"[^>]*max="1"[^>]*data-empty/);
  assert.match(run(`archiveDeleteMessage({cleanup_complete:false,failed_files:0})`), /部分本地文件清理未完成/);
});

test('静态 HTML 和 JS 模板都不写内联 CSS 属性', () => {
  const root = new URL('../xarchive/static/', import.meta.url);
  for (const name of fs.readdirSync(root).filter(name => /\.(?:html|js)$/.test(name))) {
    const htmlOrScript = fs.readFileSync(new URL(name, root), 'utf8');
    assert.doesNotMatch(htmlOrScript, /\sstyle\s*=\s*["'`]/i, name);
  }
});

test('保留未变化的任务卡片节点，只有数据变动的卡片才替换', async () => {
  const first = { id: 'first', user: 'nasa', status: 'running', scanned_posts: 12, progress: 3 };
  const other = { id: 'other', user: 'example', status: 'failed' };
  let result = { items: [first, other], counts: { all: 2, active: 1, attention: 1 }, total: 2 };
  const m = management(async () => result);
  m.node('content').innerHTML = await m.run('renderTasks(renderSequence)');
  const writes = m.node('content').writes;
  const children = [], card = id => ({ dataset: { taskId: id },
    get nextElementSibling() { return children[children.indexOf(this) + 1] || null; },
    replaceWith(next) { children[children.indexOf(this)] = next; }, remove() { children.splice(children.indexOf(this), 1); },
  });
  const stable = card('other');
  const changed = card('first');
  children.push(changed, stable);
  m.node('content').querySelector = () => ({ children, get firstElementChild() { return children[0]; },
    insertBefore(node, before) {
      if (children.includes(node)) children.splice(children.indexOf(node), 1);
      children.splice(before ? children.indexOf(before) : children.length, 0, node);
    },
  });
  m.document.createElement = () => ({ content: {},
    set innerHTML(html) { this.content.firstElementChild = card(html.match(/data-task-id="([^"]+)"/)[1]); },
  });
  result = { ...result, items: [other, { ...first, progress: 5 }] };
  await m.run('pollTasksView()');
  assert.equal(children[0], stable);
  assert.equal(children[1].dataset.taskId, 'first');
  assert.notEqual(children[1], changed);
  assert.equal(m.node('content').writes, writes);
});
