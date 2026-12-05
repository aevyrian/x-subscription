'use strict';

function mediaDimensions(media){
  const {width,height}=media;
  return Number.isSafeInteger(width)&&width>0&&Number.isSafeInteger(height)&&height>0
    ? ` width="${width}" height="${height}"` : '';
}

function mediaHTML(media, index, eager = false){
  const dimensions=mediaDimensions(media);
  if(media.kind === 'video'){
    // A failed native poster leaves the original video and its playback controls available.
    const poster=media.poster_url?` poster="${esc(media.poster_url)}"`:'';
    return `<video src="${esc(media.url)}"${poster}${dimensions} controls preload="metadata" loading="lazy" playsinline controlslist="nodownload" aria-label="归档视频 ${index + 1}"></video>`;
  }
  return feedImageHTML(media,dimensions,`归档图片 ${index + 1}`,eager);
}

function feedImageHTML(media,dimensions,alt,eager){
  const {thumb_url,url}=media;
  const fallback=thumb_url&&url&&thumb_url!==url?` data-thumb-fallback="${esc(url)}"`:'';
  return `<img src="${esc(thumb_url||url)}"${dimensions}${fallback} alt="${esc(alt)}" loading="${eager?'eager':'lazy'}" decoding="async">`;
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
    `<button data-action="tag" data-tag="${esc(tag)}" aria-label="筛选私人标签 #${esc(tag)}" title="筛选私人标签">#${esc(tag)}</button>`).join('')}</div>`;
}

function bookmarkLabel(saved){
  return `${icon('bookmark')}<span>${saved ? '已收藏' : '收藏'}</span>`;
}

function postCopy(value){
  value=String(value??'');
  const pattern=/https:\/\/[^\s<>"']+|(?<![\p{L}\p{N}_@])@[A-Za-z0-9_]{1,15}(?![\p{L}\p{N}_])|#[\p{L}\p{M}\p{N}_]+/gu;
  let html='', end=0;
  for(const {0:token,index} of value.matchAll(pattern)){
    html+=esc(value.slice(end,index));
    end=index+token.length;
    if(token[0]==='@'){
      html+=`<button class="copy-link" data-action="feed-author" data-user="${esc(token.slice(1))}">${esc(token)}</button>`;
    }else if(token[0]==='#'){
      html+=`<button class="copy-link" data-action="feed-topic" data-topic="${esc(token)}" aria-label="搜索该话题 ${esc(token)}" title="搜索该话题">${esc(token)}</button>`;
    }else{
      let link=token.replace(/[.,;:!?，。；：！？、]+$/u,'');
      while(link.endsWith(')')&&link.split(')').length>link.split('(').length)link=link.slice(0,-1);
      try{
        const parsed=new URL(link);
        if(parsed.protocol!=='https:'||parsed.username||parsed.password)throw Error();
        html+=`<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a>${esc(token.slice(link.length))}`;
      }catch{html+=esc(token);}
    }
  }
  return html+esc(value.slice(end));
}
function formatRichContent(value){return postCopy(value);}
function postReferences(post){
  const quote=post.quote_ref;
  const q=quote&&typeof quote==='object'?quote:null;
  if(!q&&!post.has_quote)return '';
  const unavailable=q?.unavailable||post.missing_reason==='quote_unavailable';
  const user=q?.user||'',name=q?.display_name||user||'引用原帖';
  const link=!unavailable&&/^[A-Za-z0-9_]{1,15}$/.test(user)&&/^\d{1,25}$/.test(String(q?.tweet_id))
    ?`https://x.com/${user}/status/${q.tweet_id}`:'';
  const body=`<div class="feed-quote-byline"><strong>${esc(name)}</strong>${user?`<span>@${esc(user)}</span>`:''}</div><p>${unavailable?'引用原帖已删除或不可见。':q?.text?esc(q.text):'引用正文未收录。'}</p>`;
  return `<blockquote class="feed-quote">${link?`<a class="feed-quote-source" href="${link}" target="_blank" rel="noopener noreferrer">${body}</a>`:body}</blockquote>`;
}
function postDetailHref(id){return '/?'+new URLSearchParams({...(isBookmarkScope()?{view:'favorites'}:{}),post:id});}

function favoriteButton(post){
  return `<button data-action="favorite" data-id="${esc(post.id)}" aria-label="${post.favorite ? '取消收藏' : '收藏帖子'}" aria-pressed="${Boolean(post.favorite)}">${bookmarkLabel(post.favorite)}</button>`;
}
function openPostActions(post){
  return `<button type="button" data-action="post-actions" data-id="${esc(post.id)}" aria-label="帖子更多操作" title="更多操作">${icon('more')}</button>`;
}
function showPostActions(id){
  const post=posts.get(id);
  if(!post)return;
  const key=esc(id);
  const dialog=$('post-actions-dialog'),content=$('post-actions-content');
  collectionPanel=undefined;
  content.onclick=content.onchange=content.onsubmit=null;
  $('post-actions-title').textContent='帖子操作';
  dialog.querySelector('[data-close]')?.setAttribute('aria-label','关闭帖子操作');
  content.innerHTML=`
    <button type="button" class="share-option" data-action="favorite" data-id="${key}">${bookmarkLabel(post.favorite)}</button>
    <button type="button" class="share-option" data-action="post-collections" data-id="${key}">${icon('collection')}加入/移出合集</button>
    <button type="button" class="share-option" data-action="edit-post" data-id="${key}">${icon('edit')}标签和备注</button>
    <button type="button" class="share-option" data-action="share" data-id="${key}">${icon('share')}分享帖子</button>
    ${xLink(post.user,id)}
    ${state.post?'':`<a class="share-option" href="${esc(postDetailHref(id))}" data-post-link="${key}">${icon('collection')}打开帖子详情</a>`}
    <button type="button" class="share-option danger" data-action="delete-post" data-id="${key}">${icon('trash')}删除帖子</button>`;
  if(!dialog.open)dialog.showModal();
}

function postTimestamp(value){
  if(typeof value==='number')return value>0?value*1000:NaN;
  if(typeof value!=='string'||!value.trim())return NaN;
  const iso=value.trim().replace(' ','T');
  // Gallery-dl saves UTC timestamps without a suffix.
  return Date.parse(/T\d.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso)||!iso.includes('T')?iso:iso+'Z');
}
function postTimeLabel(value, now=Date.now()){
  const seconds=Math.max(0,(now-postTimestamp(value))/1000);
  if(!Number.isFinite(seconds))return '';
  for(const [span,label] of [[31536000,'年'],[2592000,'个月'],[86400,'天'],[3600,'小时'],[60,'分钟']]){
    if(seconds>=span)return `${Math.floor(seconds/span)} ${label}`;
  }
  return '刚刚';
}
function feedByline(post, index='', eager=false){
  const user=esc(post.user),name=esc(post.display_name||post.user);
  const value=post.posted_at||post.added,stamp=postTimeLabel(value);
  const time=stamp?`<time class="feed-date" datetime="${new Date(postTimestamp(value)).toISOString()}">${stamp}</time>`:'';
  return `<header class="feed-byline">
    <button type="button" class="feed-avatar" data-action="feed-author" data-user="${user}" aria-label="浏览 ${name} 的归档">${avatar(post.user,post.display_name,eager)}</button>
    <div class="feed-person"><button type="button" class="feed-name" data-action="feed-author" data-user="${user}">${name}</button>
      <div class="feed-caption"><span>@${user}</span>${time}${index?`<span>${esc(index)}</span>`:''}</div>
    </div>
    ${openPostActions(post)}
  </header>`;
}
function feedActions(post, count, download='', kind='image'){
  const id=esc(post.id);
  const action=(name,label,glyph)=>`<button type="button" data-action="${name}" data-id="${id}" aria-label="${label}" title="${label}">${icon(glyph)}</button>`;
  return `<footer class="feed-actions">${tagsHTML(post)}
    <div class="feed-action-icons">
      ${action('edit-post','标签和备注','edit')}
      ${count?`<span class="feed-attachment-count" aria-label="${count} 个附件">${icon(kind)} ${count}</span>${download||action('share','下载或分享原文件','download')}`:''}
      ${action('export-post','导出该帖','sparkle')}
      ${favoriteButton(post)}
    </div>
  </footer>`;
}
function feedCopyHTML(content,id,long=false,expanded=false){
  if(!content)return '';
  return `<div class="feed-copy-block"><p id="${id}" class="feed-copy${long?' is-long-copy':''}">${postCopy(content)}</p>${expanded?'':`<button type="button" class="text-button feed-copy-toggle" data-action="feed-copy-toggle" aria-controls="${id}" aria-expanded="false" hidden>显示更多</button>`}</div>`;
}
function archivePostRecheckURL(post){
  const source=typeof post?.url==='string'&&/^https:\/\/(?:x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}\/status\/([0-9]{1,25})$/.exec(post.url);
  return source&&source[1]===String(post.id)?post.url:'';
}
function postCard(post, expanded = false, eager = false){
  const id = esc(post.id), name = esc(post.display_name || post.user);
  const published=postTimestamp(post.posted_at);
  const details = expanded ? `<dl class="feed-archive-facts">
    <div><dt>帖子 ID</dt><dd>${id}</dd></div>
    <div><dt>归档媒体</dt><dd>${post.media.length} 份</dd></div>
    ${Number.isFinite(published)?`<div><dt>发布时间</dt><dd>${esc(new Date(published).toLocaleString('zh-CN',{hour12:false}))}</dd></div>`:''}
    ${post.added ? `<div><dt>收录时间</dt><dd>${esc(new Date(post.added * 1000).toLocaleString('zh-CN', {hour12:false}))}</dd></div>` : ''}
  </dl>` : '';
  return `<article class="feed-entry${expanded ? ' is-detail' : ''}" data-post-id="${id}" aria-label="${name} 的帖子">
    ${feedByline(post,'',eager)}
    ${feedCopyHTML(post.content,`copy-${id}`,post.is_long||post.kind==='long',expanded)}
    ${postReferences(post)}${postGallery(post, expanded, eager)}
    ${post.note ? `<p class="feed-note"><strong>备注</strong>${esc(post.note)}</p>` : ''}
    ${details}
    ${expanded&&archivePostRecheckURL(post)?`<button type="button" class="text-button feed-detail-recheck" data-action="recheck-post" data-id="${id}">再次检查此帖</button>`:''}
    ${feedActions(post,post.media.length)}
  </article>`;
}

function galleryCard(post, eager=false){
  const id=esc(post.id),user=esc(post.user),name=esc(post.display_name||post.user);
  const media=post.media[0],count=post.media.length,video=media?.kind==='video';
  const attrs=`data-action="detail" data-id="${id}" data-index="0"`;
  const duration=video&&videoDuration(media.duration);
  const dimensions=media?mediaDimensions(media):'';
  const videoPreview=video?`${esc(media.url)}#t=0.1`:'';
  const cover=!media?'':!video?feedImageHTML(media,dimensions,'',eager):media.poster_url
    ? `<img src="${esc(media.poster_url)}"${dimensions} data-poster-fallback="${videoPreview}" alt="" loading="${eager?'eager':'lazy'}" decoding="async">`
    : `<video src="${videoPreview}" preload="metadata"${dimensions} loading="lazy" muted playsinline aria-hidden="true"></video>`;
  return `<article class="wall-card" data-post-id="${id}" aria-label="${name} 的帖子"><div class="wall-card-inner">
    <div class="wall-body${media?'':' wall-quote'}${video?' wall-video':''}${dimensions?' wall-sized':''}">
      ${dimensions?`<svg class="wall-ratio" viewBox="0 0 ${media.width} ${media.height}" aria-hidden="true" focusable="false"></svg>`:''}
      ${media?`<button class="wall-cover" ${attrs} aria-label="放大查看${video?'视频':'图片'}">${cover}</button>`
        :`<a class="wall-quote-link" href="${esc(postDetailHref(post.id))}" data-post-link="${id}"><span aria-hidden="true">“</span><p>${esc(post.content||'无正文')}</p></a>`}
      ${count>1?`<span class="wall-badge wall-count">${icon('image')} ${count}</span>`:''}
      ${video?`<span class="wall-badge wall-duration">${icon('play')} <span data-video-duration>${duration||'视频'}</span></span>`:''}
      <div class="wall-overlay">
        <button class="wall-author" data-action="feed-author" data-user="${user}">${name}</button>
        ${media&&post.content?`<p class="wall-summary">${esc(post.content)}</p>`:''}
        <div class="wall-actions">${favoriteButton(post)}${openPostActions(post)}</div>
      </div>
    </div>
  </div></article>`;
}
function galleryTile(post,eager=false){return galleryCard(post,eager);}

function videoDuration(value){
  if(!Number.isFinite(value)||value<=0)return '';
  const seconds=Math.floor(value);
  return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
}

function searchBloggerCard(blogger){
  const user = esc(blogger.user);
  const schedule = blogger.schedule === 'daily' ? '每天（旧计划）' : cadence[blogger.schedule] || '未设计划';
  const next = !blogger.schedule ? '未设计划' : blogger.schedule === 'once' ? '不自动更新' : !blogger.enabled ? '已暂停' : date(blogger.next_run);
  const active = blogger.active_task;
  return `<article class="feed-person-result" data-author-row="${user}">
    <header class="feed-byline"><button class="feed-avatar" data-action="user" data-user="${user}" aria-label="浏览 @${user} 的归档">${avatar(blogger.user,blogger.display_name)}</button>
      <div class="feed-person"><button class="feed-name" data-action="user" data-user="${user}">${esc(blogger.display_name || blogger.user)}</button><span class="feed-caption">@${user}</span></div>
      ${xLink(blogger.user)}</header>
    <p class="feed-counts"><span data-author-posts="${user}">${Number(blogger.post_count) || 0}</span> 篇归档 · <span data-author-media="${user}">${Number(blogger.media_count) || 0}</span> 份媒体 · <span data-author-favorites="${user}">${Number(blogger.favorite_count) || 0}</span> 篇书签</p>
    <div class="feed-result-actions">
      <button class="feed-update" data-action="download-user" data-user="${user}">${icon('refresh')}立即更新</button>
    </div>
    <details class="feed-subscription-details"><summary>书签、计划与更新记录</summary>
      <div class="feed-result-actions"><button data-action="user-favorites" data-user="${user}">书签</button>
      <button data-action="plan-user" data-user="${user}">计划</button><button data-action="user-tasks" data-user="${user}">任务</button></div>
      <dl class="feed-archive-facts"><div><dt>更新频率</dt><dd>${esc(schedule)}</dd></div><div><dt>最近成功更新</dt><dd>${blogger.last_success_at ? esc(date(blogger.last_success_at)) : '暂无记录'}</dd></div>
      <div><dt>下次计划</dt><dd>${esc(next)}</dd></div><div><dt>内容收录到</dt><dd>${blogger.last_post_at ? esc(date(blogger.last_post_at)) : '暂无记录'}</dd></div></dl>
      ${active ? `<p class="feed-note"><strong>当前任务</strong>${esc(statuses[active.status] || active.status)}${active.error ? ' · ' + esc(active.error) : ''}</p>` : ''}
      ${blogger.note ? `<p class="feed-note"><strong>博主备注</strong>${esc(blogger.note)}</p>` : ''}
    </details>
  </article>`;
}

const FEED_PAGE_SIZE=30;
let postOrder=[],feedPage,feedObserver,feedLayoutObserver,galleryLayout,deletePostId='';
const postWrites=new Set();
let reel;
const videoQueryKeys=['q','user','post','favorite','tag','tags','tags_mode','has_note','date_from','date_to',
  'orientation','min_duration','max_duration','min_size','collection_id','order','seed','view','include_replies'];
function isVideoFeed(){
  return !state.post&&(state.view==='videos'||(typeof getProfileRoute==='function'&&getProfileRoute()?.tab==='videos'));
}
function videoFeedParams(filters,cursor){
  const params=new URLSearchParams({limit:FEED_PAGE_SIZE});
  for(const key of videoQueryKeys)if(filters[key]&&filters[key]!=='false')params.set(key,filters[key]);
  if(cursor)params.set('cursor',cursor);
  return params;
}
function registerVideos(page,data){
  const next=typeof data.next_cursor==='string'&&data.next_cursor&&!page.cursors.has(data.next_cursor)?data.next_cursor:null;
  page.cursor=next;
  if(next)page.cursors.add(next);
  const added=[];
  for(const row of data.items||[]){
    const id=String(row.post_id??''),rawId=row.media_id??row.mediaId;
    const mediaId=typeof rawId==='number'&&!Number.isSafeInteger(rawId)
      ?row.url?.match(/^\/api\/v1\/media\/(\d+)$/)?.[1]:String(rawId??'');
    if(!/^\d{1,25}$/.test(id)||!/^[1-9]\d*$/.test(mediaId)||page.byId.has(mediaId)||Number(row.size??1)<=0||
      ['image','text'].includes(row.kind)||(row.media_kind&&row.media_kind!=='video'))continue;
    const postKind=row.postKind??(row.kind==='video'?undefined:row.kind);
    const item={...row,kind:'video',postKind,media_id:mediaId,post_id:id,url:'/api/v1/media/'+mediaId};
    page.byId.set(mediaId,item);page.items.push(item);added.push(item);
    let post=posts.get(id);
    if(!post){
      post={id,user:row.user,display_name:row.display_name,content:row.text,posted_at:row.published_at,
        url:row.source_url,note:row.note,tags:row.tags,favorite:Boolean(row.favorite),media:[]};
      posts.set(id,post);postOrder.push(id);
    }
    post.media.push(item);
  }
  return added;
}
function videoCard(item){
  const post=posts.get(item.post_id),id=esc(item.post_id),name=esc(item.display_name||item.user);
  const index=Number(item.video_count)>1?`· 视频 ${Number(item.video_index)||1}/${Number(item.video_count)}`:'';
  return `<article class="feed-entry feed-video-entry" data-post-id="${id}" data-media-row="${item.media_id}" aria-label="${name} 的视频">
    ${feedByline(post,index)}
    ${feedCopyHTML(item.text,`video-copy-${item.media_id}`,item.postKind==='long')}
    <div data-video-card="${item.media_id}"></div>
    <div data-video-note>${post.note?`<p class="feed-note"><strong>备注</strong>${esc(post.note)}</p>`:''}</div>
    ${feedActions(post,1,`<a class="feed-details-link" href="${esc(item.url)}?download=1" aria-label="下载原文件" title="下载原文件" download>${icon('download')}</a>`,'video')}
  </article>`;
}
async function renderVideoFeed(sequence,signal,restore){
  const filters={...Object.fromEntries(archiveParams()),order:state.order};
  if(filters.view==='profile')filters.include_replies??='0';
  const data=await api('/media/videos?'+videoFeedParams(filters),'GET',undefined,signal);
  if(sequence!==renderSequence||signal?.aborted)return '';
  total=data.total;posts=new Map();postOrder=[];rows=new Map();
  const page=feedPage={sequence,video:true,filters,items:[],byId:new Map(),cursors:new Set(),infinite:true,depth:1,
    seed:feedSeed,replaying:Boolean(restore)};
  const items=registerVideos(page,data);
  return `<div id="feed-items" class="feed-list">${items.map(videoCard).join('')}</div>
    <div id="feed-empty"${items.length?' hidden':''}>${empty('没有匹配的视频',filters.view==='profile'
      ?'可以调整筛选，再查看当前博主的归档视频。':'可以调整筛选，或添加带视频的 X 帖子。')}</div>`;
}
function updateVideoPost(id,changes){
  const post=posts.get(id);
  if(post)Object.assign(post,changes);
  for(const item of feedPage?.items||[])if(item.post_id===id)Object.assign(item,changes);
  for(const card of document.querySelectorAll('.feed-video-entry[data-post-id]')){
    if(card.dataset.postId!==id)continue;
    const note=card.querySelector('[data-video-note]');
    if('note' in changes&&note)note.innerHTML=changes.note?`<p class="feed-note"><strong>备注</strong>${esc(changes.note)}</p>`:'';
    const bookmark=card.querySelector('[data-action="favorite"]');
    if('favorite' in changes&&bookmark){
      bookmark.innerHTML=bookmarkLabel(changes.favorite);
      bookmark.setAttribute('aria-pressed',String(changes.favorite));
      bookmark.setAttribute('aria-label',changes.favorite?'取消收藏':'收藏帖子');
    }
  }
}
function hydrateVideoCards(list,page){
  const player=window.XArchiveVideoPlayer;
  if(!player||!list)return;
  reel??=player.createPlayer({
    fetch:async(...args)=>{
      const epoch=authEpoch;
      const response=await fetch(...args);
      if(response.status===401&&epoch===authEpoch&&!args[1]?.signal?.aborted)showAuth(false);
      return response;
    },
    onPostChange:updateVideoPost,
    onRestore:position=>{if(!position.found)restoreVideoCard(feedPage,position).catch(handleError);},
    fallbackFocus:$('main-content')
  });
  for(const container of list.querySelectorAll('[data-video-card]:not([data-x-video-media-id])')){
    const item=page.byId.get(container.dataset.videoCard);
    if(!item)continue;
    container.replaceChildren();
    player.mountInline(container,item,{player:reel,openOptions:()=>({
      items:page.items,nextCursor:page.cursor,limit:FEED_PAGE_SIZE,filters:page.filters,scroller:archiveScroller(),
      canRestore:()=>feedPage===page&&page.sequence===renderSequence
    })});
  }
}
async function restoreVideoCard(page,position){
  if(!page?.video)return;
  if(page.cursor===position.entryCursor&&position.cursor!==page.cursor){
    page.appendController?.abort();page.appendController=undefined;
    const added=registerVideos(page,{items:position.items,next_cursor:position.cursor});
    page.depth+=position.pagesLoaded||0;
    const list=$('feed-items');
    list.insertAdjacentHTML('beforeend',added.map(videoCard).join(''));
    if(added.length)$('feed-empty').hidden=true;
    hydrateVideoCards(list,page);enhanceFeedEntries(list);updateFeedFooter();
  }
  while(feedPage===page&&!page.byId.has(position.mediaId)&&feedHasMore(page)){
    const before=page.cursor;
    await loadMorePosts();
    if(page.cursor===before)break;
  }
  if(feedPage===page)window.XArchiveVideoPlayer.restorePlayback({...position,restorePosition:false,findItem:id=>
    document.querySelector(`[data-x-video-media-id="${id}"]`)});
}
function archivePageMode(restore){return state.offset>0||(restore?.infinite===undefined?feedLoadMode==='pages':!restore.infinite);}
function feedIsBookmarks(){return isBookmarkScope()||(typeof profileIsBookmarks==='function'&&profileIsBookmarks());}
function archiveParams(offset=state.offset){
  const params=new URLSearchParams({favorite:feedIsBookmarks()&&!state.post,limit:FEED_PAGE_SIZE,offset,seed:feedSeed,snapshot:feedSnapshot});
  for(const [key,value] of Object.entries(filters()))if(value&&key!=='author')params.set(key,value);
  if(state.author&&!state.user)params.set('user',state.author);
  if(state.view==='images'||state.view==='long_quote')params.set('view',state.view);
  if(state.view==='images')params.set('kind','image');
  if(state.view==='videos'&&state.post)params.set('kind','video');
  if(typeof applyProfilePostParams==='function')applyProfilePostParams(params);
  return params;
}

function resetArchiveSurface(){
  reel?.destroy();
  feedPage?.appendController?.abort();
  feedPage=undefined;
  feedObserver?.disconnect();
  feedObserver=undefined;
  feedLayoutObserver?.disconnect?.();
  galleryLayout=undefined;
  $('feed-sentinel').hidden=true;
  $('feed-top').hidden=true;
}

const feedOrientations={landscape:'横屏',portrait:'竖屏',square:'方形'};
function feedMediaKind({view,user,post,tab,kind}){
  if(view==='videos')return 'video';
  if(view==='images')return 'image';
  return user&&!post&&typeof profileKind==='function'?profileKind(tab):kind;
}
function feedDurationSeconds(value){
  const text=String(value??'').trim(),seconds=Number(text);
  return /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)&&Number.isFinite(seconds)?String(seconds):'';
}
function feedSizeBytes(value){
  const text=String(value??'').trim();
  return /^\d+$/.test(text)?text.replace(/^0+/,''):'';
}
// Decimal MB has exactly six byte digits. Keep the route threshold out of floating-point arithmetic.
function feedSizeMb(bytes){
  if(!bytes)return '';
  const digits=bytes.padStart(7,'0'),fraction=digits.slice(-6).replace(/0+$/,'');
  return digits.slice(0,-6)+(fraction?'.'+fraction:'');
}
function feedSizeInputBytes(value){
  const text=value.trim();
  if(!text)return '';
  const match=/^(\d*)(?:\.(\d{0,6}))?$/.exec(text);
  return match&&(match[1]||match[2])?feedSizeBytes(match[1]+(match[2]||'').padEnd(6,'0')):null;
}
function feedMediaFilters({orientation,min_duration,max_duration,min_size},kind){
  let min=feedDurationSeconds(min_duration),max=feedDurationSeconds(max_duration);
  if(kind==='image'||kind==='text'||min&&max&&Number(min)>Number(max))min=max='';
  return {orientation:kind!=='text'&&Object.hasOwn(feedOrientations,orientation)?orientation:'',min_duration:min,max_duration:max,
    min_size:kind==='text'?'':feedSizeBytes(min_size)};
}
function feedDurationFilterLabel(min,max){
  if(min&&max)return `视频时长：${min} 秒至 ${max} 秒`;
  return min?`视频时长：至少 ${min} 秒`:max?`视频时长：至多 ${max} 秒`:'';
}
function openFeedMediaFilters(keepInputs=false){
  if(!$('feed-media-filters'))$('feed-has-note').parentElement.insertAdjacentHTML('beforebegin','<fieldset id="feed-media-filters" class="feed-media-filters"></fieldset>');
  const panel=$('feed-media-filters'),kind=feedMediaKind({...state,kind:keepInputs?$('feed-kind').value:state.kind});
  if(!panel.innerHTML)panel.innerHTML=`<legend>媒体条件</legend>
    <label class="feed-orientation">画面方向<select id="feed-orientation"><option value="">全部</option>${Object.entries(feedOrientations).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select></label>
    <p id="feed-duration-help" class="field-help feed-duration-help"></p>
    <label>最短（秒）<input id="feed-min-duration" type="number" min="0" step="any" placeholder="不限" aria-describedby="feed-duration-help"></label>
    <label>最长（秒）<input id="feed-max-duration" type="number" min="0" step="any" placeholder="不限" aria-describedby="feed-duration-help"></label>
    <label>最小文件体积（MB）<input id="feed-min-size" type="text" inputmode="decimal" placeholder="不限" aria-describedby="feed-size-help"></label>
    <p id="feed-size-help" class="field-help feed-duration-help"></p>`;
  if(!keepInputs){
    $('feed-orientation').value=state.orientation||'';
    $('feed-min-size').value=feedSizeMb(state.min_size);
    $('feed-min-duration').value=state.min_duration||'';
    $('feed-max-duration').value=state.max_duration||'';
  }
  $('feed-orientation').disabled=kind==='text';
  $('feed-min-size').disabled=kind==='text';
  $('feed-size-help').textContent=kind==='text'?'纯文字不适用文件体积筛选。':'至少一份媒体达到此体积，1 MB = 1,000,000 字节。';
  const disableDuration=kind==='image'||kind==='text';
  $('feed-min-duration').disabled=$('feed-max-duration').disabled=disableDuration;
  $('feed-duration-help').textContent=kind==='text'?'纯文字不适用画面方向或视频时长。':disableDuration?'视频时长仅适用于视频。':'视频时长（仅筛视频）';
}

function syncArchiveControls(){
  const tags=tagList(state.tags||state.tag),dates=Boolean(state.date_from||state.date_to),notes=Boolean(state.has_note);
  const orientation=feedOrientations[state.orientation],duration=feedDurationFilterLabel(state.min_duration,state.max_duration);
  const minSize=feedSizeMb(state.min_size);
  const count=[dates,notes,tags.length,orientation,duration,minSize,state.collection_id,state.include_replies].filter(Boolean).length;
  const badge=$('filter-count');
  badge.textContent=count;badge.hidden=!count;
  $('filter-trigger').setAttribute('aria-label',count?`筛选，已启用 ${count} 组`:'筛选');
  const chips=[
    state.q&&['q','搜索：'+state.q],
    state.kind&&['kind',({image:'图片',video:'视频',text:'纯文字'})[state.kind]],
    state.author&&['author','作者：@'+state.author],
    dates&&['dates',`${state.date_from||'不限'} 至 ${state.date_to||'不限'}`],
    notes&&['note','有备注'],
    orientation&&['orientation',orientation],
    duration&&['duration',duration],
    minSize&&['min_size',`最小文件体积：≥ ${minSize} MB`],
    state.collection_id&&['collection',`合集 #${state.collection_id}`],
    state.include_replies&&['replies','含回复'],
    ...tags.map(tag=>['tag','#'+tag,tag])
  ].filter(Boolean);
  $('applied-filters').hidden=!chips.length||Boolean(state.post);
  $('filter-context').innerHTML=chips.map(([key,label,tag])=>
    `<button type="button" class="filter-chip" data-action="remove-filter" data-filter-key="${key}" data-tag="${esc(tag)}" aria-label="移除 ${esc(label)}"><span>${esc(label)}</span>${icon('close')}</button>`
  ).join('');
  syncFeedViewButtons();
}

const filterTagCache=new Map();
let filterDraft;
function openFilterDraft(){
  $('feed-search-bookmarks').hidden=!isBookmarkScope();
  const fixedKind=['videos','images'].includes(state.view)||Boolean(state.user&&!state.post);
  $('feed-kind-label').hidden=fixedKind;
  $('feed-kind').value=state.kind;
  $('feed-replies-label').hidden=!state.user||Boolean(state.post);
  $('feed-include-replies').checked=Boolean(state.include_replies);
  $('feed-tags-mode').value=state.tags_mode||'any';
  openFeedMediaFilters();
  $('feed-has-note').checked=state.has_note;
  $('feed-date-from').value=state.date_from;
  $('feed-date-to').value=state.date_to;
  $('feed-load-mode').value=archivePageMode(feedPage)?'pages':'infinite';
  $('feed-load-preferences').hidden=isVideoFeed();
  $('feed-tag-search').value='';
  $('feed-filter-error').textContent='';
  const params=new URLSearchParams({limit:1000,favorite:feedIsBookmarks(),user:state.user||state.author||''});
  const key=params.toString(),controller=new AbortController();
  const draft=filterDraft={controller,selected:new Set(tagList(state.tags||state.tag)),items:filterTagCache.get(key),error:''};
  loadCollectionFilter(draft);
  renderFilterTags();
  if(draft.items)return;
  api('/tags?'+params,'GET',undefined,controller.signal).then(data=>{
    if(filterDraft!==draft||controller.signal.aborted)return;
    draft.items=data.items||[];filterTagCache.set(key,draft.items);renderFilterTags();
  }).catch(error=>{
    if(filterDraft!==draft||controller.signal.aborted)return;
    draft.items=[];draft.error=error.message||'读取失败';renderFilterTags();
  });
}
const collectionId=value=>typeof value==='number'?Number.isSafeInteger(value)&&value>0:
  typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
let collectionPanel;
const collectionItems=data=>(data.items||[]).filter(item=>collectionId(item?.id));
function setCollectionOptions(items,selected=$('feed-collection').value){
  const select=$('feed-collection');
  select.innerHTML='<option value="">全部合集</option>'+items.map(item=>`<option value="${item.id}">${esc(item.name)}</option>`).join('')
    +(selected&&!items.some(item=>String(item.id)===selected)?`<option value="${esc(selected)}">合集 #${esc(selected)}</option>`:'');
  select.value=selected;$('feed-collection-status').textContent=items.length?'':'尚无合集';
}
function loadCollectionFilter(draft){
  const select=$('feed-collection');
  if(!select.dataset.manageReady&&select.parentElement){
    select.parentElement.insertAdjacentHTML('afterend','<button type="button" class="text-button feed-collection-trigger" data-action="manage-collections">管理合集</button>');
    select.dataset.manageReady='1';
  }
  setCollectionOptions([],state.collection_id||'');
  $('feed-collection-status').textContent='正在读取合集…';
  api('/collections','GET',undefined,draft.controller.signal).then(data=>{
    if(filterDraft===draft&&!draft.collections)setCollectionOptions(draft.collections=collectionItems(data));
  }).catch(()=>{if(filterDraft===draft&&!draft.collections)$('feed-collection-status').textContent='暂时无法读取合集';});
}
function collectionPanelCurrent(panel){return collectionPanel===panel&&panel.dialog.open;}
function refreshCollectionView(panel){
  if(panel.refresh&&feedPage===panel.page&&state.collection_id===panel.filterId){
    panel.refresh=false;return route().catch(handleError);
  }
}
function drawCollections(panel,message=''){
  const {content,items,postId,renaming,error,members}=panel;
  const back=postId?'<button type="button" class="text-button" data-collection-command="back">返回帖子操作</button>':'';
  let body='';
  if(error)body='<button type="button" class="text-button" data-collection-command="retry">重试读取</button>';
  else if(!items)body='<p class="muted">正在读取合集…</p>';
  else if(postId)body=items.length?`<ul class="feed-collection-list">${items.map(item=>`<li><label class="x-check">
    <input type="checkbox" value="${item.id}"${members.has(String(item.id))?' checked':''}><span>${esc(item.name)}</span></label></li>`).join('')}</ul>`
    :'<p class="muted">尚无合集。可在进阶筛选中新建合集。</p>';
  else body=`<form class="feed-collection-form"><label for="feed-collection-name">${renaming?'新的合集名称':'新建合集'}</label>
    <div><input id="feed-collection-name" name="name" required maxlength="100" value="${esc(renaming?.name)}">
    <button type="submit" class="primary">${renaming?'保存':'新建'}</button></div>
    ${renaming?'<button type="button" class="text-button" data-collection-command="cancel">取消改名</button>':''}</form>
    ${items.length?`<ul class="feed-collection-list">${items.map(item=>`<li class="feed-collection-row">
      <span>${esc(item.name)} <small class="muted">${Number(item.post_count)||0} 篇</small></span>
      <button type="button" class="text-button" data-collection-command="rename" data-id="${item.id}" aria-label="重命名 ${esc(item.name)}">重命名</button>
      <button type="button" class="text-button danger" data-collection-command="delete" data-id="${item.id}" aria-label="删除合集 ${esc(item.name)}">删除</button></li>`).join('')}</ul>`
      :'<p class="muted">尚无合集</p>'}`;
  content.innerHTML=back+body+`<p id="feed-collection-feedback" role="status" class="feed-collection-feedback">${esc(error||message)}</p>`;
}
async function openCollections(postId){
  if(postId&&!posts.has(postId))return;
  const dialog=$('post-actions-dialog'),content=$('post-actions-content'),title=$('post-actions-title');
  const panel=collectionPanel={postId,dialog,content,page:feedPage,filterId:state.collection_id,members:new Set()};
  title.textContent=postId?'加入/移出合集':'管理合集';
  title.tabIndex=-1;
  dialog.querySelector('[data-close]')?.setAttribute('aria-label',postId?'关闭帖子合集':'关闭合集管理');
  dialog.onclose=()=>{if(!dialog.open){if(collectionPanel===panel)collectionPanel=undefined;refreshCollectionView(panel);}};
  content.onclick=event=>collectionCommand(panel,event.target.closest('[data-collection-command]'));
  content.onsubmit=event=>submitCollection(panel,event);
  content.onchange=event=>updateCollectionMembership(panel,event.target);
  drawCollections(panel);
  if(!dialog.open)dialog.showModal();
  title.focus({preventScroll:true});
  try{
    const items=collectionItems(await api('/collections'));
    // The collection list contains counts, not post IDs. Query only nonempty collections.
    if(postId&&collectionPanelCurrent(panel)){
      const nonempty=items.filter(item=>item.post_count!==0);
      for(let start=0;start<nonempty.length&&collectionPanelCurrent(panel);start+=6){
        await Promise.all(nonempty.slice(start,start+6).map(async item=>{
          const query=new URLSearchParams({post:postId,collection_id:item.id,include_bloggers:'false',limit:'1'});
          const data=await api('/posts?'+query);
          if(data.items?.some(post=>String(post.id)===postId))panel.members.add(String(item.id));
        }));
      }
    }
    panel.items=items;
  }catch(error){panel.error=error.message||'暂时无法读取合集';}
  if(collectionPanelCurrent(panel))drawCollections(panel);
}
async function writeCollection(panel,control,path,method,body,apply,revert){
  if(panel.busy||!collectionPanelCurrent(panel)){revert?.();return;}
  panel.busy=true;control.setAttribute?.('aria-disabled','true');
  try{await apply(await api(path,method,body));}
  catch(error){
    revert?.();
    if(collectionPanelCurrent(panel))$('feed-collection-feedback').textContent=error.message||'暂时无法保存合集';
  }finally{panel.busy=false;control.removeAttribute?.('aria-disabled');}
}
function syncCollectionOptions(panel,deleted){
  if(!filterDraft)return;
  filterDraft.collections=panel.items;
  const selected=$('feed-collection').value;
  setCollectionOptions(panel.items,selected===deleted?'':selected);
}
function submitCollection(panel,event){
  event.preventDefault();
  if(panel.postId||!panel.items)return;
  const name=event.target.elements.name.value.trim(),item=panel.renaming;
  if(!name){$('feed-collection-feedback').textContent='合集名称不能为空';return;}
  return writeCollection(panel,event.submitter,item?'/collections/'+item.id:'/collections',item?'PATCH':'POST',{name},saved=>{
    panel.items=[saved,...panel.items.filter(row=>String(row.id)!==String(saved.id))];
    panel.renaming=null;syncCollectionOptions(panel);
    if(collectionPanelCurrent(panel)){
      drawCollections(panel,item?'已重命名合集':'已新建合集');
      $('feed-collection-name').focus({preventScroll:true});
    }
  });
}
function collectionCommand(panel,button){
  if(!button||panel.busy||!collectionPanelCurrent(panel))return;
  const {collectionCommand:command,id}=button.dataset;
  if(command==='retry')return openCollections(panel.postId);
  if(command==='back'){
    if(panel.refresh){panel.dialog.close();return;}
    showPostActions(panel.postId);
    $('post-actions-title').focus({preventScroll:true});
    return;
  }
  const item=panel.items?.find(row=>String(row.id)===id);
  if(command==='rename'||command==='cancel'){
    panel.renaming=item;drawCollections(panel);$('feed-collection-name').focus({preventScroll:true});return;
  }
  if(command!=='delete'||!item||!confirm(`删除「${item.name}」？删除合集不删帖子和书签。`))return;
  return writeCollection(panel,button,'/collections/'+id,'DELETE',undefined,()=>{
    panel.items=panel.items.filter(row=>String(row.id)!==id);
    if(String(panel.renaming?.id)===id)panel.renaming=null;
    syncCollectionOptions(panel,id);
    if(state.collection_id===id){
      if(collectionPanelCurrent(panel))panel.dialog.close();
      return navigate(state.view,{...feedRouteValues(),collection_id:''});
    }
    if(collectionPanelCurrent(panel)){
      drawCollections(panel,'已删除合集，帖子和书签未改动');
      $('feed-collection-name').focus({preventScroll:true});
    }
  });
}
function updateCollectionMembership(panel,input){
  const id=input.value,postId=panel.postId;
  if(!postId||input.type!=='checkbox'||!panel.items?.some(item=>String(item.id)===id))return;
  const previous=panel.members.has(id),checked=input.checked;
  if(previous===checked)return;
  return writeCollection(panel,input,'/collections/'+id+'/posts','PUT',{add_ids:checked?[postId]:[],remove_ids:checked?[]:[postId]},()=>{
    if(checked)panel.members.add(id);else panel.members.delete(id);
    input.checked=checked;
    if(panel.filterId===id)panel.refresh=true;
    if(collectionPanelCurrent(panel))$('feed-collection-feedback').textContent=checked?'已加入合集':'已移出合集';
    else return refreshCollectionView(panel);
  },()=>{input.checked=previous;});
}
function cancelFilterDraft(){filterDraft?.controller.abort();filterDraft=undefined;}
function resetFilterDraft(){
  if(!filterDraft)return;
  $('feed-date-from').value=$('feed-date-to').value='';
  $('feed-orientation').value=$('feed-min-duration').value=$('feed-max-duration').value=$('feed-min-size').value='';
  $('feed-has-note').checked=false;
  $('feed-kind').value=$('feed-collection').value='';$('feed-tags-mode').value='any';
  $('feed-include-replies').checked=false;openFeedMediaFilters(true);
  $('feed-filter-error').textContent='';
  filterDraft.selected.clear();renderFilterTags();
}
function renderFilterTags(){
  if(!filterDraft)return;
  const {items,selected,error}=filterDraft,query=$('feed-tag-search').value.trim().replace(/^#/,'').toLowerCase();
  const counts=new Map((items||[]).filter(item=>typeof item.tag==='string').map(({tag,count})=>[tag.toLowerCase(),[tag,count]]));
  for(const tag of selected)counts.set(tag.toLowerCase(),[tag,counts.get(tag.toLowerCase())?.[1]]);
  const matches=[...counts.values()].filter(([tag])=>!query||tag.toLowerCase().includes(query));
  const options=$('feed-tag-options');
  options.innerHTML=matches.map(([tag,count])=>
    `<label><input type="checkbox" value="${esc(tag)}"${selected.has(tag)?' checked':''}><span>#${esc(tag)}</span>${count==null?'':`<small>${Number(count)||0}</small>`}</label>`
  ).join('');
  $('feed-tag-status').textContent=error?'标签读取失败。可关闭再打开重试，已选择的标签仍可应用。':
    !items?'正在读取标签…':matches.length?'':query?'没有匹配的标签':'当前范围还没有私人标签';
  options.onchange=event=>{
    const input=event.target;
    if(input.type!=='checkbox')return;
    if(input.checked)selected.add(input.value);else selected.delete(input.value);
  };
}
function applyFilterDraft(event,{live=false,resetAuthor=false}={}){
  event.preventDefault();
  if(!filterDraft)return;
  const date_from=$('feed-date-from').value,date_to=$('feed-date-to').value;
  if(date_from&&date_to&&date_from>date_to){$('feed-filter-error').textContent='开始日期不能晚于结束日期';return;}
  const min=$('feed-min-duration').disabled?'':$('feed-min-duration').value,max=$('feed-max-duration').disabled?'':$('feed-max-duration').value;
  if(min&&max&&Number(min)>Number(max)){$('feed-filter-error').textContent='最短时长不能大于最长时长';return;}
  const selectedKind=$('feed-kind-label').hidden?state.kind:$('feed-kind').value;
  const kind=feedMediaKind({...state,kind:selectedKind}),min_size=kind==='text'?'':feedSizeInputBytes($('feed-min-size').value);
  if(min_size===null){$('feed-filter-error').textContent='请输入非负 MB 数值，最多保留 6 位小数。';return;}
  const media=feedMediaFilters({orientation:$('feed-orientation').value,min_duration:min,max_duration:max,min_size},kind);
  const list=[...filterDraft.selected],mode=$('feed-load-mode').value==='pages'?'pages':'infinite';
  const values={...feedRouteValues(),...media,has_note:$('feed-has-note').checked,date_from,date_to,
    kind:selectedKind,author:resetAuthor?'':state.author,tags_mode:$('feed-tags-mode').value==='all'?'all':'',collection_id:$('feed-collection').value,
    include_replies:!$('feed-replies-label').hidden&&$('feed-include-replies').checked?1:'',
    tag:list.length===1?list[0]:'',tags:list.length>1?list.join(','):''};
  if(!isVideoFeed()){feedLoadMode=mode;savePreference('feedLoadMode',mode);}
  $('feed-filter-error').textContent='';
  if(live)return keepMobileFilters(()=>navigate(state.view,values));
  dismissPopup(true);
  return navigate(state.view,values);
}

function currentFeedView(){
  if(state.view==='images')return 'gallery';
  if(isVideoFeed()||state.view==='long_quote')return 'stream';
  return feedView;
}

function syncFeedViewButtons(){
  const view=currentFeedView(),fixed=isVideoFeed()||['images','long_quote'].includes(state.view);
  $('shell').classList.toggle('gallery-view',archiveView(state.view)&&useGallery());
  document.querySelectorAll('[data-feed-view]').forEach(button=>{
    button.setAttribute('aria-pressed',String(button.dataset.feedView===view));
    button.disabled=Boolean(state.post)||fixed;
    if(button.parentElement)button.parentElement.hidden=fixed;
  });
}

function useGallery(){return currentFeedView()==='gallery'&&!state.post;}
function feedCards(items,eager=false){
  return items.map((post,index)=>useGallery()?galleryCard(post,eager&&index<4):postCard(post,Boolean(state.post),eager&&index===0)).join('');
}
function renderFeedItems(items,eager=false){return feedCards(items,eager);}
function registerPosts(items){
  const kind=state.view==='images'?'image':state.view==='videos'||(!state.user&&!state.post&&state.kind==='video')?'video':'';
  const normalized=kind?items.map(post=>({...post,rawMediaCount:post.media.length,media:post.media.filter(media=>
    media.kind===kind&&(kind!=='video'||Number(media.size??1)>0))}))
    :typeof filterProfilePostMedia==='function'?items.map(filterProfilePostMedia):items;
  return normalized.filter(post=>{
    const id=String(post.id);
    if(posts.has(id)||(kind==='video'&&!post.media.length))return false;
    posts.set(id,post);postOrder.push(id);return true;
  });
}
function emptyArchive(){
  if(state.orientation||state.min_duration||state.max_duration||state.min_size)return empty('没有匹配的帖子','可以调整或清除画面方向、视频时长或文件体积筛选。');
  if(typeof profileContentEmpty==='function'){
    const html=profileContentEmpty();
    if(html)return html;
  }
  if(state.view==='images')return empty('没有匹配的图片','可以清除筛选，或添加带图片的 X 帖子。');
  if(state.view==='long_quote')return empty('没有匹配的长文或引用','仅显示已识别为长文或引用的归档，可以调整筛选。');
  const filtered=Object.entries(filters()).some(([key,value])=>key!=='order'&&value);
  if(filtered)return empty('没有匹配的帖子','可以更换关键词或清除筛选，再查看归档。');
  if(feedIsBookmarks())return empty('还没有书签','浏览帖子时点击「收藏」，即可在这里找到。');
  return empty('归档中还没有帖子','添加 X 帖子链接或博主账号，已保存的内容会出现在这里。',true);
}

async function renderArchive(sequence = renderSequence, signal,restore){
  if(isVideoFeed())return renderVideoFeed(sequence,signal,restore);
  let data;
  for(;;){
    data=await api('/posts?'+archiveParams(), 'GET', undefined, signal);
    if(sequence!==renderSequence||signal?.aborted)return '';
    feedSnapshot=data.snapshot??feedSnapshot;
    if(!state.offset||state.offset<data.total)break;
    state.offset=data.total?Math.floor((data.total-1)/FEED_PAGE_SIZE)*FEED_PAGE_SIZE:0;
    const params=new URLSearchParams(location.search);
    if(state.offset)params.set('offset',state.offset);else params.delete('offset');
    history.replaceState(history.state,'','/'+(params.size?'?'+params:'')+(location.hash||''));
    if(!data.total)break;
  }
  posts=new Map();postOrder=[];
  const items=registerPosts(data.items);
  total = data.total;
  feedPage={sequence,nextOffset:state.offset+data.items.length,infinite:!state.post&&!archivePageMode(restore),
    depth:1,seed:feedSeed,snapshot:feedSnapshot,replaying:Boolean(restore)};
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
  if(state.post)$('page-title').textContent='帖子详情';
  const noPosts=matches?'<p class="section-note">没有匹配的已归档帖子。</p>':emptyArchive();
  return matches+`<div id="feed-items" class="${useGallery()?'gallery-wall':'feed-list'}">${feedCards(items,true)}</div>`
    +`<div id="feed-empty"${items.length?' hidden':''}>${noPosts}</div>`;
}

function finishArchive(sequence,signal){
  if(feedPage?.sequence!==sequence)return;
  attachFeedControls();
}

function attachFeedControls(list=$('feed-items')){
  if(feedPage?.video)hydrateVideoCards(list,feedPage);
  enhanceFeedEntries(list);
  updateFeedFooter();
  updateFeedTop();
}

function feedHasMore(page){return page.video?Boolean(page.cursor):page.nextOffset<total;}
function updateFeedFooter(){
  const page=feedPage;
  if(!page||page.sequence!==renderSequence)return;
  const more=feedHasMore(page),shown=page.video?page.items.length:postOrder.length,unit=page.video?'条视频':'篇帖子';
  const pageCount=Math.max(1,Math.ceil(total/FEED_PAGE_SIZE));
  $('pagination').hidden=page.infinite||Boolean(state.post);
  $('feed-page-form').hidden=$('pagination').hidden;
  if(!$('pagination').hidden){
    $('previous').disabled=!state.offset;
    $('next').disabled=!more;
    $('page-number').textContent=`第 ${Math.floor(state.offset/FEED_PAGE_SIZE)+1} / ${pageCount} 页（共 ${total} 项）`;
    $('feed-page-input').max=pageCount;
    $('feed-page-input').disabled=pageCount===1;
    $('feed-page-input').value='';
    const submit=$('feed-page-form').querySelector?.('button');
    if(submit)submit.disabled=pageCount===1;
  }
  const sentinel=$('feed-sentinel'),status=$('feed-status'),button=$('feed-load-more'),replaying=page.replaying;
  sentinel.hidden=!page.infinite||(!total&&!shown&&!more);
  button.hidden=!more||replaying||Boolean(page.appendController)||Boolean(page.mutations);
  button.textContent=page.error?'重试加载':'加载更多';
  status.classList.toggle('is-loading',Boolean(page.appendController));
  status.textContent=page.appendController?'正在加载更多…':page.error?'加载失败，可以重试。'
    :more?`已加载 ${shown} / ${total} ${page.video?unit:'篇'}`:`已浏览全部 ${total} ${unit}`;
  bindInfiniteScroll(sentinel,!sentinel.hidden&&more&&!replaying&&page.restoredAt===undefined&&!page.appendController&&!page.mutations&&!page.error);
}
function bindInfiniteScroll(sentinel=$('feed-sentinel'),active=!sentinel.hidden){
  feedObserver?.disconnect();
  feedObserver=undefined;
  if(active&&typeof IntersectionObserver==='function'){
    const page=feedPage,observer=feedObserver=new IntersectionObserver(entries=>{
      if(feedObserver===observer&&feedPage===page&&entries.some(entry=>entry.isIntersecting))return loadMorePosts();
    },{root:typeof archiveScroller==='function'&&archiveScroller()!==window?archiveScroller():null,rootMargin:'400px 0px'});
    feedObserver.observe(sentinel);
  }
}

async function loadMorePosts(replaySequence){
  const page=feedPage;
  if(!page?.infinite||page.sequence!==renderSequence||!$('feed-items')||page.appendController||page.mutations||
    (page.replaying&&replaySequence!==page.sequence)||!feedHasMore(page))return false;
  page.restoredAt=undefined;
  page.error=false;
  const controller=page.appendController=new AbortController();
  updateFeedFooter();
  try{
    const data=await api(page.video?'/media/videos?'+videoFeedParams(page.filters,page.cursor):'/posts?'+archiveParams(page.nextOffset),'GET',undefined,controller.signal);
    if(feedPage!==page||page.sequence!==renderSequence||controller.signal.aborted)return false;
    total=data.total;
    const items=page.video?registerVideos(page,data):registerPosts(data.items);
    if(!page.video)page.nextOffset=data.items.length?page.nextOffset+data.items.length:total;
    const list=$('feed-items');
    list.insertAdjacentHTML('beforeend',page.video?items.map(videoCard).join(''):feedCards(items));
    if(page.video)hydrateVideoCards(list,page);
    if(items.length)$('feed-empty').hidden=true;
    enhanceFeedEntries(list);
    page.depth++;
    return true;
  }catch(error){if(feedPage===page&&!controller.signal.aborted&&error.name!=='AbortError')page.error=true;return false;}
  finally{
    if(page.appendController===controller){
      page.appendController=undefined;
      if(feedPage===page)updateFeedFooter();
    }
  }
}

function updateFeedTop(){
  const top=typeof archiveScrollTop==='function'?archiveScrollTop():window.scrollY;
  $('feed-top').hidden=!feedPage||top<=window.innerHeight;
  // Keep the restored depth even when the sentinel is already within the prefetch margin.
  if(feedPage?.restoredAt!==undefined&&Math.abs(top-feedPage.restoredAt)>1){
    feedPage.restoredAt=undefined;
    updateFeedFooter();
  }
}

function enhanceFeedEntries(list){
  if(!list)return;
  if(typeof ResizeObserver==='function')feedLayoutObserver??=new ResizeObserver(entries=>{
    for(const {target} of entries){
      if(target===galleryLayout?.list){if(target.clientWidth!==galleryLayout.width)layoutGallery(target);}
      else if(target.classList.contains('feed-copy'))updateCopyToggle(target);
    }
  });
  if(useGallery()&&typeof getComputedStyle==='function'){
    if(galleryLayout?.list!==list)feedLayoutObserver?.observe(list);
    layoutGallery(list);
    return;
  }
  for(const copy of list.querySelectorAll?.('.feed-copy-block:not(.is-observed) .feed-copy')||[]){
    copy.parentElement.classList.toggle('is-observed',Boolean(feedLayoutObserver));
    updateCopyToggle(copy);
    feedLayoutObserver?.observe(copy);
  }
}

function layoutGallery(list){
  const width=list.clientWidth;
  if(!width)return;
  const cols=Number(getComputedStyle(list).getPropertyValue('--wall-columns'))||2;
  const newCards=[...list.children].filter(node=>node.classList.contains('wall-card'));
  if(galleryLayout?.list!==list||galleryLayout.columns.length!==cols){
    const order=new Map(postOrder.map((id,index)=>[id,index]));
    const previous=galleryLayout?.list===list?galleryLayout.columns.flatMap(column=>[...column.children]):[];
    newCards.push(...previous);
    newCards.sort((a,b)=>order.get(a.dataset.postId)-order.get(b.dataset.postId));
    const columns=Array.from({length:cols},()=>{
      const column=document.createElement('div');column.className='wall-column';return column;
    });
    list.replaceChildren(...columns);
    galleryLayout={list,width,columns};
  }
  const {columns}=galleryLayout;
  galleryLayout.width=width;
  const heights=columns.map(column=>column.offsetHeight);
  for(const card of newCards){
    const index=heights.indexOf(Math.min(...heights)),column=columns[index];
    column.append(card);heights[index]=column.offsetHeight;
  }
}

function updateCopyToggle(copy){
  const button=copy.nextElementSibling;
  if(button&&button.getAttribute('aria-expanded')!=='true')button.hidden=copy.scrollHeight<=copy.clientHeight+1;
  // Links outside a collapsed preview must not receive keyboard focus.
  const edge=copy.getBoundingClientRect().bottom;
  for(const link of copy.querySelectorAll('a,button')){
    if(link.getBoundingClientRect().top>=edge)link.tabIndex=-1;
    else link.removeAttribute('tabindex');
  }
}

function togglePostCopy(button){
  const expanded=button.getAttribute('aria-expanded')!=='true';
  const copy=button.previousElementSibling;
  copy.classList.toggle('is-expanded',expanded);
  button.setAttribute('aria-expanded',String(expanded));
  button.textContent=expanded?'收起':'显示更多';
  updateCopyToggle(copy);
}

function changeFeedView(view){
  if(!['stream','gallery'].includes(view)||state.post||isVideoFeed()||['images','long_quote'].includes(state.view)||view===currentFeedView())return;
  const list=$('feed-items');
  const boundary=($('profile-tab-bar')||$('view-header')).getBoundingClientRect?.().bottom||0;
  const anchor=list&&captureFeedAnchor(list,boundary);
  feedView=view;savePreference('feedView',view);syncFeedViewButtons();
  if(pendingReturn===renderSequence)return route();
  if(!list)return;
  feedLayoutObserver?.disconnect?.();
  galleryLayout=undefined;
  list.className=useGallery()?'gallery-wall':'feed-list';
  list.innerHTML=feedCards(postOrder.map(id=>posts.get(id)));
  enhanceFeedEntries(list);
  if(anchor){
    const card=Array.from(list.querySelectorAll('[data-post-id]')).find(node=>node.dataset.postId===anchor.id);
    if(card)archiveScroller().scrollTo(0,archiveScrollTop()+card.getBoundingClientRect().top-anchor.top);
  }
}

function feedAnchorId(row,selector){
  return selector==='[data-media-row]'?row.dataset.mediaRow:
    selector==='[data-profile-task-row]'?row.dataset.profileTaskRow:
    selector==='[data-author-row]'?row.dataset.authorRow:row.dataset.postId;
}
function captureFeedAnchor(list,boundary,limit=window.innerHeight,selector='[data-post-id]'){
  let anchor;
  for(const card of list.querySelectorAll(selector)){
    const {top,bottom}=card.getBoundingClientRect();
    if(bottom<=boundary||top>=limit)continue;
    if(!anchor||Math.abs(top-boundary)<Math.abs(anchor.top-boundary))anchor={id:feedAnchorId(card,selector),top};
  }
  return anchor;
}

// Resource errors do not bubble. Capture them for existing and newly appended cards.
document.addEventListener('error',event=>{
  const image=event.target;
  if(image.tagName!=='IMG')return;
  const {thumbFallback,posterFallback,fallbackApplied}=image.dataset;
  if(fallbackApplied||(!thumbFallback&&!posterFallback))return;
  image.dataset.fallbackApplied='1';
  if(thumbFallback){image.src=thumbFallback;return;}
  const video=document.createElement('video');
  for(const name of ['width','height']){
    const value=image.getAttribute(name);
    if(value!==null)video.setAttribute(name,value);
  }
  video.preload='metadata';
  video.setAttribute('loading','lazy');
  video.setAttribute('aria-hidden','true');
  video.muted=video.playsInline=true;
  video.src=posterFallback;
  image.replaceWith(video);
},true);

document.addEventListener('loadedmetadata',event=>{
  const label=event.target.closest?.('.wall-video')?.querySelector('[data-video-duration]');
  const duration=videoDuration(event.target.duration);
  if(label&&duration)label.textContent=duration;
},true);

function openFeedMedia(id,index=0,filterKind){
  id=String(id);
  filterKind=filterKind||({images:'image',videos:'video'})[state.tab];
  const mediaList=posts.get(id)?.media||[];
  let selected=mediaList[index];
  if(filterKind&&selected?.kind!==filterKind)selected=mediaList.find(media=>media.kind===filterKind);
  if(!selected)return;
  const items=[],openedPosts=new Map(posts);
  let startIndex=0;
  for(const postId of postOrder){
    const post=posts.get(postId);
    for(const media of post.media){
      if(filterKind&&media.kind!==filterKind)continue;
      if(postId===id&&media===selected)startIndex=items.length;
      items.push({url:media.url,kind:media.kind,postId,user:post.user,displayName:post.display_name||post.user,
        content:post.content||'',postedAt:post.posted_at||'',favorite:Boolean(post.favorite),postUrl:post.url});
    }
  }
  document.querySelectorAll('.feed-video video').forEach(video=>video.pause());
  openMedia(items,startIndex,{
    onToggleFavorite:postId=>togglePostFavorite(String(postId),openedPosts.get(String(postId))),
    onOpenAuthor:user=>{closeMedia();return navigate('archive',{user});},
    onOpenPost:postId=>{closeMedia();return navigate(isBookmarkScope()?'favorites':'archive',{post:postId});},
    onEditPost:postId=>editPost(postId,openedPosts.get(String(postId)))
  });
}
function showDetail(id,index=0,filterKind){return openFeedMedia(id,index,filterKind);}

function editPost(id,openedPost){
  id=String(id);
  const post=posts.get(id)||openedPost;
  if(!post)return;
  showEdit('编辑帖子',`<label>标签，用逗号分隔<input id="edit-tags" maxlength="500" value="${esc(post.tags)}"></label>
    <label>备注<textarea id="edit-note" maxlength="4000">${esc(post.note)}</textarea></label>`,
    async()=>{await api('/posts/'+encodeURIComponent(id),'PATCH',{tags:$('edit-tags').value,note:$('edit-note').value});filterTagCache.clear();commandPopular=null;});
}

function pauseFeedAppend(page){
  if(!page)return;
  page.mutations=(page.mutations||0)+1;
  page.appendController?.abort();
  page.appendController=undefined;
  updateFeedFooter();
}

function resumeFeedAppend(page){
  if(!page)return;
  --page.mutations;
  if(feedPage===page)updateFeedFooter();
}

function findPostCard(id){
  return Array.from(document.querySelectorAll('[data-post-id]')).find(card=>card.dataset.postId===id);
}

function adjustAuthorCounts(user,changes){
  const author=rows.get(user);
  if(!author)return;
  const fields={posts:'post_count',media:'media_count',favorites:'favorite_count'};
  for(const [kind,delta] of Object.entries(changes)){
    const field=fields[kind];
    author[field]=Math.max(0,(Number(author[field])||0)+delta);
    const key='author'+kind[0].toUpperCase()+kind.slice(1);
    for(const node of document.querySelectorAll(`[data-author-${kind}]`)){
      if(node.dataset[key]===user)node.textContent=String(author[field]);
    }
  }
}

async function removeFeedPost(id,deleted=false){
  const page=feedPage,post=posts.get(id);
  if(!page||!post)return;
  if(page.video){
    posts.delete(id);postOrder=postOrder.filter(key=>key!==id);
    page.items=page.items.filter(item=>{
      if(item.post_id!==id)return true;
      page.byId.delete(item.media_id);return false;
    });
    for(const card of document.querySelectorAll('.feed-video-entry[data-post-id]'))if(card.dataset.postId===id){
      if(card.contains(document.activeElement))$('main-content').focus({preventScroll:true});
      card.remove();
    }
    total=Math.max(page.items.length,total-(Number(post.media[0]?.video_count)||post.media.length));
    $('feed-empty').hidden=Boolean(page.items.length);
    filterTagCache.clear();commandPopular=null;updateFeedFooter();return;
  }
  posts.delete(id);
  const inPlace=page.infinite||Boolean(state.post);
  if(deleted&&inPlace)adjustAuthorCounts(post.user,{posts:-1,media:-(post.rawMediaCount??post.media.length),favorites:post.favorite?-1:0});
  postOrder=postOrder.filter(key=>key!==id);
  total=Math.max(0,total-1);
  page.nextOffset=Math.max(0,page.nextOffset-1);
  const card=findPostCard(id);
  if(card){
    if(card.contains(document.activeElement))$('main-content').focus({preventScroll:true});
    const animation=!matchMedia('(prefers-reduced-motion: reduce)').matches&&card.animate?.(
      [{opacity:1},{opacity:0,transform:'translateY(-4px)'}],{duration:150,fill:'forwards',easing:'ease-out'}
    );
    if(animation)await animation.finished.catch(()=>{});
    for(const item of card.querySelectorAll('.feed-copy,.wall-card-inner'))feedLayoutObserver?.unobserve?.(item);
    card.remove();
  }
  if(feedPage!==page)return;
  if(!inPlace)return route();
  if(!postOrder.length)$('feed-empty').hidden=false;
  updateFeedFooter();
  filterTagCache.clear();commandPopular=null;
}

async function togglePostFavorite(id,openedPost){
  const post=posts.get(id)||openedPost;
  if(!post)throw Error('帖子已不在当前列表');
  if(postWrites.has(id))throw Error('正在保存，请稍后重试');
  const saved=!post.favorite,page=feedIsBookmarks()&&!state.post?feedPage:undefined;
  postWrites.add(id);
  pauseFeedAppend(page);
  try{
    await api('/posts/'+encodeURIComponent(id),'PATCH',{favorite:saved});
    post.favorite=saved;
    if(openedPost)openedPost.favorite=saved;
    const current=posts.get(id);
    const authors=rows;
    if(current)current.favorite=saved;
    if(feedPage?.video)updateVideoPost(id,{favorite:saved});
    const favoriteFeed=feedIsBookmarks()&&!state.post;
    if(favoriteFeed&&saved&&!current&&feedPage)await route().catch(handleError);
    else if(favoriteFeed&&!saved){
      const activePage=feedPage;
      if(activePage!==page)pauseFeedAppend(activePage);
      try{await removeFeedPost(id);}catch(error){handleError(error);}
      finally{if(activePage!==page)resumeFeedAppend(activePage);}
    }else if(current){
      const button=findPostCard(id)?.querySelector('[data-action="favorite"]');
      if(button){
        button.innerHTML=bookmarkLabel(saved);
        button.setAttribute('aria-pressed',String(saved));
        button.setAttribute('aria-label',saved?'取消收藏':'收藏帖子');
      }
    }
    // A paged refresh already includes the new server-side count.
    if(rows===authors)adjustAuthorCounts(post.user,{favorites:saved?1:-1});
    return saved;
  }finally{postWrites.delete(id);resumeFeedAppend(page);}
}

function showDeletePost(id){
  const post=posts.get(id),dialog=$('delete-post-dialog');
  if(!post||postWrites.has(id)||postWrites.has(deletePostId)||dialog.open)return;
  deletePostId=id;
  $('delete-post-target').textContent=`@${post.user} 的帖子`;
  dialog.showModal();
}
function confirmDeletePost(id){return showDeletePost(String(id));}

async function submitDeletePost(event){
  event.preventDefault();
  const id=deletePostId,dialog=$('delete-post-dialog'),button=event.submitter,cancel=$('delete-post-cancel'),page=feedPage;
  if(!id||!dialog.open||postWrites.has(id))return;
  postWrites.add(id);button.disabled=cancel.disabled=true;
  pauseFeedAppend(page);
  try{
    const result=await api('/posts/'+encodeURIComponent(id),'DELETE');
    dialog.close();
    deletePostId='';
    toast(archiveDeleteMessage(result));
    const activePage=feedPage;
    if(activePage!==page)pauseFeedAppend(activePage);
    try{await Promise.all([removeFeedPost(id,true),overview().catch(()=>{})]);}
    finally{if(activePage!==page)resumeFeedAppend(activePage);}
  }catch(error){handleError(error);}
  finally{button.disabled=cancel.disabled=false;postWrites.delete(id);resumeFeedAppend(page);}
}

async function showShare(id){
  let p=posts.get(id);if(!p)return;
  if(feedPage?.video){
    const data=await api('/posts?'+new URLSearchParams({post:id,limit:'1',include_bloggers:'false'}));
    p=data.items?.find(post=>String(post.id)===id)||p;
  }
  const share=await api('/posts/'+id+'/share');
  $('share-content').innerHTML=`<p class="muted">${esc(p.display_name||p.user)} 的帖子</p><button class="share-option" data-action="share-archive" data-id="${id}" ${!share.enabled?'disabled':''}>${icon('external')}<span>${share.active?'复制外网分享链接':'分享本站帖子'}<small>生成独立页面，接收方无需登录</small></span></button><button class="share-option" data-action="share-original" data-id="${id}">${icon('external')}<span>复制 X 原帖链接</span></button>${share.active?`<label class="share-link-label">外网分享链接<input id="public-share-link" readonly value="${esc(share.url)}" aria-label="外网分享链接"></label><button class="text-button danger" data-action="stop-sharing" data-id="${id}">停止本站分享</button>`:!share.enabled?'<p class="muted small">外网分享入口尚未连接。</p>':''}${p.media.length?`<div class="share-files"><h3>保存媒体文件</h3><p class="muted small">下载原文件后可发送到其他应用。</p>${p.media.map((m,i)=>`<a class="share-file" href="${esc(m.url)}?download=true" download>${icon('download')}${m.kind==='video'?'视频':'图片'} ${i+1}</a>`).join('')}</div>`:''}`;
  if(!$('share-dialog').open)$('share-dialog').showModal();
  if($('public-share-link'))$('public-share-link').onclick=event=>event.target.select();
}
