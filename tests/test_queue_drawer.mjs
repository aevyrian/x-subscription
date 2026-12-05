import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const scriptFile = new URL('../xarchive/static/queue.js', import.meta.url);
const cssFile = new URL('../xarchive/static/queue.css', import.meta.url);
const OVERVIEW = '/tasks/overview?limit=12';
const LEGACY = '/tasks?limit=12';
const EPOCH = 1_800_000_000_000;
const options = { confirmation: 0, active: 0, attention: 0, done: 0 };
const overview = (items = [], counts = {}, cooldown_until = 0) => ({
  items, counts: { all: items.length, ...options, ...counts }, cooldown_until,
});
const task = (id, status, values = {}) => ({ id, user: id, status, ...values });
const hasClass = (node, name) => node.className.split(' ').includes(name);
function find(root, predicate) {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

function fixture({ stats, tasks, api, refreshArchive, mobile = true, rail = false } = {}) {
  assert.ok(existsSync(scriptFile), '独立下载胶囊模块尚未实现');
  function events(target) {
    const listeners = new Map();
    return Object.assign(target, {
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
      },
      removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
      fire(name, fields = {}) {
        const event = {
          type: name, target, defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          ...fields,
        };
        for (const fn of listeners.get(name) || []) fn(event);
        return event;
      },
    });
  }
  class Node {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = new Map();
      this.hidden = false;
      this.className = '';
      this.text = '';
      events(this);
    }
    append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
    insertBefore(node, reference) {
      node.remove();
      const index = reference ? this.children.indexOf(reference) : this.children.length;
      this.children.splice(index, 0, node);
      node.parent = this;
    }
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
      if (this.contains(document.activeElement)) document.activeElement = document.body;
    }
    replaceChildren(...nodes) {
      while (this.children.length) this.children[0].remove();
      this.text = '';
      this.append(...nodes);
    }
    contains(node) { return !!node && (this === node || this.children.some(child => child.contains(node))); }
    focus() { document.activeElement = this; }
    get parentNode() { return this.parent; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      return this.parent?.children[this.parent.children.indexOf(this) + 1] || null;
    }
    get textContent() { return this.text + this.children.map(node => node.textContent).join(' '); }
    set textContent(value) { this.replaceChildren(); this.text = String(value); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    get value() { return Number(this.getAttribute('value')); }
    set value(value) { this.setAttribute('value', value); }
    get max() { return Number(this.getAttribute('max')); }
    set max(value) { this.setAttribute('max', value); }
    click() { this.focus(); return this.onclick?.(); }
  }
  const document = events({
    hidden: false, body: new Node('body'),
    createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag),
    getElementById(id) { return find(this.body, node => node.id === id) || null; },
    querySelector(selector) {
      assert.equal(selector, 'dialog[open]');
      return find(this.body, node => node.tagName === 'dialog' && node.open);
    },
  });
  document.activeElement = document.body;
  const anchor = document.createElement('div'), desktop = document.createElement('button');
  const desktopLabel = document.createElement('span'), desktopFeedback = document.createElement('span');
  anchor.id = 'queue-anchor';
  desktop.id = 'queue-trigger';
  desktopLabel.id = 'queue-label';
  desktopFeedback.id = 'queue-feedback';
  desktop.append(desktopLabel);
  anchor.append(desktop, desktopFeedback);
  document.body.append(anchor);
  if (rail) {
    const slot = new Node('div');
    slot.id = 'rail-tasks-slot';
    document.body.append(slot);
  }
  const viewport = events({ matches: mobile });
  const window = events({ location: { search: '' }, matchMedia(query) {
    assert.equal(query, '(width <= 768px)');
    return viewport;
  } });
  const calls = [], statsSeen = [], taskChanges = [], opened = [], timers = new Map();
  let now = EPOCH, timerId = 0;
  class ClockDate extends Date { static now() { return now; } }
  vm.runInNewContext(readFileSync(scriptFile, 'utf8'), {
    window, document, URLSearchParams, AbortController, Date: ClockDate,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, at: now + delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  const queue = window.xarchiveQueue;
  const start = () => queue.init({
    async api(path, method = 'GET', body, signal) {
      calls.push({ path, method, body: body === undefined ? body : JSON.parse(JSON.stringify(body)), signal });
      if (api) {
        const data = await api(path, method, body);
        if (data !== undefined) return data;
      }
      if (path.startsWith('/stats')) return stats?.(path) ?? {
        posts: 50, active_tasks: 0, confirmation_tasks: 0,
        archive_cursor: 'base', new_posts_since: 0,
      };
      if (path === OVERVIEW || path === LEGACY) return tasks?.() ?? overview();
      return { ok: true };
    },
    openTasks: filter => opened.push(['tasks', filter]),
    openBlogger: user => opened.push(['blogger', user]),
    refreshArchive,
    onStats: data => statsSeen.push(data),
    onTasksChanged: () => taskChanges.push('changed'),
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return {
    document, window, queue, start, calls, statsSeen, taskChanges, opened, timers, flush, anchor, desktop, desktopLabel, desktopFeedback,
    resize(mobile) { viewport.matches = mobile; viewport.fire('change'); },
    get(path) { return calls.filter(call => call.path === path); },
    byClass(name) { return find(document.body, node => hasClass(node, 'xa-queue-' + name)); },
    button(label, root = document.body) {
      return find(root, node => node.tagName === 'button' && !node.hidden && node.textContent.trim() === label);
    },
    async advance(ms) {
      const end = now + ms;
      while (true) {
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > end) break;
        now = entry[1].at;
        timers.delete(entry[0]);
        entry[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

test('右栏在空闲启动也加载七态 DTO，动作、冷却与进度采用同一呈现', async () => {
  const waiting = task('waiting','retry',{status_label:'后端等待标签',wait_reason:'仅此任务冷却',
    progress_summary:'已扫描 18 条帖子 · 总帖数未知',actions:{can_cancel:false,can_retry:true,can_delete:false}});
  const f=fixture({rail:true,tasks:()=>overview([waiting],{active:2,confirmation:1})});
  await f.start();
  const slot=f.document.getElementById('rail-tasks-slot');
  assert.equal(f.get(OVERVIEW).length,1);
  assert.match(slot.textContent,/2 项进行中.*1 项待确认/);
  assert.match(slot.textContent,/后端等待标签.*仅此任务冷却.*总帖数未知/);
  assert.ok(f.button('重试',slot));
  assert.equal(f.button('取消任务',slot),undefined);
  const view=f.queue.taskView(waiting);
  assert.equal(view.progressSummary,'已扫描 18 条帖子 · 总帖数未知');
  assert.equal(view.actions.can_cancel,false);
  assert.equal(f.queue.taskView(task('unknown','running',{progress:3,total_posts:500})).progress.max,0);
  assert.equal(f.queue.taskView(task('known','running',{progress:3,progress_total:10})).progress.percent,30);
});

test('可核实的重试倒计时在本地刷新，到期不承诺开始且与下一次状态同步', async () => {
  let item = task('retry','retry',{wait_state:{code:'retry_delay',until:EPOCH/1000+3},
    wait_reason:'旧快照不得覆盖服务端新状态'});
  const f=fixture({rail:true,tasks:()=>overview([item],{active:1})});
  await f.start();
  await f.queue.openDrawer();
  const reads=f.get(OVERVIEW).length, rowText=()=>f.byClass('body').textContent;
  assert.match(rowText(),/等待自动重试.*还需等待 3 秒/);
  await f.advance(1000);
  assert.match(rowText(),/还需等待 2 秒/);
  assert.equal(f.get(OVERVIEW).length,reads,'倒计时不触发网络读取');
  await f.advance(2000);
  assert.match(rowText(),/等待时间已到，正在等待队列更新/);
  assert.doesNotMatch(rowText(),/还需等待|旧快照/);
  item=task('retry','running',{progress:1});
  await f.advance(2000);
  assert.equal(f.get(OVERVIEW).length,reads+1);
  assert.match(rowText(),/下载中.*已处理 1 条帖子/);
  assert.doesNotMatch(rowText(),/等待时间已到/);
});

test('队列文案区分领取门槛和忙槽，未知原因保持中立', () => {
  const f=fixture();
  for(const [code,label] of [
    ['work_window','北京时间 08:00–18:00'],['scheduled_spacing','派发间隔'],
    ['account_cooldown','可用 X 账号限流'],['maintenance','归档维护'],
    ['same_post','同一帖子'],['same_author','同一博主'],['lane_busy','槽位已占用'],
    ['unclaimed','等待工作线程'],['account_unavailable','等待可用的 X 账号'],['novel','已入队，等待处理'],
  ]){
    const result=f.queue.taskView(task('sample','queued',{wait_state:{code,until:null}})).result;
    assert.ok(result.includes(label),code);
    if(code!=='lane_busy')assert.doesNotMatch(result,/槽位已占用/);
  }
});

test('下载摘要可见头像，处理速度来自同一次运行的新增媒体差值', async () => {
  let media=2,generation=1;
  const f=fixture({rail:true,tasks:()=>overview([task('example','running',{started:1,generation,new_media:media})],{active:1})});
  await f.start();
  assert.equal(f.byClass('rail-avatar').getAttribute('src'),'/api/v1/avatars/example');
  assert.equal(f.byClass('rail-rate').hidden,true);
  media=4;await f.advance(5000);
  assert.equal(f.byClass('rail-rate').textContent,'24 份/分');
  generation++;media=7;await f.advance(5000);
  assert.equal(f.byClass('rail-rate').hidden,true);
});

test('桌面浮层锚在左栏，手机切回底部且保持同一份任务与键盘焦点', async () => {
  const f = fixture({ mobile: false, tasks: () => overview([task('nasa', 'queued')], { active: 1 }) });
  f.window.location.search = '?view=favorites';
  await f.start();
  const drawer = f.byClass('drawer'), dock = f.byClass('root'), mobile = f.byClass('toggle');
  assert.equal(drawer.parentNode, f.anchor);
  assert.equal(dock.hidden, true);
  f.desktop.focus();
  await f.queue.toggleDrawer();
  assert.equal(f.desktop.getAttribute('aria-expanded'), 'true');
  assert.equal(f.window.location.search, '?view=favorites');
  const cancel = f.button('取消');
  cancel.focus();
  f.resize(true);
  assert.equal(drawer.parentNode, dock);
  assert.equal(dock.hidden, false);
  assert.equal(f.document.activeElement, cancel);
  assert.equal(mobile.getAttribute('aria-expanded'), 'true');
  f.document.fire('keydown', { key: 'Escape' });
  assert.equal(f.document.activeElement, mobile);
  assert.equal(drawer.hidden, true);
  assert.equal(f.get(OVERVIEW).length, 1);
});

test('队列内部点击不关闭，外部指针关闭且不抢回焦点', async () => {
  const f = fixture({ mobile: false });
  await f.start();
  await f.queue.openDrawer();
  const drawer = f.byClass('drawer');
  f.document.fire('pointerdown', { target: f.byClass('close') });
  assert.equal(drawer.hidden, false);
  f.document.fire('pointerdown', { target: f.desktopLabel });
  assert.equal(drawer.hidden, false);
  const dialog = f.document.createElement('dialog');
  dialog.open = true;
  f.document.body.append(dialog);
  f.document.fire('pointerdown', { target: dialog });
  assert.equal(drawer.hidden, false, '原生对话框在上层时，不关闭下方的队列');
  dialog.open = false;
  f.document.fire('pointerdown', { target: f.document.body });
  assert.equal(drawer.hidden, true);
  assert.notEqual(f.document.activeElement, f.desktop);
});

test('菜单已收起时，队列关闭仍回到打开它的更多按钮', async () => {
  for (const [mobile,id] of [[false,'rail-more'],[true,'mobile-more']]) {
    const f = fixture({mobile}), opener = f.document.createElement('button');
    opener.id = id;
    f.document.body.append(opener);
    await f.start();
    await f.queue.openDrawer(opener);
    assert.equal(f.document.activeElement,f.byClass('close'));
    f.document.fire('keydown',{key:'Escape'});
    assert.equal(f.document.activeElement,opener);
  }
});

test('桌面新帖提醒在浮层顶部，刷新后焦点留在仍然可见的控件', async () => {
  let cursor = 'base', newPosts = 0;
  const f = fixture({ mobile: false, stats: () => ({ archive_cursor: cursor, new_posts_since: newPosts }),
    refreshArchive: onArchive => assert.equal(onArchive, true) });
  await f.start();
  assert.equal(f.desktopLabel.textContent, '', '顶栏文案由页面提供，不由队列改写');
  cursor = 'later'; newPosts = 3;
  await f.queue.refresh();
  assert.equal(f.desktopLabel.textContent, '', '新帖数量只在浮层提醒中显示');
  await f.queue.openDrawer();
  const reminder = f.byClass('new');
  assert.equal(f.byClass('body').firstChild, reminder);
  assert.equal(reminder.textContent, '新增 3 篇帖子 · 点此刷新');
  await reminder.click();
  assert.equal(reminder.hidden, true);
  assert.equal(f.document.activeElement, f.byClass('close'));
});

test('胶囊按待确认、共享冷却、运行、排队、空闲顺序，等待重试不伪装运行', async () => {
  let counts = { confirmation: 2, active: 3 };
  const running = task('nasa', 'running', { progress: 12 });
  const queued = task('queued', 'queued');
  const retry = task('retry', 'retry');
  let items = [queued, retry, running], cooldown = EPOCH / 1000 + 600;
  const f = fixture({ tasks: () => overview(items, counts, cooldown) });
  await f.start();
  await f.queue.refresh(true);
  const label = () => f.byClass('label').textContent;
  assert.equal(label(), '2 项待确认');
  assert.equal(f.desktop.dataset.state, 'confirmation');
  assert.equal(f.desktopLabel.textContent, '');
  counts = { active: 3 };
  await f.queue.refresh(true);
  assert.match(label(), /^X 账号限流 · \d\d:\d\d 后恢复$/);
  assert.equal(f.desktop.dataset.state, 'cooldown');
  assert.equal(f.desktopLabel.textContent, '');
  assert.equal(f.byClass('progress').hidden, true);
  cooldown = 0;
  await f.queue.refresh(true);
  assert.match(label(), /正在更新 @nasa · 已处理 12 篇/);
  assert.equal(f.desktop.dataset.state, 'running');
  assert.equal(f.desktopLabel.textContent, '');
  assert.match(label(), /另有 1 项/);
  assert.equal(f.byClass('progress').hidden, false);
  assert.equal(f.byClass('progress').hasAttribute('value'), false);
  running.progress_total = 40;
  await f.queue.refresh(true);
  assert.equal(f.byClass('progress').value, 12);
  assert.equal(f.byClass('progress').max, 40);
  assert.match(label(), /30%/);
  items = [queued, retry];
  counts = { active: 2 };
  await f.queue.refresh(true);
  assert.match(label(), /1 项排队/);
  assert.doesNotMatch(label(), /正在|下载中/);
  assert.equal(f.byClass('progress').hidden, true);
  items = [retry];
  counts = { active: 1 };
  await f.queue.refresh(true);
  assert.match(label(), /等待重试/);
  items = [];
  counts = {};
  await f.queue.refresh(true);
  assert.equal(label(), '下载');
});

test('notifyQueued 即刻反馈、不换页不抢焦点，并把重复通知合到一次请求', async () => {
  let release, active = 0;
  const f = fixture({
    api: path => path === OVERVIEW ? new Promise(resolve => { release = resolve; }) : undefined,
    stats: () => ({ active_tasks: active, confirmation_tasks: 0, archive_cursor: 'base' }),
  });
  await f.start();
  const input = f.document.createElement('input');
  f.document.body.append(input);
  input.focus();
  f.window.location.search = '?view=favorites';
  const first = f.queue.notifyQueued({ task: task('nasa', 'queued') });
  assert.match(f.byClass('feedback').textContent, /已加入队列 @nasa/);
  assert.match(f.desktopFeedback.textContent, /已加入队列 @nasa/);
  assert.equal(f.desktop.dataset.state, 'queued');
  assert.equal(f.byClass('drawer').hidden, true);
  assert.equal(f.document.activeElement, input);
  assert.equal(f.window.location.search, '?view=favorites');
  const second = f.queue.notifyQueued({ duplicate: true });
  assert.match(f.byClass('feedback').textContent, /已在队列中/);
  await f.flush();
  assert.equal(f.get(OVERVIEW).length, 1);
  const joined = f.queue.refresh(true);
  assert.equal(f.calls.length, 2, '任务请求未完成时，不能并发发出 stats');
  active = 1;
  release(overview([task('nasa', 'queued')], { active: 1 }));
  await Promise.all([first, second, joined]);
  assert.equal(f.get(OVERVIEW).length, 1);
  assert.match(f.byClass('label').textContent, /1 项排队/);
  await f.advance(4000);
  assert.ok([...f.timers.values()].some(timer => timer.at === EPOCH + 5000), '入队后进入 5 秒轮询');
  assert.equal(f.document.activeElement, input);
});

test('首次 stats 只建立基线，刷新归档成功才确认提醒且不吞并发新帖', async () => {
  let cursor = 'a/b +old', incoming = 50, accept = false, archiveRefreshes = 0;
  const f = fixture({
    stats: () => ({ active_tasks: 0, confirmation_tasks: 0, archive_cursor: cursor, new_posts_since: incoming }),
    refreshArchive: async () => { archiveRefreshes++; return accept; },
  });
  await f.start();
  assert.equal(f.calls[0].path, '/stats');
  assert.equal(f.statsSeen.length, 1);
  const reminder = f.byClass('new');
  assert.equal(reminder.hidden, true, '首次返回的历史数量不提醒');
  cursor = 'later';
  incoming = 3;
  await f.queue.refresh();
  assert.equal(f.calls.at(-1).path, '/stats?since=a%2Fb+%2Bold');
  assert.equal(reminder.textContent.trim(), '新增 3 篇帖子 · 点此刷新');
  assert.equal(f.byClass('label').textContent, '下载');
  f.window.location.search = '?view=settings';
  f.window.fire('popstate');
  assert.equal(reminder.textContent.trim(), '新增 3 篇帖子 · 查看归档');
  await reminder.click();
  assert.equal(reminder.hidden, false, '刷新未成功时不会丢失提醒');
  accept = true;
  await reminder.click();
  assert.equal(reminder.hidden, true);
  assert.equal(archiveRefreshes, 2);
  incoming = 0;
  await f.queue.refresh();
  assert.equal(f.calls.at(-1).path, '/stats?since=later');
  assert.equal(reminder.hidden, true);
});

test('请求中的新提醒基于点击时的游标确认，之后入库的帖子仍可发现', async () => {
  let revision = 10, release;
  const f = fixture({
    stats: path => {
      const since = Number(new URL(path, 'http://local').searchParams.get('since'));
      return { archive_cursor: revision, new_posts_since: since ? revision - since : 0 };
    },
    refreshArchive: () => new Promise(resolve => { release = resolve; }),
  });
  await f.start();
  revision = 12;
  await f.queue.refresh();
  const reminder = f.byClass('new');
  const clicking = reminder.click();
  revision = 13;
  await f.queue.refresh();
  release();
  await clicking;
  await f.flush();
  assert.equal(f.get('/stats?since=12').length, 1);
  assert.equal(reminder.textContent.trim(), '新增 1 篇帖子 · 点此刷新');
});

test('空库游标为 0 时仍提醒第一批入库内容', async () => {
  let storage = { posts: 0, archive_cursor: 0, new_posts_since: 0 };
  const f = fixture({ stats: () => storage });
  await f.start();
  assert.equal(f.byClass('new').hidden, true);
  storage = { posts: 2, archive_cursor: 1000, new_posts_since: 0 };
  await f.queue.refresh();
  assert.equal(f.get('/stats?since=0').length, 1);
  assert.equal(f.byClass('new').textContent.trim(), '新增 2 篇帖子 · 点此刷新');
});

test('队列变动通知完整任务页与博主下载记录，跳过重复状态和无关页面', async () => {
  let progress=2;
  const f=fixture({tasks:()=>overview([task('running','running',{progress})])});
  await f.start();
  f.window.location.search='?user=alice&tab=downloads';
  await f.queue.refresh(true);
  assert.equal(f.taskChanges.length,1);
  await f.queue.refresh(true);
  assert.equal(f.taskChanges.length,1,'Identical rows must not start another view refresh');
  f.window.location.search='?user=alice&tab=images';
  progress++;
  await f.queue.refresh(true);
  assert.equal(f.taskChanges.length,1);
  f.window.location.search='?view=tasks';
  progress++;
  await f.queue.refresh(true);
  assert.equal(f.taskChanges.length,2);
});

test('抽屉确认范围、重试和取消走既有接口，跳过历史不可重试', async () => {
  const items = [
    task('all', 'awaiting_confirmation'), task('recent', 'awaiting_confirmation'),
    task('skip', 'awaiting_confirmation'), task('working', 'running'),
    task('fail', 'failed', { error: '连接中断 <请重试>' }),
    task('off', 'cancelled'), task('skipped', 'cancelled', { history_choice: 'skip' }),
    task('done', 'succeeded'),
  ];
  const f = fixture({ tasks: () => overview(items, { confirmation: 3, active: 1 }) });
  f.window.location.search = '?view=tasks';
  await f.start();
  await f.queue.openDrawer();
  const row = id => find(f.byClass('list'), node => node.dataset.taskId === id);
  assert.match(row('working').textContent, /下载中/);
  assert.match(row('fail').textContent, /连接中断 <请重试>/);
  assert.match(row('done').textContent, /已完成/);
  assert.equal(f.button('重试', row('skipped')), undefined);
  assert.equal(f.taskChanges.length, 1);
  for (const [id, label] of [['all', '全部分批下载'], ['recent', '最近 300 条含媒体'], ['skip', '跳过历史']]) {
    f.button('选择范围', row(id)).click();
    const choice = f.button(label, row(id));
    assert.equal(choice.parent.hidden, false);
    await choice.click();
    assert.equal(f.button('选择范围', row(id)).getAttribute('aria-expanded'), 'false');
  }
  await f.button('取消', row('working')).click();
  await f.button('重试', row('fail')).click();
  await f.button('重试', row('off')).click();
  assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => [call.path, call.body]), [
    ['/tasks/all/confirm', { choice: 'all' }], ['/tasks/recent/confirm', { choice: 'recent300' }],
    ['/tasks/skip/confirm', { choice: 'skip' }], ['/tasks/working/cancel', undefined],
    ['/tasks/fail/retry', undefined], ['/tasks/off/retry', undefined],
  ]);
  f.button('@done', row('done')).click();
  assert.deepEqual(f.opened.at(-1), ['blogger', 'done']);
  await f.queue.openDrawer();
  f.byClass('center').click();
  assert.deepEqual(f.opened.at(-1), ['tasks', 'confirmation']);
});

test('旧端点 404 回退并限制 12 条，非 404 不误用回退', async () => {
  for (const error of [Object.assign(new Error('missing'), { status: 404 }), new Error('任务不存在')]) {
    const f = fixture({
      api: path => { if (path === OVERVIEW) throw error; },
      tasks: () => overview(Array.from({ length: 14 }, (_, i) => task('a' + i, 'succeeded'))),
    });
    await f.start();
    await f.queue.openDrawer();
    await f.queue.refresh(true);
    assert.equal(f.get(OVERVIEW).length, 1);
    assert.equal(f.get(LEGACY).length, 2);
    assert.equal(f.byClass('list').children.length, 12);
  }
  const f = fixture({ api: path => { if (path === OVERVIEW) throw new Error('网络暂时不可用'); } });
  await f.start();
  await f.queue.openDrawer();
  assert.equal(f.get(LEGACY).length, 0);
  assert.match(f.byClass('notice').textContent, /网络暂时不可用/);
});

test('空闲 35 秒降频、抽屉 5 秒轮询、隐藏暂停且回前台补拉', async () => {
  const f = fixture();
  await f.start();
  await f.advance(34999);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.get('/stats?since=base').length, 1);
  await f.queue.openDrawer();
  await f.advance(4999);
  assert.equal(f.get(OVERVIEW).length, 1);
  await f.advance(1);
  assert.equal(f.get(OVERVIEW).length, 2);
  f.document.hidden = true;
  f.document.fire('visibilitychange');
  assert.equal(f.timers.size, 0);
  await f.advance(70000);
  assert.equal(f.get(OVERVIEW).length, 2);
  assert.equal(f.get('/stats?since=base').length, 1);
  f.document.hidden = false;
  f.document.fire('visibilitychange');
  await f.flush();
  assert.equal(f.get('/stats?since=base').length, 2);
  assert.equal(f.get(OVERVIEW).length, 3);
  f.queue.destroy();
  assert.equal(f.timers.size, 0);
  assert.equal(f.byClass('root').hidden, true);
});

test('冷却到期立即补拉一次，过期时间不会触发重复补拉', async () => {
  const until = EPOCH / 1000 + 3;
  const f = fixture({ stats: () => ({ cooldown_until: until }), tasks: () => overview([], {}, until) });
  await f.start();
  assert.match(f.byClass('label').textContent, /限流/);
  await f.advance(2999);
  assert.equal(f.get(OVERVIEW).length, 0);
  await f.advance(1);
  assert.equal(f.get(OVERVIEW).length, 1);
  assert.equal(f.byClass('label').textContent, '下载');
  await f.advance(100);
  assert.equal(f.get(OVERVIEW).length, 1);
});

test('慢请求不阻塞本地冷却倒计时和短反馈收回', async () => {
  let release, sent = 0;
  const until = EPOCH / 1000 + 3;
  const f = fixture({
    stats: () => ({ cooldown_until: until }),
    api: path => path === OVERVIEW && !sent++ ? new Promise(resolve => { release = resolve; }) : undefined,
  });
  await f.start();
  const first = f.queue.notifyQueued();
  await f.flush();
  await f.advance(3000);
  assert.equal(f.byClass('label').textContent, '下载');
  assert.match(f.byClass('feedback').textContent, /已加入队列/);
  await f.advance(1000);
  assert.equal(f.byClass('feedback').textContent, '');
  assert.equal(f.get(OVERVIEW).length, 1, '冷却到期也不能并发请求');
  release(overview());
  await first;
  assert.equal(f.get(OVERVIEW).length, 2, '之前的请求结束后补拉冷却后的状态');
});

test('轮询会更新任务但保留聚焦按钮，Esc 让原生对话框优先处理', async () => {
  const running = task('active', 'running', { progress: 1 });
  let rows = [running, task('other', 'failed')];
  const f = fixture({ tasks: () => overview(rows, { active: 1 }) });
  await f.start();
  const trigger = f.byClass('toggle');
  await trigger.click();
  const cancel = f.button('取消');
  cancel.focus();
  running.progress = 14;
  rows = rows.slice().reverse();
  await f.advance(5000);
  assert.equal(f.document.activeElement, cancel);
  assert.equal(f.button('取消'), cancel);
  assert.match(f.byClass('list').textContent, /已处理 14 条帖子/);
  const dialog = f.document.createElement('dialog');
  dialog.open = true;
  f.document.body.append(dialog);
  assert.equal(f.document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(f.byClass('drawer').hidden, false);
  dialog.open = false;
  assert.equal(f.document.fire('keydown', { key: 'Escape' }).defaultPrevented, true);
  assert.equal(f.byClass('drawer').hidden, true);
  assert.equal(f.document.activeElement, trigger);
});

test('动作未成功显示原因，并避免对同一任务重复写入', async () => {
  let release;
  const f = fixture({
    tasks: () => overview([task('waiting', 'queued')], { active: 1 }),
    api: (path, method) => method === 'POST' ? new Promise((_, reject) => { release = reject; }) : undefined,
  });
  await f.start();
  await f.queue.openDrawer();
  const cancel = f.button('取消');
  const writing = cancel.click();
  assert.equal(cancel.getAttribute('aria-disabled'), 'true');
  cancel.click();
  assert.equal(f.get('/tasks/waiting/cancel').length, 1);
  release(new Error('任务状态已变化'));
  await writing;
  assert.equal(f.document.activeElement, cancel);
  assert.equal(cancel.getAttribute('aria-disabled'), 'false');
  assert.match(f.byClass('error').textContent, /任务状态已变化/);
});

test('退出丢弃旧请求，重新登录不沿用上一会话的游标或重复挂载', async () => {
  let resolveFirst;
  const f = fixture({ api: () => resolveFirst ? undefined : new Promise(resolve => { resolveFirst = resolve; }) });
  const loading = f.start();
  await f.flush();
  f.queue.destroy();
  assert.equal(f.calls[0].signal.aborted, true);
  await f.start();
  resolveFirst({ archive_cursor: 'stale', new_posts_since: 100 });
  await loading;
  assert.equal(f.statsSeen.length, 1);
  assert.equal(f.byClass('new').hidden, true);
  assert.equal(f.document.body.children.filter(node => hasClass(node, 'xa-queue-root')).length, 1);
  await f.queue.refresh();
  assert.equal(f.calls.at(-1).path, '/stats?since=base');
});

test('下载组件无 HTML 内联样式，样式表包含安全区、降动态与原生进度', () => {
  assert.ok(existsSync(scriptFile) && existsSync(cssFile), '独立组件及样式尚未实现');
  const js = readFileSync(scriptFile, 'utf8'), css = readFileSync(cssFile, 'utf8');
  assert.doesNotMatch(js, /\bstyle\s*=|\.style\b|setAttribute\(\s*['"]style['"]/i);
  assert.match(css, /env\(safe-area-inset-(?:left|bottom)\)/);
  assert.match(css, /prefers-reduced-motion\s*:\s*reduce/);
  assert.match(js, /['"]progress['"]/);
});

test('CSS 将浮层贴在左栏底部，手机队列与底栏使用同一个断点', () => {
  const css = readFileSync(cssFile, 'utf8');
  assert.match(css, /\.xa-queue-root\s*\{\s*display:\s*none/);
  assert.match(css, /\.x-rail-end\s*>\s*:is\(\.xa-queue-drawer,\s*#settings-menu\)\s*\{[^}]*position:\s*fixed[^}]*inset:\s*auto\s+auto\s+max\(56px/);
  assert.match(css, /@media\s*\(width\s*<=\s*768px\)\s*\{\s*\.xa-queue-root\s*\{[^}]*--x-bottom-height[^}]*position:\s*fixed/);
  assert.match(css, /\.xa-queue-root:has\(> \.xa-queue-drawer:not\(\[hidden\]\)\)\s*\{\s*display:\s*grid/);
});


test('队列用概览的重试许可渲染真实按钮，解除阻塞后可重试', async () => {
  const evidence = process.env.XA3_RETRY_FIXTURE &&
    JSON.parse(readFileSync(process.env.XA3_RETRY_FIXTURE, 'utf8'));
  const id = evidence?.identifier ?? 'fixture-retry';
  for (const [phase, allowed] of [['blocked', false], ['available', true]]) {
    const data = evidence?.[phase].overview ??
      overview([task(id, 'failed', { actions: { can_retry: allowed, can_cancel: true, can_delete: true } })]);
    const f = fixture({ tasks: () => data });
    f.window.location.search = '?view=tasks';
    await f.start();
    await f.queue.openDrawer();
    const row = find(f.byClass('list'), node => node.dataset.taskId === id);
    assert.ok(row, 'The task must be rendered');
    const retry = f.button('重试', row);
    assert.equal(Boolean(retry), allowed, phase + ' Retry button');
    if (allowed) {
      await retry.click();
      assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.path), ['/tasks/' + id + '/retry']);
    } else {
      assert.ok(f.button('取消任务', row) || f.button('取消', row), 'Other allowed actions remain available');
    }
  }
});
