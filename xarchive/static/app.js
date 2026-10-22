'use strict';
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const labels = {archive:'全部归档',favorites:'我的收藏',bloggers:'博主',subscriptions:'订阅',tasks:'下载任务',settings:'设置与连接'};
const statuses = {queued:'排队中',running:'下载中',retry:'等待重试',succeeded:'已完成',failed:'失败',cancelled:'已取消'};
let state = {}, settings = {}, posts = new Map(), rows = new Map(), editSave, setupRequired = false, toastTimer, renderSequence = 0, taskTotal = 0;
const date = value => value ? new Date(typeof value === 'number' ? value * 1000 : value.replace(' ', 'T')).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—';
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4500); }
async function api(path, method = 'GET', body) {
  const response = await fetch('/api/v1' + path, {method, credentials:'same-origin', headers: body === undefined ? {} : {'Content-Type':'application/json'}, body:body === undefined ? undefined : JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) { if (response.status === 401 && !path.startsWith('/auth')) showAuth(false); throw Error(data.error || '请求未成功'); }
  return data;
}
function handleError(error) { toast(error.message || '暂时无法连接服务'); }
function empty(title, text, add = false) { return `<div class="empty"><div class="empty-icon">▧</div><h2>${esc(title)}</h2><p>${esc(text)}</p>${add ? '<button class="primary" data-action="add">＋ 添加第一份内容</button>' : ''}</div>`; }
function showAuth(setup) {
  setupRequired = setup;
  $('shell').hidden = true; $('auth-screen').hidden = false;
  $('auth-title').textContent = setup ? '建立你的私人仓库' : '欢迎回来';
  $('auth-description').textContent = setup ? '先设置网站密码，随后在设置中填写 X Cookie。' : '登录你的私人 X 归档。';
  $('auth-submit').textContent = setup ? '设置密码并进入' : '登录';
  $('password').autocomplete = setup ? 'new-password' : 'current-password';
}
async function enter() {
  $('auth-screen').hidden = true; $('shell').hidden = false; $('password').value = '';
  settings = await api('/settings');
  await route(); await overview();
}
async function overview() {
  const data = await api('/stats');
  $('overview').textContent = `${data.posts} 篇帖子 · ${data.media} 份媒体 · ${data.bloggers} 位博主`;
  $('queue-badge').textContent = data.active_tasks; $('queue-badge').hidden = !data.active_tasks;
}
function readRoute() {
  const p = new URLSearchParams(location.search), view = p.get('view') || 'archive';
  return {view:labels[view] ? view : 'archive', user:p.get('user') || '',post:p.get('post') || '',q:p.get('q') || '',tag:p.get('tag') || '',kind:p.get('kind') || '',offset:Math.max(0,Number(p.get('offset')) || 0)};
}
function navigate(view, filters = {}) {
  const params = new URLSearchParams(); if (view !== 'archive') params.set('view',view);
  for (const [key,value] of Object.entries(filters)) if (value) params.set(key,String(value));
  history.pushState(null,'','/' + (params.size ? '?' + params : '')); route().catch(handleError);
}
function archiveFilters() { return {q:$('search').value.trim(),kind:$('media-kind').value,user:state.user,post:state.post,tag:state.tag}; }
async function route() {
  state = readRoute(); const sequence = ++renderSequence;
  const archive = ['archive','favorites'].includes(state.view);
  $('page-title').textContent = labels[state.view];
  $('breadcrumb').textContent = archive ? 'LIBRARY / ' + (state.view === 'favorites' ? 'FAVORITES' : 'ALL POSTS') : 'WORKSPACE / ' + state.view.toUpperCase();
  document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active',b.dataset.nav === state.view));
  $('archive-filters').hidden = !archive; $('pagination').hidden = true; $('filter-context').hidden = true;
  if (archive) { $('search').value = state.q; $('media-kind').value = state.kind; }
  const clear = state.user || state.post || state.tag || state.kind || state.q;
  $('clear-filters').hidden = !clear;
  if (archive && clear) { $('filter-context').hidden = false; $('filter-context').textContent = [state.user && '@' + state.user,state.post && '帖子 ' + state.post,state.tag && '#' + state.tag].filter(Boolean).join(' · ') || '已应用筛选'; }
  let html;
  if (archive) html = await renderArchive();
  else if (state.view === 'tasks') html = await renderTasks();
  else if (state.view === 'bloggers') html = await renderBloggers();
  else if (state.view === 'subscriptions') html = await renderSubscriptions();
  else html = await renderSettings();
  if (sequence !== renderSequence) return;
  $('content').innerHTML = html;
  if (archive) { pagination(taskTotal,30); }
  if (state.view === 'tasks') pagination(taskTotal,50);
  if (state.view === 'settings') bindSettings();
}
function pagination(total, size) {
  $('pagination').hidden = total <= size && !state.offset;
  $('previous').disabled = !state.offset; $('next').disabled = state.offset + size >= total;
  $('page-number').textContent = `第 ${Math.floor(state.offset / size) + 1} 页`;
}
function mediaHTML(item, preview = false) {
  return item.kind === 'video' ? `<video src="${esc(item.url)}" controls preload="metadata" playsinline aria-label="归档视频"></video>` : `<img src="${esc(item.url)}" alt="归档图片" loading="lazy" ${preview ? '' : 'decoding="async"'}>`;
}
function tagsHTML(post) { return post.tags ? `<div class="tag-list">${post.tags.split(',').filter(Boolean).map(t=>`<button class="tag" data-action="tag" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}</div>` : ''; }
async function renderArchive() {
  const p = new URLSearchParams({...state, favorite:state.view === 'favorites', limit:30}); p.delete('view');
  const data = await api('/posts?' + p); posts = new Map(data.items.map(p=>[p.id,p])); taskTotal = data.total;
  if (!data.items.length) return empty(state.view === 'favorites' ? '把喜欢的内容留下来' : '这里还没有归档', state.q || state.user || state.tag || state.post ? '没有找到符合条件的内容，可以清除筛选后再试。' : '从一条帖子或一位喜欢的博主开始。',true);
  return `<div class="gallery">${data.items.map(p=>`<article class="post-card"><div class="preview${p.media.length ? '' : ' text-preview'}">${p.media.length ? mediaHTML(p.media[0],true) + (p.media.length>1 ? `<span class="media-count">${p.media.length} 份媒体</span>` : '') : '“'}</div><div class="post-body"><div class="post-author"><span class="avatar">${esc(p.user[0].toUpperCase())}</span><div><button class="quiet author-name" data-action="user" data-user="${esc(p.user)}">${esc(p.display_name || p.user)}</button><span class="author-meta">@${esc(p.user)} · ${esc(date(p.posted_at || p.added))}</span></div><button class="favorite ${p.favorite ? 'selected' : ''}" data-action="favorite" data-id="${p.id}" aria-label="${p.favorite ? '取消收藏' : '收藏'}" aria-pressed="${!!p.favorite}">${p.favorite ? '♥' : '♡'}</button></div><p class="post-text">${esc(p.content || '这条帖子没有正文。')}</p>${tagsHTML(p)}<div class="post-footer"><button class="quiet" data-action="detail" data-id="${p.id}">查看与整理 ↗</button><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">原帖 ↗</a></div></div></article>`).join('')}</div>`;
}
async function renderTasks() {
  const data = await api('/tasks?limit=51&offset=' + state.offset); taskTotal = state.offset + data.items.length;
  rows = new Map(data.items.map(r=>[r.id,r]));
  if (!data.items.length) return empty('队列很安静','从网站或 X 页面的浮窗添加下载任务。',true);
  return `<p class="section-note">任务依次执行；失败最多尝试 3 次，间隔 30 / 60 秒。重启会恢复未完成任务。下载中显示实际已保存文件数。</p><div class="table-wrap"><table><thead><tr><th>下载对象</th><th>状态</th><th>本次新增</th><th>提交时间</th><th>操作</th></tr></thead><tbody>${data.items.slice(0,50).map(r=>`<tr><td><strong>@${esc(r.user)}</strong><div class="muted">${r.post_id ? '单帖 · ' + esc(r.post_id) : '最近 ' + r.limit_count + ' 条帖子'} · ${r.source === 'subscription' ? '订阅' : r.source.startsWith('scriptcat:') ? '浮窗' : '网站'}</div></td><td><span class="badge ${r.status}">${statuses[r.status] || esc(r.status)}</span><div class="muted">第 ${r.attempts} / ${r.max_attempts} 次${r.status === 'running' ? ' · 已保存 ' + r.progress + ' 份媒体' : r.status === 'retry' ? ' · ' + date(r.next_run) + ' 重试' : ''}</div>${r.error ? `<div class="error small">${esc(r.error)}</div>` : ''}</td><td>${r.new_posts} 篇帖子<br><span class="muted">${r.new_media} 份媒体</span></td><td>${date(r.created)}<div class="muted">${r.finished ? '结束 ' + date(r.finished) : ''}</div></td><td><div class="actions">${['queued','running','retry'].includes(r.status) ? `<button data-action="cancel" data-id="${r.id}">取消</button>` : ['failed','cancelled'].includes(r.status) ? `<button data-action="retry" data-id="${r.id}">重试</button>` : ''}<button data-action="user" data-user="${esc(r.user)}">归档</button></div></td></tr>`).join('')}</tbody></table></div>`;
}
async function renderBloggers() {
  const data = await api('/bloggers'); rows = new Map(data.items.map(r=>[r.user,r]));
  if (!data.items.length) return empty('关注值得保存的人','添加博主，随时下载或订阅他的内容。',true);
  return `<div class="blogger-list">${data.items.map(r=>`<article class="blogger"><span class="avatar">${esc(r.user[0].toUpperCase())}</span><div class="blogger-info"><h3>${esc(r.display_name || '@'+r.user)} ${r.subscribed ? '<span class="badge">订阅中</span>' : ''}</h3><p>@${esc(r.user)} · ${r.post_count} 篇归档${r.note ? '\n'+esc(r.note) : ''}</p></div><div class="actions"><button data-action="user" data-user="${esc(r.user)}">打开归档</button><button data-action="download-user" data-user="${esc(r.user)}">下载</button><button data-action="subscribe-user" data-user="${esc(r.user)}">订阅</button><button class="quiet" data-action="edit-blogger" data-user="${esc(r.user)}">编辑</button></div></article>`).join('')}</div>`;
}
async function renderSubscriptions() {
  const data = await api('/subscriptions'); rows = new Map(data.items.map(r=>[r.user,r]));
  if (!data.items.length) return empty('让仓库慢慢生长','订阅博主后，服务会定期检查最近的帖子，自动跳过已有媒体。',true);
  return `<p class="section-note">每轮检查最近指定数量的帖子；高频发帖账号可增加数量或缩短间隔。暂停、移除订阅会保留归档和已提交任务。</p><div class="table-wrap"><table><thead><tr><th>博主</th><th>更新计划</th><th>下一次检查</th><th>操作</th></tr></thead><tbody>${data.items.map(r=>`<tr><td><strong>@${esc(r.user)}</strong><div class="muted">${r.enabled ? '订阅中' : '已暂停'}</div></td><td>每 ${r.interval_minutes} 分钟<div class="muted">最近 ${r.limit_count} 条帖子</div></td><td>${r.enabled ? date(r.next_run) : '—'}</td><td><div class="actions"><button data-action="toggle-sub" data-user="${esc(r.user)}">${r.enabled ? '暂停' : '恢复'}</button><button data-action="edit-sub" data-user="${esc(r.user)}">编辑</button><button data-action="download-user" data-user="${esc(r.user)}">立即下载</button><button class="quiet danger" data-action="delete-sub" data-user="${esc(r.user)}">移除</button></div></td></tr>`).join('')}</tbody></table></div>`;
}
async function renderSettings() {
  settings = await api('/settings'); const clients = await api('/clients');
  return `<div class="settings-grid"><section class="panel"><h2>下载设置</h2><p class="muted">Cookie 只在服务端保存。${settings.cookie_configured ? '已有 Cookie，留空会保留当前值。' : '尚未填写 Cookie，请先连接 X 登录状态。'}</p><form id="settings-form"><label>X Cookie<textarea id="cookies" autocomplete="off" spellcheck="false" placeholder="粘贴 Cookie 请求头或 Netscape cookies.txt 的完整内容"></textarea></label><label class="check-label"><input id="clear-cookies" type="checkbox">清除已保存的 Cookie</label><div class="form-row"><label>默认帖子数<input id="default-limit" type="number" min="1" max="10000" value="${settings.default_limit}" required></label><label>默认间隔（分钟）<input id="default-interval" type="number" min="15" max="43200" value="${settings.default_interval}" required></label><label>任务时限（分钟）<input id="timeout" type="number" min="1" max="1440" value="${settings.timeout_minutes}" required></label></div><button class="primary" type="submit">保存设置</button></form><div class="connection"><p class="muted">下载引擎：gallery-dl ${esc(settings.engine_version)}<br>配置、数据库和媒体均保存在数据目录中：</p><div class="data-path">${esc(settings.data_dir)}</div></div></section><div><section class="panel"><h2>连接 ScriptCat 浮窗</h2><p class="muted">在 ScriptCat 中安装脚本，填写本站地址和独立连接凭据。浮窗可以提交下载、添加博主与订阅、查询任务状态。</p><a href="/integrations/xarchive.user.js" target="_blank" rel="noopener">安装 / 查看浮窗脚本 ↗</a><div class="connection"><form id="client-form"><label>连接名称<input id="client-name" maxlength="60" placeholder="例如：桌面 ScriptCat" required></label><button type="submit">生成连接凭据</button></form><div id="new-token" hidden><p class="muted">仅显示这一次，请复制到浮窗设置。</p><div class="credentials"><input id="token-value" type="password" readonly aria-label="新连接凭据"><button id="copy-token" type="button">复制</button></div></div><div id="clients-list">${clients.items.map(c=>`<div class="client-row"><span>${esc(c.name)}<small class="muted"> · ${date(c.created)}</small></span><button class="danger" data-action="revoke-client" data-id="${c.id}">撤销</button></div>`).join('') || '<p class="muted">暂无连接。</p>'}</div></div></section><section class="panel"><h2>关于仓库</h2><p class="muted">收藏、标签与备注写入数据库，媒体文件保持原位。停止服务后备份整个 data 目录即可同时保留归档、订阅、下载历史和设置。</p><p class="muted">数据目录中包含登录信息，请仅放在自己可访问的存储中。</p></section></div></div>`;
}
function bindSettings() {
  $('settings-form').onsubmit = async event => { event.preventDefault(); const button = event.submitter; button.disabled = true; try { await api('/settings','PUT',{cookies:$('cookies').value || null,clear_cookies:$('clear-cookies').checked,default_limit:Number($('default-limit').value),default_interval:Number($('default-interval').value),timeout_minutes:Number($('timeout').value)}); $('cookies').value=''; toast('设置已保存'); await route(); } catch(error) {handleError(error);} finally {button.disabled=false;} };
  $('client-form').onsubmit = async event => { event.preventDefault(); const button=event.submitter; button.disabled=true; try { const data=await api('/clients','POST',{name:$('client-name').value.trim()}); await route(); $('new-token').hidden=false; $('token-value').value=data.token; } catch(error) {handleError(error);} finally {button.disabled=false;} };
  $('copy-token').onclick = async () => { try {await navigator.clipboard.writeText($('token-value').value);toast('连接凭据已复制');} catch {$('token-value').focus();$('token-value').select();toast('请按 Ctrl+C 复制连接凭据');} };
}
function showDetail(id) {
  const p = posts.get(id); if (!p) return;
  $('detail-content').innerHTML=`<div class="dialog-heading"><div><h2>${esc(p.display_name || p.user)}</h2><span class="muted small">@${esc(p.user)} · ${esc(date(p.posted_at || p.added))}</span></div><button class="quiet" data-close="detail-dialog" aria-label="关闭">×</button></div><div class="detail-media">${p.media.map(m=>mediaHTML(m)).join('')}</div><p class="detail-text">${esc(p.content)}</p>${tagsHTML(p)}<p class="detail-note">${esc(p.note)}</p><div class="detail-actions"><button data-action="edit-post" data-id="${p.id}">编辑标签与备注</button><button data-action="favorite" data-id="${p.id}">${p.favorite ? '取消收藏' : '收藏'}</button><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">打开原帖 ↗</a></div>`;
  if (!$('detail-dialog').open) $('detail-dialog').showModal();
}
function showEdit(title, fields, save) { $('detail-dialog').close(); $('edit-title').textContent=title; $('edit-fields').innerHTML=fields; editSave=save; $('edit-dialog').showModal(); }
function showAdd() { $('intake-limit').value=settings.default_limit || 100; $('intake-interval').value=settings.default_interval || 360; $('add-dialog').showModal(); }
async function action(button) {
  const {action:a,id,user,tag}=button.dataset;
  if (a==='add') return showAdd();
  if (a==='user') { $('detail-dialog').close();return navigate('archive',{user}); }
  if (a==='tag') { $('detail-dialog').close();return navigate('archive',{tag}); }
  if (a==='detail') return showDetail(id);
  if (a==='favorite') {const post=posts.get(id);const detailOpen=$('detail-dialog').open;await api('/posts/'+id,'PATCH',{favorite:!post.favorite});await route();if(detailOpen){if(posts.has(id))showDetail(id);else $('detail-dialog').close();}return;}
  if (a==='cancel'||a==='retry') {await api('/tasks/'+id+'/'+a,'POST');await route();await overview();return;}
  if (a==='download-user'||a==='subscribe-user') {const sub=state.view==='subscriptions'?rows.get(user):null;await api('/tasks','POST',{url:'@'+user,mode:a==='download-user'?'download':'subscribe',limit:sub?.limit_count||settings.default_limit,interval_minutes:sub?.interval_minutes||settings.default_interval});toast(a==='download-user'?'已加入下载队列':'已添加订阅，并提交首次下载');await overview();if(state.view!=='subscriptions')await route();return;}
  if (a==='toggle-sub') {const sub=rows.get(user);await api('/subscriptions/'+user,'PATCH',{enabled:!sub.enabled,interval_minutes:sub.interval_minutes,limit:sub.limit_count});return route();}
  if (a==='delete-sub') {if(confirm('移除 @'+user+' 的订阅？归档和已提交任务会保留。')){await api('/subscriptions/'+user,'DELETE');await route();}return;}
  if (a==='revoke-client') {if(confirm('撤销这个浮窗的连接凭据？')){await api('/clients/'+id,'DELETE');await route();}return;}
  if (a==='edit-post') {const p=posts.get(id);showEdit('整理这篇帖子',`<label>标签（用逗号分隔）<input id="edit-tags" maxlength="500" value="${esc(p.tags)}"></label><label>备注<textarea id="edit-note" maxlength="4000">${esc(p.note)}</textarea></label>`,()=>api('/posts/'+id,'PATCH',{tags:$('edit-tags').value,note:$('edit-note').value}));return;}
  if (a==='edit-blogger') {const b=rows.get(user);showEdit('编辑 @'+user,`<label>显示名称<input id="edit-name" maxlength="100" value="${esc(b.display_name)}"></label><label>备注<textarea id="edit-note" maxlength="2000">${esc(b.note)}</textarea></label>`,()=>api('/bloggers/'+user,'PATCH',{display_name:$('edit-name').value,note:$('edit-note').value}));return;}
  if (a==='edit-sub') {const s=rows.get(user);showEdit('订阅 @'+user,`<label>更新间隔（分钟）<input id="edit-interval" type="number" min="15" max="43200" value="${s.interval_minutes}" required></label><label>最近帖子数量<input id="edit-limit" type="number" min="1" max="10000" value="${s.limit_count}" required></label>`,()=>api('/subscriptions/'+user,'PATCH',{enabled:!!s.enabled,interval_minutes:Number($('edit-interval').value),limit:Number($('edit-limit').value)}));}
}
document.addEventListener('click',async event=>{const nav=event.target.closest('[data-nav]'), close=event.target.closest('[data-close]'),button=event.target.closest('[data-action]');if(nav)return navigate(nav.dataset.nav);if(close){$(close.dataset.close).close();return;}if(!button)return;button.disabled=true;try{await action(button);}catch(error){handleError(error);}finally{button.disabled=false;}});
$('auth-form').onsubmit=async event=>{event.preventDefault();$('auth-submit').disabled=true;$('auth-error').textContent='';try{await api('/auth/'+(setupRequired?'setup':'login'),'POST',{password:$('password').value});await enter();}catch(error){$('auth-error').textContent=error.message;}finally{$('auth-submit').disabled=false;}};
$('intake-form').onsubmit=async event=>{event.preventDefault();const button=event.submitter;button.disabled=true;try{const data=await api('/tasks','POST',{url:$('intake-url').value,mode:$('intake-mode').value,limit:Number($('intake-limit').value),interval_minutes:Number($('intake-interval').value)});$('add-dialog').close();toast(data.duplicate?'该对象已有活动任务':'已添加到仓库');navigate($('intake-mode').value==='blogger'?'bloggers':'tasks');await overview();}catch(error){handleError(error);}finally{button.disabled=false;}};
$('intake-mode').onchange=()=>{$('intake-interval-label').hidden=$('intake-mode').value!=='subscribe';};
$('edit-form').onsubmit=async event=>{event.preventDefault();const button=event.submitter;button.disabled=true;try{await editSave();$('edit-dialog').close();toast('已保存');await route();}catch(error){handleError(error);}finally{button.disabled=false;}};
$('search-form').onsubmit=event=>{event.preventDefault();navigate(state.view,archiveFilters());};
$('media-kind').onchange=()=>navigate(state.view,archiveFilters());
$('clear-filters').onclick=()=>navigate(state.view);
$('add-task').onclick=showAdd;
$('refresh').onclick=()=>Promise.all([route(),overview()]).catch(handleError);
$('logout').onclick=async()=>{try{await api('/auth/logout','POST');showAuth(false);}catch(error){handleError(error);}};
$('previous').onclick=()=>navigate(state.view,{...archiveFilters(),offset:Math.max(0,state.offset-(state.view==='tasks'?50:30))});
$('next').onclick=()=>navigate(state.view,{...archiveFilters(),offset:state.offset+(state.view==='tasks'?50:30)});
window.addEventListener('popstate',()=>route().catch(handleError));
$('detail-dialog').addEventListener('close',()=>{$('detail-content').querySelectorAll('video').forEach(video=>video.pause());});
setInterval(async()=>{if($('shell').hidden||document.hidden)return;try{await overview();if(state.view==='tasks'&&!document.querySelector('dialog[open]'))await route();}catch{}},5000);
(async()=>{try{const auth=await api('/auth');if(auth.logged_in)await enter();else showAuth(auth.setup_required);}catch(error){showAuth(false);$('auth-error').textContent=error.message;}})();
