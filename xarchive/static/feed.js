'use strict';

function mediaHTML(media, index, eager = false){
  if(media.kind === 'video'){
    return `<video src="${esc(media.url)}" controls preload="metadata" loading="lazy" playsinline aria-label="归档视频 ${index + 1}"></video>`;
  }
  return `<img src="${esc(media.url)}" alt="归档图片 ${index + 1}" loading="${eager ? 'eager' : 'lazy'}" decoding="async">`;
}

function postGallery(post, expanded, eager){
  const count = post.media.length;
  if(!count) return '';
  const items = expanded ? post.media : post.media.slice(0, 4);
  const tiles = items.map((media, index) => {
    const extra = count - items.length;
    const overflow = extra > 0 && index === items.length - 1;
    const attributes = `data-action="detail" data-id="${esc(post.id)}" data-index="${index}"`;
    const content = mediaHTML(media, index, eager && index === 0);
    if(media.kind === 'video'){
      return `<div class="feed-tile feed-video">${content}
        <button class="feed-expand" ${attributes} aria-label="放大查看视频 ${index + 1}">${icon('expand')}${overflow ? `<span>+${extra}</span>` : ''}</button></div>`;
    }
    return `<button class="feed-tile feed-image" ${attributes} aria-label="查看图片 ${index + 1}，共 ${count} 份媒体">
      ${content}${overflow ? `<span class="feed-overflow">+${extra}</span>` : ''}</button>`;
  }).join('');
  return `<div class="feed-gallery layout-${Math.min(items.length, 4)}">${tiles}</div>`;
}

function tagsHTML(post){
  if(!post.tags) return '';
  return `<div class="feed-tags">${post.tags.split(',').filter(Boolean).map(tag =>
    `<button data-action="tag" data-tag="${esc(tag)}">#${esc(tag)}</button>`).join('')}</div>`;
}

function bookmarkLabel(saved){
  return `${icon('bookmark')}<span>${saved ? '已收藏' : '收藏'}</span>`;
}

function postCard(post, expanded = false, eager = false){
  const id = esc(post.id), user = esc(post.user), name = esc(post.display_name || post.user);
  const stamp = date(post.posted_at || post.added);
  const detailUrl = `/?post=${encodeURIComponent(post.id)}`;
  const details = expanded ? `<dl class="feed-archive-facts">
    <div><dt>帖子 ID</dt><dd>${id}</dd></div>
    <div><dt>归档媒体</dt><dd>${post.media.length} 份</dd></div>
    ${post.added ? `<div><dt>收录时间</dt><dd>${esc(new Date(post.added * 1000).toLocaleString('zh-CN', {hour12:false}))}</dd></div>` : ''}
  </dl>` : '';
  return `<article class="feed-entry${expanded ? ' is-detail' : ''}" aria-label="${name} 的帖子">
    <header class="feed-byline">
      <button class="feed-avatar" data-action="feed-author" data-user="${user}" aria-label="浏览 ${name} 的归档">${avatar(post.user,post.display_name)}</button>
      <div class="feed-person"><button class="feed-name" data-action="feed-author" data-user="${user}">${name}</button>
        <div class="feed-caption"><span>@${user}</span><span class="feed-date">${esc(stamp)}</span></div>
      </div>
      ${xLink(post.user, post.id)}
    </header>
    ${post.content ? `<p class="feed-copy">${esc(post.content)}</p>` : ''}
    ${postGallery(post, expanded, eager)}${tagsHTML(post)}
    ${post.note ? `<p class="feed-note"><strong>备注</strong>${esc(post.note)}</p>` : ''}
    ${details}
    <footer class="feed-actions">
      <button data-action="favorite" data-id="${id}" aria-label="${post.favorite ? '取消收藏' : '收藏帖子'}" aria-pressed="${Boolean(post.favorite)}">${bookmarkLabel(post.favorite)}</button>
      <button data-action="edit-post" data-id="${id}" aria-label="编辑标签和备注">${icon('edit')}<span>备注</span></button>
      <button data-action="share" data-id="${id}" aria-label="分享帖子或保存原文件">${icon('share')}<span>分享</span></button>
      ${expanded ? '' : `<a class="feed-details-link" href="${detailUrl}" data-post-link="${id}">详情 ${icon('chevron')}</a>`}
    </footer></article>`;
}

function searchBloggerCard(blogger){
  const user = esc(blogger.user);
  const schedule = blogger.schedule === 'daily' ? '每天（旧计划）' : cadence[blogger.schedule] || '未设计划';
  const next = !blogger.schedule ? '未设计划' : blogger.schedule === 'once' ? '不自动更新' : !blogger.enabled ? '已暂停' : date(blogger.next_run);
  const active = blogger.active_task;
  return `<article class="feed-person-result">
    <header class="feed-byline"><button class="feed-avatar" data-action="user" data-user="${user}" aria-label="浏览 @${user} 的归档">${avatar(blogger.user,blogger.display_name)}</button>
      <div class="feed-person"><button class="feed-name" data-action="user" data-user="${user}">${esc(blogger.display_name || blogger.user)}</button><span class="feed-caption">@${user}</span></div>
      ${xLink(blogger.user)}</header>
    <p class="feed-counts">${Number(blogger.post_count) || 0} 篇归档 · ${Number(blogger.media_count) || 0} 份媒体 · <span data-author-favorites="${user}">${Number(blogger.favorite_count) || 0}</span> 篇书签</p>
    <div class="feed-result-actions">
      <button data-action="user" data-user="${user}">归档</button><button data-action="user-favorites" data-user="${user}">书签</button>
      <button data-action="plan-user" data-user="${user}">计划</button><button data-action="user-tasks" data-user="${user}">任务</button>
      <button class="feed-update" data-action="download-user" data-user="${user}">${icon('refresh')}立即更新</button>
    </div>
    <details class="feed-subscription-details"><summary>更新记录与计划</summary>
      <dl class="feed-archive-facts"><div><dt>更新频率</dt><dd>${esc(schedule)}</dd></div><div><dt>最近成功更新</dt><dd>${blogger.last_success_at ? esc(date(blogger.last_success_at)) : '暂无记录'}</dd></div>
      <div><dt>下次计划</dt><dd>${esc(next)}</dd></div><div><dt>内容收录到</dt><dd>${blogger.last_post_at ? esc(date(blogger.last_post_at)) : '暂无记录'}</dd></div></dl>
      ${active ? `<p class="feed-note"><strong>当前任务</strong>${esc(statuses[active.status] || active.status)}${active.error ? ' · ' + esc(active.error) : ''}</p>` : ''}
      ${blogger.note ? `<p class="feed-note"><strong>博主备注</strong>${esc(blogger.note)}</p>` : ''}
    </details>
  </article>`;
}

async function renderArchive(sequence = renderSequence, signal){
  const params = new URLSearchParams({...state, favorite:state.view === 'favorites', limit:30, seed:feedSeed, snapshot:feedSnapshot});
  params.delete('view');
  params.delete('section');
  const data = await api('/posts?' + params, 'GET', undefined, signal);
  if(sequence !== renderSequence) return '';
  feedSnapshot = data.snapshot;
  posts = new Map(data.items.map(post => [String(post.id), post]));
  total = data.total;
  const authors = data.bloggers || [];
  rows = new Map(authors.map(blogger => [blogger.user, blogger]));
  let matches = '';
  if(authors.length){
    const count = data.blogger_total ?? authors.length;
    matches = `<section class="feed-matches" aria-label="匹配博主"><h2>匹配博主 <span>${count} 位</span></h2>
      ${searchBloggerCard(authors[0])}
      ${authors.length > 1 ? `<details class="feed-more-authors"><summary>查看更多博主（${authors.length - 1} 位）</summary>${authors.slice(1).map(searchBloggerCard).join('')}</details>` : ''}
      ${count > authors.length ? `<p class="feed-counts">显示前 ${authors.length} 位，请缩小搜索范围以查看其他博主。</p>` : ''}
    </section>`;
  }
  if(!data.items.length){
    if(matches) return matches + '<p class="section-note">没有匹配的已归档帖子。</p>';
    const filtered = state.q || state.user || state.tag || state.post || state.kind;
    if(filtered) return empty('没有匹配的帖子','可以更换关键词或清除筛选，再查看归档。');
    if(state.view === 'favorites') return empty('还没有书签','浏览帖子时点击「收藏」，即可在这里找到。');
    return empty('归档中还没有帖子','添加 X 帖子链接或博主账号，已保存的内容会出现在这里。',true);
  }
  const expanded = !!state.post;
  if(expanded) $('page-title').textContent = '帖子详情';
  const entries = data.items.map((post, index) => postCard(post, expanded, index === 0)).join('');
  return matches + `<div class="feed-list">${entries}</div>`;
}

function showDetail(id,index=0){
  const post=posts.get(id);
  if(!post?.media.length)return;
  document.querySelectorAll('.feed-video video').forEach(video=>video.pause());
  openMedia(post.media,index);
}

async function showShare(id){
  const p=posts.get(id);if(!p)return;
  const share=await api('/posts/'+id+'/share');
  $('share-content').innerHTML=`<p class="muted">${esc(p.display_name||p.user)} 的帖子</p><button class="share-option" data-action="share-archive" data-id="${id}" ${!share.enabled?'disabled':''}>${icon('external')}<span>${share.active?'复制外网分享链接':'分享本站帖子'}<small>生成独立页面，接收方无需登录</small></span></button><button class="share-option" data-action="share-original" data-id="${id}">${icon('external')}<span>复制 X 原帖链接</span></button>${share.active?`<label class="share-link-label">外网分享链接<input id="public-share-link" readonly value="${esc(share.url)}" aria-label="外网分享链接"></label><button class="text-button danger" data-action="stop-sharing" data-id="${id}">停止本站分享</button>`:!share.enabled?'<p class="muted small">外网分享入口尚未连接。</p>':''}${p.media.length?`<div class="share-files"><h3>保存媒体文件</h3><p class="muted small">下载原文件后可发送到其他应用。</p>${p.media.map((m,i)=>`<a class="share-file" href="${esc(m.url)}?download=true" download>${icon('download')}${m.kind==='video'?'视频':'图片'} ${i+1}</a>`).join('')}</div>`:''}`;
  if(!$('share-dialog').open)$('share-dialog').showModal();
  if($('public-share-link'))$('public-share-link').onclick=event=>event.target.select();
}
