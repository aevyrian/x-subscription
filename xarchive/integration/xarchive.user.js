// ==UserScript==
// @name         拾存 · X 下载与归档
// @namespace    xarchive.personal
// @version      1.2.0
// @description  下载帖子、推送博主、订阅更新，并打开自己的归档。
// @match        https://x.com/*
// @match        https://www.x.com/*
// @match        https://twitter.com/*
// @match        https://mobile.twitter.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @connect      *
// @downloadURL  http://10.0.0.10:8787/integrations/xarchive.user.js
// @updateURL    http://10.0.0.10:8787/integrations/xarchive.user.js
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window.self) return;
  const reserved = new Set('home explore search settings i notifications messages compose intent login logout signup tos privacy jobs about download'.split(' '));
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;right:18px;bottom:24px;z-index:2147483646';
  const root = host.attachShadow({mode:'closed'});
  root.innerHTML = `
    <style>
      *{box-sizing:border-box}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #cfd9de;border-radius:10px;padding:11px 13px;background:white;color:#0f1419}button:hover{background:#f3f6f8}button:disabled{opacity:.45;cursor:default}button:focus-visible,input:focus,select:focus{outline:2px solid #1d9bf0;outline-offset:2px}section{font:13px system-ui,"Microsoft YaHei",sans-serif;width:min(300px,calc(100vw - 36px));max-height:calc(100dvh - 48px);overflow:auto;background:#fff;color:#0f1419;border:1px solid #e1e7eb;border-radius:20px;padding:18px;box-shadow:0 12px 48px #0f141920}header{display:flex;align-items:center;justify-content:space-between}h3{font-size:16px;margin:0}header button{border:0;border-radius:50%;font-size:21px;padding:0;width:30px;height:30px}p{line-height:1.7;margin:14px 0;color:#536471;overflow-wrap:anywhere}.actions{display:grid;gap:8px}.primary{background:#1d9bf0;color:white;border-color:#1d9bf0}.primary:hover{background:#1a8cd8}small{font-size:11px;color:#536471}label{display:block;margin:16px 0 12px;font-size:12px;color:#536471}input,select{width:100%;padding:10px;border:1px solid #cfd9de;border-radius:9px;background:white;color:#0f1419;margin-top:7px}#toggle{width:48px;height:48px;border-radius:50%;background:#1d9bf0;color:white;box-shadow:0 4px 20px #1d9bf038;border:0;font-size:23px}#status{min-height:20px;font-size:12px}.foot{display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid #eff3f4;padding-top:10px;margin-top:10px}.foot button{font-size:11px;border:0;background:transparent;padding:5px;color:#1d9bf0}#save{width:100%;margin-top:12px}[hidden]{display:none!important}
    </style>
    <button id="toggle" aria-label="打开拾存浮窗" aria-expanded="false" title="拾存 · X 归档">↓</button>
    <section hidden aria-label="拾存下载浮窗">
      <header><h3>拾存 · X 归档</h3><button id="close" aria-label="收起浮窗">×</button></header>
      <div id="actions-view">
        <p id="subject">打开博主主页，或将鼠标移到帖子上。</p>
        <div class="actions">
          <button id="post" class="primary">下载当前帖子</button>
          <button id="profile" title="保存此博主的全部可读取内容">添加博主订阅</button>
          <button id="archive">打开对应归档 ↗</button>
        </div>
        <label>什么时候更新 <select id="schedule" aria-label="更新频率"><option value="monthly">每月一次</option><option value="weekly">每周一次</option><option value="daily">每天一次</option><option value="once">仅下载这一次</option></select></label>
      </div>
      <form id="settings-view" hidden>
        <label>归档网站地址<input id="server" type="url" placeholder="http://10.0.0.10:8787" required></label>
        <label>网站设置中生成的连接凭据<input id="credential" type="password" autocomplete="off" placeholder="填写新凭据；留空保留当前值"></label>
        <small>浮窗仅保存连接凭据，X Cookie 在网站设置中填写。</small>
        <button id="save" class="primary" type="submit">保存连接</button>
      </form>
      <p id="status" role="status"></p>
      <div class="foot"><small id="connection">尚未连接</small><button id="settings">连接设置</button></div>
    </section>`;
  document.body.appendChild(host);
  const $ = id => root.getElementById(id);
  let base = String(GM_getValue('server','http://10.0.0.10:8787')), token = String(GM_getValue('token',''));
  let hovered = null, lastURL = location.href, timer = null, pollingGeneration = 0, busy = false;
  $('schedule').value = GM_getValue('schedule','monthly');

  function parse(path) {
    const p = path.split('/').filter(Boolean);
    if (!p.length || !/^[A-Za-z0-9_]{1,15}$/.test(p[0]) || reserved.has(p[0].toLowerCase())) return null;
    const post = p[1] === 'status' && /^\d{1,25}$/.test(p[2] || '') ? p[2] : null;
    if (p.length > 1 && !post && !['media','tweets','with_replies','highlights','articles'].includes(p[1])) return null;
    return {user:p[0].toLowerCase(), post};
  }
  function selected() {
    const current = parse(location.pathname);
    return current?.post ? current : hovered || current;
  }
  function update() {
    if (location.href !== lastURL) {lastURL = location.href; hovered = null;}
    const item = selected();
    $('subject').textContent = item ? '@' + item.user + (item.post ? ' · 当前选中帖子' : ' · 博主主页') : '打开博主主页，或将鼠标移到帖子上。';
    $('post').disabled = busy || !item?.post;
    $('profile').disabled = busy || !item?.user;
    $('profile').textContent = $('schedule').value === 'once' ? '下载博主全部内容' : '添加博主订阅';
    $('archive').disabled = !item?.user;
    $('connection').textContent = base && token ? '连接已配置' : '尚未连接';
  }
  function expand() {root.querySelector('section').hidden = false; $('toggle').hidden = true; $('toggle').setAttribute('aria-expanded','true'); update();}
  function showSettings() {
    expand(); $('actions-view').hidden = true; $('settings-view').hidden = false;
    $('server').value = base; $('credential').value = ''; $('settings').textContent = '返回操作';
  }
  function showActions() {$('actions-view').hidden = false; $('settings-view').hidden = true; $('settings').textContent = '连接设置'; update();}
  function configured() {if (base && token) return true; showSettings(); $('status').textContent = '请填写归档网站地址和连接凭据。'; return false;}

  $('toggle').onclick = expand;
  $('close').onclick = () => {root.querySelector('section').hidden = true; $('toggle').hidden = false; $('toggle').setAttribute('aria-expanded','false');};
  $('settings').onclick = () => $('settings-view').hidden ? showSettings() : showActions();
  GM_registerMenuCommand('拾存：连接设置',showSettings);
  $('settings-view').onsubmit = event => {
    event.preventDefault();
    try {
      const url = new URL($('server').value.trim());
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('请填写网站根地址，例如 http://10.0.0.10:8787');
      const value = $('credential').value.trim();
      if ((!value && (!token || url.origin !== base)) || value.length > 256) throw Error('请填写此网站生成的连接凭据。');
      base = url.origin; token = value || token;
      GM_setValue('server',base); GM_setValue('token',token); $('credential').value = '';
      showActions(); $('status').textContent = '连接设置已保存，可提交下载任务。';
    } catch(error) {$('status').textContent = error.message;}
  };

  function selectArticle(event) {
    const article = event.target.closest?.('article');
    if (!article) return;
    const links = [...article.querySelectorAll('a[href*="/status/"]')];
    const link = links.find(a => a.querySelector('time')) || links[0];
    if (!link) return;
    const url = new URL(link.href,location.href);
    if (!['x.com','twitter.com','www.x.com','mobile.twitter.com'].includes(url.hostname)) return;
    if (location.href !== lastURL) {lastURL=location.href; hovered=null;}
    hovered = parse(url.pathname); update();
  }
  document.addEventListener('pointerover',selectArticle);
  document.addEventListener('focusin',selectArticle);
  document.addEventListener('pointerdown',selectArticle);

  function request(path, method = 'GET', body) {
    return new Promise((resolve,reject) => GM_xmlhttpRequest({
      method, url:base + '/api/v1' + path, anonymous:true,
      headers:{Authorization:'Bearer ' + token, ...(body ? {'Content-Type':'application/json'} : {})},
      data:body ? JSON.stringify(body) : undefined, timeout:15000,
      onload:response => {
        let data;
        try {data=JSON.parse(response.responseText);} catch {reject(Error('服务响应异常，请检查网站地址。'));return;}
        if (response.status === 401) reject(Error('连接凭据无效或已撤销，请重新填写。'));
        else if (response.status < 200 || response.status >= 300) reject(Error(data.error || '请求失败，请打开网站查看。'));
        else resolve(data);
      },
      onerror:() => reject(Error('无法连接，请检查网站地址与 ScriptCat 站点访问权限。')),
      ontimeout:() => reject(Error('请求超时，请先在网站检查任务是否已接收。')),
    }));
  }
  function poll(identifier) {
    clearTimeout(timer);
    const generation = ++pollingGeneration;
    let checks = 0;
    const check = async () => {
      if (generation !== pollingGeneration) return;
      try {
        const {task} = await request('/tasks/' + encodeURIComponent(identifier));
        if (generation !== pollingGeneration) return;
        const names = {queued:'排队中',running:'正在下载，已保存 ' + task.progress + ' 份媒体',retry:'等待自动重试：' + (task.error || ''),failed:'下载失败：' + (task.error || '请在网站查看'),cancelled:'任务已取消',succeeded:'已完成，新增 ' + task.new_posts + ' 篇帖子 / ' + task.new_media + ' 份媒体'};
        $('status').textContent = names[task.status] || task.status;
        if (['succeeded','failed','cancelled'].includes(task.status)) return;
        if (++checks >= 200) {$('status').textContent = '任务仍在处理中，请打开网站查看后续状态。';return;}
        timer = setTimeout(check,3000);
      } catch(error) {$('status').textContent = error.message;}
    };
    timer = setTimeout(check,1500);
  }
  async function submit(mode, post = false) {
    if (!configured() || busy) return;
    update(); const item = selected();
    if (!item?.user || (post && !item.post)) return;
    const schedule = $('schedule').value;
    busy=true; update(); $('status').textContent='正在提交…';
    ++pollingGeneration; clearTimeout(timer);
    try {
      GM_setValue('schedule',schedule);
      const url='https://x.com/'+item.user+(post?'/status/'+item.post:'/timeline');
      const data=await request('/tasks','POST',{url,mode,schedule:post?'once':schedule});
      $('status').textContent=data.duplicate?'该对象已有活动任务，未重复创建。':'已接收，已加入下载队列。';
      if(data.task)poll(data.task.id);
    } catch(error) {$('status').textContent=error.message;}
    finally {busy=false;update();}
  }
  $('post').onclick=()=>submit('download',true);
  $('profile').onclick=()=>submit('subscribe');
  $('schedule').onchange=update;
  $('archive').onclick=()=>{if(!configured())return;update();const item=selected();if(item)GM_openInTab(base+'/?'+(item.post?'post='+encodeURIComponent(item.post):'user='+encodeURIComponent(item.user)),{active:true});};
  update(); const observer=setInterval(update,1000);
  window.addEventListener('pagehide',()=>{clearInterval(observer);clearTimeout(timer);++pollingGeneration;});
})();
