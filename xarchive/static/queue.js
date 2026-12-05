(() => {
  'use strict';

  const STATS_MS = 35000, TASKS_MS = 5000, FEEDBACK_MS = 4000;
  const OVERVIEW = '/tasks/overview?limit=12', LEGACY = '/tasks?limit=12';
  const states = {
    queued: '排队中', running: '下载中', retry: '待重试', awaiting_confirmation: '待确认',
    succeeded: '已完成', failed: '失败', cancelled: '已取消',
  };
  const choices = [
    ['all', '全部分批下载'], ['recent300', '最近 300 条含媒体'], ['skip', '跳过历史'],
  ];
  const paths = {
    download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
    close: 'm6 6 12 12M6 18 18 6',
    external: 'M14 3h7v7M21 3 10 14M10 3H3v18h18v-7',
  };
  let session, ui;

  function element(tag, name, text) {
    const node = document.createElement(tag);
    if (name) node.className = 'xa-queue-' + name;
    if (text) node.textContent = text;
    if (tag === 'button') node.type = 'button';
    return node;
  }

  function glyph(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    const attrs = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' };
    for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }

  function mount() {
    const anchor = document.getElementById('queue-anchor'), desktop = document.getElementById('queue-trigger');
    const railMore = document.getElementById('rail-more'), mobileMore = document.getElementById('mobile-more');
    const mobileMenu = document.getElementById('mobile-queue-trigger');
    const desktopFeedback = document.getElementById('queue-feedback');
    const narrow = window.matchMedia('(width <= 768px)');
    const root = element('div', 'root'), drawer = element('section', 'drawer');
    drawer.id = 'xa-queue-drawer';
    drawer.setAttribute('aria-labelledby', 'xa-queue-title');
    const header = element('header', 'header'), heading = element('h2', 'title', '下载队列');
    heading.id = 'xa-queue-title';
    const center = element('button', 'center', '打开下载页');
    center.append(glyph('external'));
    center.onclick = () => {
      const s = session;
      const filter = s?.confirmation ? 'confirmation' : (s?.active ? 'active' : 'all');
      closeDrawer();
      return s?.hooks.openTasks?.(filter);
    };
    const close = element('button', 'close');
    close.setAttribute('aria-label', '关闭下载队列');
    close.append(glyph('close'));
    close.onclick = () => closeDrawer();
    header.append(heading, center, close);
    const notice = element('p', 'notice');
    notice.setAttribute('role', 'status');
    const reload = element('button', 'reload', '重新读取队列');
    reload.onclick = () => request(session, 'tasks');
    const list = element('ul', 'list'), body = element('div', 'body');
    body.append(notice, reload, list);
    drawer.append(header, body);
    const dock = element('div', 'dock'), capsule = element('div', 'capsule');
    const toggle = element('button', 'toggle'), label = element('span', 'label');
    toggle.setAttribute('aria-controls', drawer.id);
    toggle.append(glyph('download'), label);
    toggle.onclick = toggleDrawer;
    const detail = element('p', 'detail');
    const progress = element('progress', 'progress');
    progress.setAttribute('aria-label', '当前任务进度');
    const feedback = element('p', 'feedback');
    feedback.setAttribute('role', 'status');
    capsule.append(toggle, detail, progress, feedback);
    const reminder = element('button', 'new');
    reminder.onclick = acknowledgeArchive;
    dock.append(capsule, reminder);
    root.append(dock);
    document.body.append(root);
    return { anchor, desktop, desktopFeedback, railMore, mobileMore, mobileMenu, narrow, root, drawer, dock, body, list, notice, reload,
      close, capsule, toggle, label, detail, progress, feedback, reminder };
  }

  const canFocus = node => node && document.body.contains(node) && (!node.getClientRects || node.getClientRects().length);
  const currentTrigger = () => ui.narrow.matches ? (canFocus(ui.toggle) ? ui.toggle : ui.mobileMore) : (ui.railMore || ui.desktop);
  function placeDrawer() {
    const mobile = ui.narrow.matches, parent = mobile ? ui.root : ui.anchor;
    const focused = document.activeElement;
    ui.root.hidden = !mobile;
    if (ui.drawer.parentNode === parent) return;
    const previousTriggers = mobile ? [ui.desktop, ui.railMore] : [ui.toggle, ui.mobileMore, ui.mobileMenu];
    const keepFocus = ui.drawer.contains(focused) || (mobile || session.open) && focused === ui.reminder;
    parent.insertBefore(ui.drawer, mobile ? ui.dock : null);
    if (mobile) {
      ui.dock.append(ui.reminder);
      ui.capsule.append(ui.feedback);
    } else {
      ui.body.insertBefore(ui.reminder, ui.notice);
      ui.body.insertBefore(ui.feedback, ui.notice);
    }
    if (session.opener && previousTriggers.includes(session.opener)) session.opener = currentTrigger();
    if (keepFocus) focused.focus({ preventScroll: true });
    else if (previousTriggers.includes(focused) || focused === ui.reminder) currentTrigger()?.focus({ preventScroll: true });
  }

  const amount = value => Math.max(0, Number.isFinite(Number(value)) ? Math.floor(Number(value)) : 0);
  const routeParams = () => new URLSearchParams(window.location.search);
  function archivePage() {
    const params = routeParams();
    return (params.get('view') || 'archive') === 'archive' &&
      !['user', 'post', 'q', 'kind', 'tag', 'tags', 'has_note', 'date_from', 'date_to', 'offset'].some(key => params.get(key));
  }
  const author = task => task?.user ? '@' + String(task.user).replace(/^@/, '') : '';
  const localTime = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const localDate = ms => new Date(ms).toLocaleString('zh-CN', { month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit' });
  const when = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) * 1000 : 0;
  const hot = (s, now) => s.open || s.active > 0 || s.confirmation > 0 || s.hotUntil > now;
  const cancelledHistory = item => item.history_choice === 'skip';
  const errorText = (error, fallback) => error?.message || fallback;
  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function runProgress(item) {
    const completed = amount(item.progress), scanned = amount(item.scanned_posts), media = amount(item.media_posts);
    // Only use a known task target, never the account's reported total.
    const target = item.progress_total != null ? amount(item.progress_total) : item.post_id ? 1 :
      item.media_complete ? (item.history_choice === 'recent300' ? Math.min(300, media) : item.crawl_mode === 'media' ? media : scanned) : 0;
    const max = target && target >= completed ? target : 0;
    return { completed, scanned, media, max, percent: max ? Math.floor(completed * 100 / max) : null };
  }

  const waitLabels = {
    global_cooldown: '整个队列限流冷却', account_cooldown: '可用 X 账号限流冷却',
    work_window: '慢通道仅在北京时间 08:00–18:00 开工', scheduled_spacing: '自动更新受派发间隔限制',
    retry_delay: '等待自动重试', not_due: '未到可领取时间',
    maintenance: '归档维护暂缓领取', same_post: '同一帖子有任务在处理', same_author: '同一博主有任务在处理',
    account_unavailable: '等待可用的 X 账号', lane_busy: '本通道的下载槽位已占用',
    unclaimed: '已到可领取时间，等待工作线程', waiting: '已入队，等待处理',
  };
  const cooldownScope = scope => ({task:'仅此任务',account:'当前账号',shared:'共享凭据'})[scope] || '任务';
  function remaining(ms) {
    const seconds = Math.ceil(ms / 1000);
    if (seconds < 60) return seconds + ' 秒';
    const minutes = Math.ceil(seconds / 60);
    return minutes < 60 ? minutes + ' 分钟' : Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟';
  }

  function observedWait(item, now) {
    const { code, until } = item.wait_state, end = when(until);
    if (end && end <= now) return {text:'等待时间已到，正在等待队列更新', end:0};
    const label = code === 'task_cooldown' ? cooldownScope(item.cooldown_scope) + '限流冷却' :
      Object.hasOwn(waitLabels,code) ? waitLabels[code] : waitLabels.waiting;
    return {text:end ? label + ' · ' + localDate(end) + ' 后可再尝试' : label, end};
  }

  function taskView(item, now = Date.now(), sharedUntil = session?.cooldown) {
    const status = item.status, pending = status === 'awaiting_confirmation', active = ['queued','running','retry'].includes(status);
    const defaults = {
      can_cancel: active || pending || status === 'failed',
      can_retry: ['retry','failed','cancelled'].includes(status) && !cancelledHistory(item),
      can_delete: ['succeeded','failed','cancelled'].includes(status),
      can_confirm: pending && (!item.task_kind || item.task_kind === 'history'),
      can_check_again: status === 'succeeded',
    };
    const actions = Object.fromEntries(Object.entries(defaults).map(([key,value])=>[key, item.actions?.[key] ?? value]));
    const progress = runProgress(item), next = when(item.next_run);
    const scopedCooldown = when(item.cooldown_until) || (item.wait_reason == null && item.cooldown_scope && item.cooldown_reason ? next : 0);
    const sharedCooldown = item.wait_reason == null && !item.cooldown_scope ? sharedUntil || 0 : 0;
    const cooldown = scopedCooldown || sharedCooldown;
    const waiting = [];
    if (status === 'queued' || status === 'retry') {
      if (cooldown > now) {
        const scope = {task:'仅此任务',account:'当前账号',shared:'共享凭据'}[item.cooldown_scope] || (sharedCooldown ? '整个队列' : '任务');
        waiting.push(`${scope}冷却至 ${localDate(cooldown)}${item.cooldown_reason ? `，原因是${item.cooldown_reason}` : ''}`);
      }
      if (next > Math.max(now, cooldown)) waiting.push(`${localDate(next)} 后${status === 'retry' ? '重试' : '开始'}`);
      if (status === 'retry' && !cooldown && (item.cooldown_reason || item.error)) waiting.push(item.cooldown_reason || item.error);
    }
    const observed = item.wait_state && ['queued','retry'].includes(status) ? observedWait(item, now) : null;
    const countdown = observed ? observed.end : cooldown;
    const waitingStatus = pending || status === 'queued' || status === 'retry';
    const waitReason = observed?.text ?? (waitingStatus && typeof item.wait_reason === 'string' ? item.wait_reason : (pending ? '请选择历史下载范围' : waiting.length ? waiting.join(' · ') :
      status === 'retry' ? '等待自动重试' : status === 'queued' ? '已入队，等待开始' : ''));
    const statusLabel = item.status_label ?? states[status] ?? '未知状态';
    const progressSummary = item.progress_summary ?? [
      `已扫描 ${progress.scanned} 条帖子`, `新增 ${amount(item.new_posts)} 条帖子、${amount(item.new_media)} 份媒体`,
      item.total_posts == null ? '总帖数未知' : `总帖数 ${amount(item.total_posts)}`,
      item.media_complete ? '媒体范围已扫描完毕' : '', amount(item.limit_count) ? `任务上限 ${amount(item.limit_count)} 条` : '',
    ].filter(Boolean).join(' · ');
    const result = [waitReason || (status === 'running' ? `已处理 ${progress.completed} 条帖子${progress.max ? ` / ${progress.max} 条（${progress.percent}%）` : ''}` :
      status === 'failed' ? (item.error || '本次下载未完成') : status === 'cancelled' ?
        (cancelledHistory(item) ? '已跳过历史抓取，订阅和增量更新保持不变。' : '任务已取消，已保存的内容会保留。') :
        status === 'succeeded' ? (amount(item.new_posts) || amount(item.new_media) ?
          `本次新增 ${amount(item.new_posts)} 篇帖子、${amount(item.new_media)} 份媒体。` : '检查完成，没有新增内容。') : ''),
      countdown > now && (status === 'queued' || status === 'retry') ? `还需等待 ${remaining(countdown-now)}` : '',
      status === 'retry' && item.error && !waitReason.includes(item.error) ? item.error : '',
    ].filter(Boolean).join(' · ');
    return {statusLabel, actions, waitReason, progressSummary, progress, result};
  }

  function renderProgress(node, item) {
    node.hidden = !item;
    if (!item) return;
    const { completed, max } = runProgress(item);
    if (max) {
      if (node.max !== max) node.max = max;
      if (!node.hasAttribute('value') || node.value !== completed) node.value = completed;
    } else {
      node.removeAttribute('value');
      node.removeAttribute('max');
    }
  }

  function capsuleState(s, now) {
    if (s.confirmation) return { tone: 'confirmation', text: `${s.confirmation} 项待确认` };
    if (s.cooldown > now) {
      const minutes = Math.ceil((s.cooldown - now) / 60000);
      return { tone: 'cooldown', text: `X 账号限流 · ${localTime(s.cooldown)} 后恢复`,
        detail: s.cooldown - now < 60000 ? '不到 1 分钟' : `还剩 ${minutes} 分钟` };
    }
    if (!s.active) return { tone: 'idle', text: '下载' };
    const queued = s.items.filter(item => item.status === 'queued').length;
    const retry = s.items.filter(item => item.status === 'retry').length;
    const running = s.items.find(item => item.status === 'running');
    if (running) {
      const { completed, max } = runProgress(running);
      const progress = max ? `（${Math.floor(completed * 100 / max)}%）` : '';
      const extra = queued ? ` · 另有 ${queued} 项排队` : '';
      return { tone: 'running', text: `正在更新 ${author(running)} · 已处理 ${completed} 篇${progress}${extra}`, running };
    }
    if (queued || retry) {
      const text = [queued && `${queued} 项排队`, retry && `${retry} 项等待重试`].filter(Boolean).join(' · ');
      return { tone: retry && !queued ? 'retry' : 'queued', text };
    }
    return { tone: 'queued', text: `${s.active} 项待处理` };
  }

  function renderReminder(s) {
    ui.reminder.hidden = !s.newPosts;
    setText(ui.reminder, s.newPosts ? `新增 ${s.newPosts} 篇帖子 · ${archivePage() ? '点此刷新' : '查看归档'}` : '');
    ui.reminder.setAttribute('aria-disabled', String(s.archiveBusy));
  }

  function render(s) {
    const now = Date.now(), state = capsuleState(s, now);
    const feedback = s.feedbackUntil > now ? s.feedback : '';
    const tone = state.tone === 'idle' && s.hotUntil > now && feedback ? 'queued' : state.tone;
    ui.capsule.dataset.state = ui.desktop.dataset.state = tone;
    setText(ui.label, state.text);
    ui.detail.hidden = !state.detail;
    setText(ui.detail, state.detail || '');
    renderProgress(ui.progress, state.running);
    setText(ui.feedback, feedback);
    setText(ui.desktopFeedback, s.open ? '' : feedback);
    renderReminder(s);
    ui.toggle.setAttribute('aria-expanded', String(s.open));
    ui.desktop.setAttribute('aria-expanded', String(s.open));
    ui.mobileMenu?.setAttribute('aria-expanded', String(s.open));
    ui.drawer.hidden = !s.open;
    if (s.open) renderDrawer(s);
    renderRail(s);
  }

  function makeRow(s, id, fallback, compact) {
    const node = element('li', 'row'), main = element('div', 'row-main');
    node.dataset.taskId = id;
    const title = element('button', 'author'), badge = element('span', 'badge');
    const name = compact ? element('span', 'rail-name') : title;
    const avatar = compact ? element('img', 'rail-avatar') : null, rate = compact ? element('span', 'rail-rate') : null;
    if (avatar) {
      avatar.setAttribute('alt', '');
      avatar.setAttribute('width', '20');
      avatar.setAttribute('height', '20');
      title.append(avatar, name);
    }
    const act = element('button', 'action'), text = element('p', 'row-detail'), summary = element('p', 'row-detail');
    const progress = element('progress', 'row-progress'), range = element('div', 'range');
    const more = element('details', 'more'), moreLabel = element('summary', 'more-label', '更多操作'), secondary = element('div', 'range');
    more.append(moreLabel, secondary);
    const error = element('p', 'error');
    range.id = 'xa-queue-range-' + (s.rowSerial++);
    error.setAttribute('role', 'status');
    progress.setAttribute('aria-label', '任务进度');
    const row = { node, title, name, avatar, rate, badge, act, text, summary, progress, range, more, error, fallback, item: null, expanded: false };
    title.onclick = () => {
      const user = row.item?.user;
      if (!user || !s.hooks.openBlogger) return;
      closeDrawer();
      return s.hooks.openBlogger(user);
    };
    act.onclick = () => {
      if (s.mutations.has(id)) return;
      row.problem = '';
      if (row.action === 'confirm') {
        row.expanded = !row.expanded;
        updateRow(row, row.item);
        return;
      }
      if (row.action) return mutate(s, row, row.action);
    };
    const choiceButtons = choices.map(([choice, label]) => {
      const button = element('button', 'choice', label);
      button.onclick = () => mutate(s, row, 'confirm', { choice });
      return button;
    });
    row.extraButtons = Object.fromEntries(Object.entries(actionLabels).filter(([key])=>key!=='confirm').map(([key,label])=>{
      const button = element('button', 'choice', label);
      button.onclick = () => mutate(s, row, key);
      secondary.append(button);
      return [key,button];
    }));
    range.append(...choiceButtons);
    row.choiceButtons = choiceButtons;
    main.append(title, badge, act);
    node.append(main, text, progress, summary, ...(rate ? [rate] : []), range, more, error);
    return row;
  }

  const actionLabels = { confirm:'选择范围', cancel:'取消任务', retry:'重试', check_again:'再次检查', delete:'删除记录' };

  function updateRow(row, item) {
    if (row.avatar) {
      const user = /^[A-Za-z0-9_]{1,15}$/.test(item.user || '') ? item.user : '';
      row.avatar.hidden = !user;
      if (user && row.item?.user !== user) row.avatar.setAttribute('src', '/api/v1/avatars/' + encodeURIComponent(user));
      if (row.item !== item) {
        const now = Date.now(), media = item.new_media == null ? NaN : Number(item.new_media), sample = row.rateSample;
        const sameRun = item.status === 'running' && item.started && item.started === sample?.started &&
          (item.generation ?? item.attempts) === sample.generation;
        const rate = sameRun && now > sample.now && media > sample.media ? Math.round((media - sample.media) * 60000 / (now - sample.now)) : 0;
        row.rate.hidden = !rate;
        setText(row.rate, rate ? rate + ' 份/分' : '');
        row.rateSample = item.status === 'running' && Number.isFinite(media) ? {now,media,started:item.started,generation:item.generation ?? item.attempts} : null;
      }
    }
    row.item = item;
    const status = item.status;
    const view = taskView(item), { actions } = view, busy = session.mutations.has(String(item.id));
    const running = status === 'running', confirming = actions.can_confirm;
    const oldAction = row.action;
    row.action = (confirming ? 'confirm' : status === 'failed' && actions.can_retry ? 'retry' :
      actions.can_cancel ? 'cancel' : actions.can_retry ? 'retry' : actions.can_check_again ? 'check_again' : actions.can_delete ? 'delete' : '');
    setText(row.name, author(item) || '未知账号');
    row.title.disabled = !item.user;
    row.badge.dataset.state = status;
    setText(row.badge, view.statusLabel);
    setText(row.text, view.result);
    row.text.hidden = !view.result;
    setText(row.summary, view.progressSummary);
    renderProgress(row.progress, running ? item : null);
    if (!confirming) row.expanded = false;
    const focused = document.activeElement;
    const rangeHidden = !confirming || !row.expanded;
    if ((oldAction && oldAction !== row.action && focused === row.act) || (rangeHidden && row.range.contains(focused))) {
      (confirming ? row.act : row.title.disabled ? row.fallback : row.title).focus({ preventScroll: true });
    }
    row.act.hidden = !row.action;
    setText(row.act, row.action === 'cancel' ? '取消' : actionLabels[row.action] || '');
    row.act.setAttribute('aria-disabled', String(busy));
    if (confirming) {
      row.act.setAttribute('aria-controls', row.range.id);
      row.act.setAttribute('aria-expanded', String(row.expanded));
    } else {
      row.act.removeAttribute('aria-controls');
      row.act.removeAttribute('aria-expanded');
    }
    row.range.hidden = rangeHidden;
    for (const button of row.choiceButtons) button.setAttribute('aria-disabled', String(busy));
    for (const [action,button] of Object.entries(row.extraButtons)) {
      button.hidden = row.action === action || !actions['can_' + action];
      button.setAttribute('aria-disabled', String(busy));
      if (button.hidden && document.activeElement === button) (row.act.hidden ? row.title : row.act).focus({preventScroll:true});
    }
    row.more.hidden = Object.values(row.extraButtons).every(button=>button.hidden);
    setText(row.error, row.problem || '');
  }

  function renderDrawer(s) {
    const message = s.taskError || (s.items.length ? '' : s.tasksLoaded ? '暂无下载记录' : '正在读取队列…');
    setText(ui.notice, message);
    ui.notice.hidden = !message;
    ui.reload.hidden = !s.taskError;
    syncRows(s, s.items, s.rows, ui.list, ui.close);
  }

  function syncRows(s, items, cached, list, fallback, compact = false) {
    const rows = [];
    const next = new Set();
    for (const item of items) {
      const id = String(item.id ?? '');
      if (!id || next.has(id)) continue;
      next.add(id);
      if (!cached.has(id)) cached.set(id, makeRow(s, id, fallback, compact));
      const row = cached.get(id);
      updateRow(row, item);
      rows.push(row.node);
    }
    for (const [id, row] of cached) {
      if (next.has(id)) continue;
      if (row.node.contains(document.activeElement)) fallback.focus({ preventScroll: true });
      row.node.remove();
      cached.delete(id);
    }
    // Moving even an existing focused row can blur it. Defer reordering while the list has focus.
    if (list.contains(document.activeElement)) {
      for (const row of rows) if (!list.contains(row)) list.append(row);
    } else {
      let current = list.firstChild;
      for (const row of rows) {
        if (row === current) current = current.nextSibling;
        else list.insertBefore(row, current);
      }
    }
  }

  function renderRail(s) {
    const slot = document.getElementById('rail-tasks-slot');
    if (!slot) { s.rail = undefined; return; }
    if (s.rail?.slot !== slot) {
      const root = element('div','rail');
      const count = element('p','rail-count'), notice = element('p','notice'), list = element('ul','list');
      const outsideOpen = slot.parentElement?.querySelector('[data-action="all-tasks"]');
      const open = outsideOpen || element('button','rail-open','打开下载页'), reminder = element('button','new');
      const reload = element('button','reload','重试读取');
      if(!outsideOpen)open.onclick = () => s.hooks.openTasks?.(s.confirmation ? 'confirmation' : s.active ? 'active' : 'all');
      reminder.onclick = acknowledgeArchive;
      reload.onclick = () => request(s,'tasks');
      notice.setAttribute('role','status');
      root.append(count,list,notice,reminder,reload);
      if(!outsideOpen)root.append(open);
      slot.replaceChildren(root);
      s.rail = {slot,root,count,notice,list,open,reminder,reload,rows:new Map()};
    }
    const rail = s.rail;
    const left=s.cooldown-Date.now();
    setText(rail.count, `${s.active} 项进行中 · ${s.confirmation} 项待确认${left>0?` · 共享凭据冷却还剩 ${Math.ceil(left/60000)} 分钟`:''}`);
    setText(rail.notice, s.taskError || (!s.tasksLoaded ? '正在读取下载状态…' : s.items.length ? '' : '暂无下载记录'));
    rail.notice.hidden = !rail.notice.textContent;
    rail.reload.hidden = !s.taskError;
    rail.reminder.hidden = !s.newPosts;
    rail.reminder.setAttribute('aria-disabled',String(s.archiveBusy));
    setText(rail.reminder,s.newPosts ? `新增 ${s.newPosts} 篇帖子 · ${archivePage() ? '点此刷新' : '查看归档'}` : '');
    const priority = {awaiting_confirmation:0,running:1,retry:2,queued:3,failed:4,succeeded:5,cancelled:5};
    const items = [...s.items].sort((a,b)=>(priority[a.status]??6)-(priority[b.status]??6)).slice(0,4);
    syncRows(s,items,rail.rows,rail.list,rail.open,true);
  }

  function feedback(s, text) {
    s.feedback = text;
    s.feedbackUntil = Date.now() + FEEDBACK_MS;
    render(s);
  }

  async function mutate(s, row, action, body) {
    const item = row.item, id = String(item.id);
    if (s !== session || s.mutations.has(id) || !taskView(item).actions['can_' + action]) return;
    s.mutations.add(id);
    row.problem = '';
    render(s);
    try {
      if (action === 'check_again') {
        if (!item.url) throw Error('没有可再次检查的原始地址。');
        const data = await s.hooks.api('/tasks','POST',{url:item.url,mode:'download',on_duplicate:'recheck'},s.controller.signal);
        if (s === session && !s.hooks.onDuplicate?.(data)) feedback(s,data.duplicate ? '已有任务，未重复添加' : '已加入下载队列');
      } else {
        await s.hooks.api('/tasks/' + encodeURIComponent(item.id) + '/' + action, 'POST', body, s.controller.signal);
      }
      if (s !== session) return;
      row.expanded = false;
      // A read started before this write is not enough to reconcile the new state.
      s.pending.add('tasks');
      await request(s);
    } catch (error) {
      if (s === session) row.problem = errorText(error, '操作未完成，请重试');
    } finally {
      if (s === session) {
        s.mutations.delete(id);
        render(s);
      }
    }
  }

  async function acknowledgeArchive() {
    const s = session;
    if (!s || !s.newPosts || s.archiveBusy || !s.hooks.refreshArchive) return;
    const cursor = s.latestCursor;
    s.archiveBusy = true;
    render(s);
    try {
      if (await s.hooks.refreshArchive(archivePage()) === false) throw new Error('归档刷新未完成，请重试');
      if (s !== session) return;
      s.cursor = cursor;
      s.newPosts = 0;
      if (document.activeElement === s.rail?.reminder) s.rail.open.focus({preventScroll:true});
      if (document.activeElement === ui.reminder) {
        (ui.drawer.contains(ui.reminder) ? ui.close : currentTrigger())?.focus({ preventScroll: true });
      }
      render(s);
      if (s.latestCursor !== cursor || s.inRequest === 'stats') s.pending.add('stats');
      await request(s);
    } catch (error) {
      if (s === session) feedback(s, errorText(error, '归档刷新未完成，请重试'));
    } finally {
      if (s === session) {
        s.archiveBusy = false;
        render(s);
        schedule(s);
      }
    }
  }

  function absorbCooldown(s, value) {
    if (value === undefined) return;
    const end = when(value);
    if (end !== s.cooldown && end <= Date.now()) s.handledCooldown = end;
    s.cooldown = end;
  }

  function emit(hook, ...args) {
    try { Promise.resolve(hook?.(...args)).catch(() => {}); } catch {}
  }

  async function readStats(s) {
    const cursor = s.cursor;
    const path = cursor == null ? '/stats' : '/stats?' + new URLSearchParams({ since: cursor });
    const data = await s.hooks.api(path, 'GET', undefined, s.controller.signal);
    if (s !== session) return;
    s.stats = data;
    if (data.active_tasks !== undefined) s.active = amount(data.active_tasks);
    if (data.confirmation_tasks !== undefined) s.confirmation = amount(data.confirmation_tasks);
    absorbCooldown(s, data.cooldown_until);
    if (s.cursor === cursor && data.archive_cursor != null) {
      s.latestCursor = data.archive_cursor;
      if (cursor == null) s.cursor = s.latestCursor;
      // Older stats implementations report zero for since=0 even after the first import.
      else s.newPosts = (cursor === 0 || cursor === '0') && !amount(data.new_posts_since)
        ? amount(data.posts) : amount(data.new_posts_since);
    }
    emit(s.hooks.onStats, data);
  }

  async function readTasks(s) {
    const get = path => s.hooks.api(path, 'GET', undefined, s.controller.signal);
    let data;
    try {
      data = await get(s.legacy ? LEGACY : OVERVIEW);
    } catch (error) {
      // The existing site API wrapper may pass through only the old endpoint's error message.
      const status = error?.status ?? error?.statusCode;
      const missing = Number(status) === 404 || status == null && /^(?:404\b.*|not found|任务不存在)$/i.test(error?.message || '');
      if (!missing || s.legacy || s !== session || document.hidden) throw error;
      s.legacy = true;
      data = await get(LEGACY);
    }
    if (s !== session) return;
    const items = Array.isArray(data.items) ? data.items.slice(0, 12) : [];
    const previous = new Map(s.items.map(item => [item.id, amount(item.new_posts)]));
    if (s.cursor != null && items.some(item => previous.has(item.id) && amount(item.new_posts) > previous.get(item.id))) {
      s.pending.add('stats');
    }
    s.active = amount(data.counts?.active ?? items.filter(item => ['queued', 'running', 'retry'].includes(item.status)).length);
    s.confirmation = amount(data.counts?.confirmation ?? items.filter(item => item.status === 'awaiting_confirmation').length);
    absorbCooldown(s, data.cooldown_until);
    s.items = items;
    s.tasksLoaded = true;
    s.taskError = '';
    if (s.stats && (s.active !== s.stats.active_tasks || s.confirmation !== s.stats.confirmation_tasks)) {
      s.stats = { ...s.stats, active_tasks: s.active, confirmation_tasks: s.confirmation };
      emit(s.hooks.onStats, s.stats);
    }
    const shape = JSON.stringify([s.active, s.confirmation, s.cooldown, items]);
    const changed = shape !== s.taskShape;
    s.taskShape = shape;
    const params = routeParams();
    if (changed && (params.get('view') === 'tasks' || params.get('user') && params.get('tab') === 'downloads')) {
      emit(s.hooks.onTasksChanged);
    }
  }

  function refreshExpiredCooldown(s, now) {
    if (s.cooldown > 0 && s.cooldown <= now && s.handledCooldown !== s.cooldown) {
      s.handledCooldown = s.cooldown;
      s.pending.add('tasks');
    }
  }

  function schedule(s) {
    clearTimeout(s.timer);
    if (s !== session || document.hidden) return;
    const now = Date.now(), cooldown = s.cooldown - now;
    const countdownTick = (s.open || s.rail) ? Math.min(...s.items.map(item => {
      const left = when(item.wait_state?.until) - now;
      if (left <= 0) return Infinity;
      const step = left > 60000 ? 60000 : 1000;
      return now + (left % step || step);
    })) : Infinity;
    const next = Math.min(s.flight ? Infinity : s.nextStats, !s.flight && hot(s, now) ? s.nextTasks : Infinity,
      cooldown > 0 ? now + (cooldown % 60000 || 60000) : Infinity,
      s.feedbackUntil > now ? s.feedbackUntil : Infinity, countdownTick);
    if (!Number.isFinite(next)) return;
    s.timer = setTimeout(() => {
      if (s !== session || document.hidden) return;
      refreshExpiredCooldown(s, Date.now());
      render(s);
      if (s.flight) schedule(s);
      else request(s);
    }, Math.max(0, next - now));
  }

  function request(s, ...keys) {
    if (!s || s !== session) return Promise.resolve();
    for (const key of keys) if (key !== s.inRequest) s.pending.add(key);
    if (document.hidden) { schedule(s); return Promise.resolve(); }
    if (s.flight) { schedule(s); return s.flight; }
    s.flight = Promise.resolve().then(async () => {
      try {
        while (s === session && !document.hidden) {
          const now = Date.now();
          if (s.nextStats <= now) {
            s.pending.add('stats');
            if (s.rail && s.nextTasks <= now) s.pending.add('tasks');
          }
          refreshExpiredCooldown(s, now);
          if (hot(s, now) && s.nextTasks <= now) s.pending.add('tasks');
          const key = s.pending.values().next().value;
          if (!key) break;
          s.pending.delete(key);
          s.inRequest = key;
          try {
            await (key === 'stats' ? readStats(s) : readTasks(s));
          } catch (error) {
            if (key === 'tasks' && s === session) s.taskError = errorText(error, '暂时无法读取下载队列');
          } finally {
            s.inRequest = null;
            if (key === 'stats') s.nextStats = Date.now() + STATS_MS;
            else s.nextTasks = Date.now() + TASKS_MS;
          }
          if (s === session) {
            render(s);
            schedule(s);
          }
        }
      } finally {
        s.flight = null;
        if (s === session) {
          render(s);
          schedule(s);
        }
      }
    });
    schedule(s);
    return s.flight;
  }

  const onRoute = () => {
    const s = session;
    if (!s) return;
    if (s.newPosts) renderReminder(s);
    const slot = document.getElementById('rail-tasks-slot');
    if (slot && slot !== s.rail?.slot) { renderRail(s); request(s,'tasks'); }
  };
  function onVisibility() {
    const s = session;
    if (!s) return;
    if (document.hidden) schedule(s);
    else request(s, 'stats', ...(s.rail || hot(s, Date.now()) ? ['tasks'] : []));
  }
  function onEscape(event) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || !session?.open || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    closeDrawer();
  }
  function onOutside(event) {
    if (session?.open && ![ui.drawer,ui.desktop,ui.toggle,ui.railMore,ui.mobileMore].some(node=>node?.contains(event.target)) &&
        !ui.reminder.contains(event.target) && !document.querySelector('dialog[open]')) closeDrawer(false);
  }

  function init(hooks) {
    if (session) return session.flight || Promise.resolve();
    ui ||= mount();
    const s = session = {
      hooks, controller: new AbortController(), pending: new Set(), rows: new Map(), mutations: new Set(), rowSerial: 0, items: [],
      cursor: null, latestCursor: null, newPosts: 0, active: 0, confirmation: 0, cooldown: 0, handledCooldown: 0,
      open: false, archiveBusy: false, nextStats: 0, nextTasks: 0, hotUntil: 0, feedbackUntil: 0,
    };
    placeDrawer();
    ui.narrow.addEventListener('change', placeDrawer);
    document.addEventListener('keydown', onEscape);
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('popstate', onRoute);
    if (typeof MutationObserver !== 'undefined') {
      const shell = document.getElementById('shell'), content = document.getElementById('content');
      s.routeObserver = new MutationObserver(onRoute);
      if (shell) s.routeObserver.observe(shell, { attributeFilter: ['class'] });
      if (content) s.routeObserver.observe(content, { childList: true });
    }
    render(s);
    return request(s, 'stats', ...(s.rail ? ['tasks'] : []));
  }

  function notifyQueued({ task, duplicate, message } = {}) {
    const s = session;
    if (!s) return Promise.resolve();
    s.hotUntil = Date.now() + TASKS_MS * 2;
    feedback(s, message || (duplicate ? '已在队列中' : ['已加入队列', author(task)].filter(Boolean).join(' ')));
    return request(s, 'tasks');
  }

  function refresh(force = false) {
    const s = session;
    if (!s) return Promise.resolve();
    return request(s, 'stats', ...(force || hot(s, Date.now()) ? ['tasks'] : []));
  }

  function openDrawer(opener) {
    const s = session;
    if (!s || s.open) return s?.flight || Promise.resolve();
    const focused = document.activeElement;
    s.opener = opener || (focused && focused !== document.body && focused !== ui.desktop ? focused : currentTrigger());
    s.hooks.onOpen?.();
    s.open = true;
    render(s);
    ui.close.focus({ preventScroll: true });
    return request(s, 'tasks');
  }

  function closeDrawer(restoreFocus = true) {
    const s = session;
    if (!s?.open) return;
    const restore = restoreFocus && ui.drawer.contains(document.activeElement);
    s.open = false;
    render(s);
    if (restore) (canFocus(s.opener) ? s.opener : currentTrigger())?.focus({ preventScroll: true });
    s.opener = null;
    schedule(s);
  }

  const toggleDrawer = () => session?.open ? closeDrawer() : openDrawer();

  function destroy() {
    const s = session;
    if (!s) return;
    session = null;
    clearTimeout(s.timer);
    s.controller.abort();
    s.routeObserver?.disconnect();
    ui.narrow.removeEventListener('change', placeDrawer);
    document.removeEventListener('keydown', onEscape);
    document.removeEventListener('pointerdown', onOutside);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('popstate', onRoute);
    ui.root.hidden = true;
    ui.drawer.hidden = true;
    ui.desktop.setAttribute('aria-expanded', 'false');
    ui.mobileMenu?.setAttribute('aria-expanded', 'false');
    ui.list.replaceChildren();
    s.rail?.root.remove();
  }

  window.xarchiveQueue = { init, notifyQueued, refresh, openDrawer, closeDrawer, toggleDrawer, destroy, taskView };
})();
