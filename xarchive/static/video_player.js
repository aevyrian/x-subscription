(function (host) {
  'use strict';

  const apiRoot = '/api/v1';
  const queryFields = ['q', 'user', 'post', 'favorite', 'tag', 'tags', 'tags_mode', 'has_note', 'date_from',
    'date_to', 'orientation', 'min_duration', 'max_duration', 'min_size', 'collection_id', 'order', 'seed',
    'view', 'include_replies'];
  const mediaPath = id => apiRoot + '/media/' + encodeURIComponent(id);
  const mediaId = value => /^[1-9]\d*$/.test(String(value ?? '')) ? String(value) : null;
  const localURL = value => typeof value === 'string' && /^\/(?![\\/])[^\\\u0000-\u0020]*$/.test(value) ? value : '';
  const postLink = value => {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  };

  function normalizeVideo(item, post = item.post ?? item) {
    // Flat video DTOs identify the attachment by media ID and use kind for the post.
    const rawId = item.media_id ?? item.mediaId ?? (item.kind === 'video' ? item.id : null);
    const id = mediaId(typeof rawId === 'number' && !Number.isSafeInteger(rawId)
      ? item.url?.match?.(/^\/api\/v1\/media\/(\d+)(?:[?#]|$)/)?.[1] : rawId);
    if (!id || Number(item.size ?? 1) <= 0) return null;
    const postKind = item.postKind ?? (item.kind !== 'video' ? item.kind : undefined) ?? (post !== item ? post.kind : undefined);
    return {
      ...item, kind:'video', postKind, media_id:id,
      post_id:String(item.post_id ?? item.postId ?? (post === item ? '' : post.id) ?? ''),
      text:post.text ?? post.content ?? item.text ?? item.content ?? '',
      quote:post.quote ?? post.quote_ref ?? post.quoted_post ?? item.quote ?? item.quote_ref,
      user:post.user ?? item.user, display_name:post.display_name ?? item.display_name,
      published_at:post.published_at ?? post.posted_at ?? item.published_at,
      note:post.note ?? item.note ?? '', favorite:Boolean(post.favorite ?? item.favorite),
      source_url:postLink(post.source_url ?? (post !== item ? post.url : null) ?? item.source_url ?? item.post_url),
      url:localURL(item.url) || mediaPath(id), poster_url:localURL(item.poster_url)
    };
  }

  function unpack(items) {
    return (Array.isArray(items) ? items : []).flatMap(item => {
      if (!item || typeof item !== 'object') return [];
      if (Array.isArray(item.media)) return item.media.filter(m => m?.kind === 'video').map(m => normalizeVideo(m, item)).filter(Boolean);
      return [normalizeVideo(item)].filter(Boolean);
    });
  }

  function createPagedVideos({ fetch = host.fetch?.bind(host), filters = {}, items = [], nextCursor, limit = 24, signal } = {}) {
    const list = [], seen = new Set(), cursors = new Set();
    const query = new URLSearchParams({limit:String(limit)});
    for (const key of queryFields) {
      const value = filters[key];
      if (value !== undefined && value !== null && value !== '' && value !== false) query.set(key, value);
    }
    let endpoint = '/media/videos', cursor = nextCursor, pending, pagesLoaded = 0;
    let fingerprint = '';
    const append = rows => {
      for (const row of unpack(rows)) if (!seen.has(row.media_id)) {
        seen.add(row.media_id);
        list.push(row);
      }
    };
    append(items);

    function load() {
      if (pending) return pending;
      if (cursor === null) return Promise.resolve(list);
      pending = (async () => {
        const page = new URLSearchParams(query);
        if (cursor !== undefined) {
          if (endpoint === '/media/feed' && typeof cursor === 'string' && /^offset:\d+$/.test(cursor)) page.set('offset', cursor.slice(7));
          else page.set('cursor', cursor);
        }
        if (endpoint === '/media/feed') page.set('kind', 'video');
        let result = await fetch(apiRoot + endpoint + '?' + page, { credentials:'same-origin', signal });
        // Older routers can interpret /videos as a numeric media identifier and respond 422.
        if (endpoint === '/media/videos' && ([404, 405, 501].includes(result.status) || result.status === 422 && cursor === undefined)) {
          endpoint = '/media/feed';
          page.set('kind', 'video');
          result = await fetch(apiRoot + endpoint + '?' + page, { credentials:'same-origin', signal });
        }
        if (!result.ok) throw Error(result.status === 401 ? '登录后才能查看归档视频。' : '视频列表加载失败，可以重试。');
        const data = await result.json();
        if (signal?.aborted) signal.throwIfAborted();
        if (!Array.isArray(data?.items)) throw Error('视频列表返回格式不正确。');
        const incoming = data.query_fingerprint ?? data.queryFingerprint;
        if (fingerprint && incoming && incoming !== fingerprint) throw Error('视频筛选已改变，请重新打开连播。');
        fingerprint ||= incoming || '';
        if (data.seed) query.set('seed', data.seed);
        let next = data.next_cursor ?? data.nextCursor;
        // Offset-only older media feeds still advance by server rows, not by deduplicated videos.
        if (next == null && endpoint === '/media/feed') {
          const offset = Number(page.get('offset') ?? 0) + data.items.length;
          const nextOffset = data.next_offset ?? data.nextOffset ?? (data.items.length && data.total > offset ? offset : null);
          if (nextOffset != null) next = 'offset:' + nextOffset;
        }
        if (data.has_more === false || next === '' || next == null) next = null;
        if (next !== null) next = String(next);
        if (next !== null && (next === cursor || cursors.has(next))) throw Error('视频分页游标重复，请重试。');
        if (cursor !== undefined) cursors.add(cursor);
        append(data.items);
        cursor = next;
        pagesLoaded++;
        return list;
      })().finally(() => { pending = null; });
      return pending;
    }
    // Keep a single in-flight lookahead even if advancing and rendering at the same time.
    function prefetch(index) {
      return cursor !== null && index >= list.length - 2 ? load() : Promise.resolve(list);
    }
    async function move(index, direction) {
      if (direction < 0) return Math.max(0, index - 1);
      while (index + 1 >= list.length && cursor !== null) await load();
      return index + 1 < list.length ? index + 1 : index;
    }
    return { get items() { return list.slice(); }, get cursor() { return cursor; }, get pagesLoaded() { return pagesLoaded; },
      get hasMore() { return cursor !== null; }, load, prefetch, move };
  }

  function keyAction(event) {
    if (event.key === 'Escape') return 'close';
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return null;
    switch ((event.key || '').toLowerCase()) {
      case 'arrowup': case 'k': return -1;
      case 'arrowdown': case 'j': return 1;
      case ' ': case 'spacebar':
        return event.target?.closest?.('button, a, summary, video') ? null : 'toggle';
      default: return null;
    }
  }

  function swipeDirection(start, end) {
    if (!start || !end) return 0;
    const x = end[0] - start[0], y = end[1] - start[1];
    return Math.abs(y) >= 48 && Math.abs(y) > Math.abs(x) * 1.25 ? -Math.sign(y) : 0;
  }

  const posterProbes = new WeakMap();
  function applyPoster(video, item, { Image = host.Image, onState = () => {} } = {}) {
    const token = {};
    posterProbes.set(video, token);
    const fallback = () => {
      if (posterProbes.get(video) !== token) return;
      video.removeAttribute('poster');
      onState('fallback');
    };
    const poster = localURL(item.poster_url);
    if (!poster) { fallback(); return 'fallback'; }
    video.setAttribute('poster', poster);
    onState('poster');
    if (Image) {
      const probe = new Image();
      probe.onerror = fallback;
      probe.src = poster;
    }
    return 'poster';
  }

  async function requestReelFullscreen(node, document) {
    const request = node.requestFullscreen ?? node.webkitRequestFullscreen;
    try {
      if (typeof request !== 'function' || document.fullscreenEnabled === false && !node.webkitRequestFullscreen) {
        return { mode:'overlay', message:'当前浏览器不支持容器全屏，已使用站内沉浸模式。' };
      }
      await request.call(node);
      if ((document.fullscreenElement ?? document.webkitFullscreenElement) === node) return { mode:'fullscreen', message:'' };
    } catch { /* Browser denied fullscreen, but playback can continue in the overlay. */ }
    return { mode:'overlay', message:'未能进入浏览器全屏，已使用站内沉浸模式。' };
  }

  function setTime(video, time) {
    if (!video || !Number.isFinite(time) || time < 0) return;
    const seek = () => {
      try { video.currentTime = Number.isFinite(video.duration) ? Math.min(video.duration, time) : time; }
      catch { /* Seek may be unavailable for this media file. */ }
    };
    if (video.readyState) seek();
    else {
      seek();
      if (time && video.preload === 'none') video.preload = 'metadata';
      video.addEventListener('loadedmetadata', seek, {once:true});
    }
  }

  function restorePlayback({ mediaId, originId, time, left, top, scroller, trigger, findItem, fallbackFocus, restorePosition = true }) {
    const card = findItem?.(mediaId);
    const player = card?.matches?.('video') ? card : card?.querySelector?.('video');
    setTime(player, time);
    if (restorePosition) {
      const origin = trigger?.isConnected ? null : originId === mediaId ? card : findItem?.(originId);
      const focus = trigger?.isConnected ? trigger :
        origin?.querySelector?.('[data-x-video-fullscreen]') || card?.querySelector?.('[data-x-video-fullscreen]') || fallbackFocus;
      focus?.focus?.({preventScroll:true});
      scroller?.scrollTo?.({left, top, behavior:'instant'});
    }
    return Boolean(card);
  }

  function make(document, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(document, text, fn) {
    const node = make(document, 'button', 'x-control', text);
    node.type = 'button';
    node.addEventListener('click', fn);
    return node;
  }

  function addVideo(document, item, muted, onError, preload = 'metadata') {
    const frame = make(document, 'div', 'x-video-frame');
    frame.classList.toggle('is-portrait', item.orientation === 'portrait' || item.width > 0 && item.height > item.width);
    const video = make(document, 'video');
    const missing = make(document, 'span', 'x-video-placeholder', '视频');
    missing.setAttribute('aria-hidden', 'true');
    video.controls = true;
    video.playsInline = true;
    video.muted = muted;
    video.preload = preload;
    video.setAttribute('aria-label', '归档视频');
    video.addEventListener('loadeddata', () => { missing.hidden = true; });
    video.addEventListener('playing', () => { missing.hidden = true; });
    video.addEventListener('error', onError);
    applyPoster(video, item, { Image:document.defaultView?.Image, onState:state => {
      if (!video.readyState || state === 'poster') missing.hidden = state !== 'fallback';
    }});
    video.src = item.url;
    frame.append(video, missing);
    return {frame, video};
  }

  function mountInline(container, raw, { player, openOptions, muted = true, onError = () => {}, onPlay } = {}) {
    const item = normalizeVideo(raw);
    if (!item) throw Error('没有可播放的视频附件。');
    const document = container.ownerDocument;
    container.dataset.xVideoMediaId = item.media_id;
    container.classList.add('x-video-inline');
    const {frame, video} = addVideo(document, item, muted, () => {
      status.textContent = '视频无法播放，请尝试下载原文件。';
      onError(item);
    }, 'none');
    const status = make(document, 'p', 'x-video-status');
    status.setAttribute('role','status');
    const controls = make(document, 'div', 'x-video-inline-actions');
    const fullscreen = player && button(document, '全屏连播', event => {
      const options = typeof openOptions === 'function' ? openOptions(item) : openOptions;
      player.open({...options, item, trigger:event.currentTarget, time:video.currentTime, muted:video.muted, play:!video.paused || !video.currentTime});
    });
    if (fullscreen) {
      fullscreen.dataset.xVideoFullscreen = '';
      controls.append(fullscreen);
    }
    video.addEventListener('play', () => {
      for (const other of document.querySelectorAll('.x-video-inline video')) if (other !== video) other.pause();
      status.textContent = '';
      onPlay?.(item, video);
    });
    container.append(frame, controls, status);
    return {video, fullscreen, destroy() {
      video.pause(); frame.remove(); controls.remove(); status.remove();
      if (!container.querySelector('.x-video-frame')) {
        delete container.dataset.xVideoMediaId;
        container.classList.remove('x-video-inline');
      }
    }};
  }

  function createPlayer(options = {}) {
    const document = options.document ?? host.document;
    const window = document.defaultView ?? host;
    const mount = options.mount ?? document.body;
    const fetch = options.fetch ?? host.fetch.bind(host);
    const thumbs = () => [...document.querySelectorAll('[data-x-video-media-id]')];
    const fullscreenElement = () => document.fullscreenElement ?? document.webkitFullscreenElement;
    let active = null;
    async function json(path, init) {
      const res = await fetch(apiRoot + path, {credentials:'same-origin', ...init});
      if (!res.ok) throw Error(res.status === 401 ? '登录后才能更新归档。' : '请求未成功，请重试。');
      return res.json();
    }

    function open({ item:raw, items, mediaId: requested, nextCursor, filters, trigger = document.activeElement,
      time = 0, muted = true, play = true, fullscreen = true, limit, canRestore,
      scroller = options.scroller ?? trigger?.closest?.('.x-shell > main, .x-main') ?? window } = {}) {
      if (active) close();
      const first = raw && normalizeVideo(raw);
      const originId = mediaId(requested ?? first?.media_id);
      const abort = new AbortController();
      const queue = createPagedVideos({fetch,filters,items,nextCursor,limit,signal:abort.signal});
      const overlay = make(document, 'section', 'x-reel-overlay');
      overlay.dataset.xReel = '';
      overlay.setAttribute('role','dialog');
      overlay.setAttribute('aria-modal','true');
      overlay.setAttribute('aria-label','视频连播');
      overlay.tabIndex = -1;
      const stage = make(document, 'div', 'x-reel-stage');
      const screen = make(document, 'div', 'x-reel-screen');
      const toolbar = make(document, 'div', 'x-reel-controls');
      const status = make(document, 'p', 'x-reel-status');
      const notice = make(document, 'p', 'x-reel-notice');
      status.setAttribute('role','status');
      notice.setAttribute('role','status');
      const side = make(document, 'aside', 'x-reel-side');
      side.setAttribute('aria-label','原帖和视频操作');
      side.hidden = window.matchMedia?.('(max-width: 640px)').matches ?? false;
      overlay.classList.toggle('is-stage-only', side.hidden);
      const startIndex = originId ? queue.items.findIndex(item => item.media_id === originId) : queue.items.length ? 0 : -1;
      const session = {
        overlay, stage, screen, status, notice, side, queue, abort, trigger, scroller, originId, first, nextCursor, canRestore,
        index:startIndex, player:null, current:null, play, muted, native:false, moving:false, resolving:true,
        left:scroller.scrollX ?? scroller.scrollLeft ?? 0, top:scroller.scrollY ?? scroller.scrollTop ?? 0,
        times:new Map(originId ? [[originId,time]] : []), patches:new Map(), details:new Map()
      };
      active = session;

      function show(msg) { if (active === session) status.textContent = msg; }
      function handleFullscreen(result) {
        if (active !== session) {
          if (fullscreenElement() === overlay) exitFullscreen();
          return;
        }
        session.native = result.mode === 'fullscreen' || fullscreenElement() === overlay;
        notice.textContent = session.native ? '' : result.message;
        enter.hidden = session.native;
      }
      const exit = button(document, '关闭连播', close);
      const enter = button(document, '浏览器全屏', () => requestReelFullscreen(overlay,document).then(handleFullscreen));
      const previous = button(document, '上一条', () => step(-1));
      const next = button(document, '下一条', () => step(1));
      const toggle = button(document, '原帖和操作', () => {
        side.hidden = !side.hidden;
        overlay.classList.toggle('is-stage-only', side.hidden);
        toggle.setAttribute('aria-expanded', String(!side.hidden));
        if (!side.hidden && session.current && !session.current.quote) loadDetails(session.current);
      });
      toggle.setAttribute('aria-expanded', String(!side.hidden));
      const counter = make(document, 'span', 'x-reel-count');
      toolbar.append(exit, enter, previous, next, toggle, counter);
      stage.append(screen, toolbar, notice, status);
      overlay.append(stage, side);
      mount.append(overlay);
      session.inert = [];
      for (let child = overlay; child && child !== document.body; child = child.parentElement) {
        for (const sibling of child.parentElement?.children || []) {
          if (sibling === child || sibling.inert) continue;
          session.inert.push(sibling);
          sibling.inert = true;
        }
      }
      for (const card of thumbs()) card.querySelector('video')?.pause();
      exit.focus({preventScroll:true});
      if (fullscreen) requestReelFullscreen(overlay, document).then(handleFullscreen);

      function updateNav() {
        const size = queue.items.length;
        const loading = session.resolving || session.moving;
        previous.disabled = loading || session.index < 1;
        next.disabled = loading || session.index < 0 || (!queue.hasMore && session.index >= size - 1);
        counter.textContent = session.index < 0 ? '' : (session.index + 1) + ' / ' + size + (queue.hasMore ? '+' : '');
      }
      function remember() {
        if (!session.player || !session.current) return;
        session.times.set(session.current.media_id, session.player.currentTime);
        session.muted = session.player.muted;
        session.play = !session.player.paused || session.player.ended;
        session.player.pause();
      }
      function playVideo(video) {
        try {
          return Promise.resolve(video.play()).catch(() => {
            if (video === session.player) show('未能自动播放，请使用视频播放按钮。');
          });
        } catch { show('未能自动播放，请使用视频播放按钮。'); }
      }
      function redraw(item) {
        const old = session.current;
        session.current = item;
        if (old?.media_id !== item.media_id) {
          const wasPlaying = session.play;
          const {frame, video} = addVideo(document, item, session.muted, () => {
            if (video === session.player) show('此视频无法播放，可下载原文件或切到下一条。');
          });
          session.player = video;
          screen.replaceChildren(frame);
          setTime(video, session.times.get(item.media_id));
          video.addEventListener('playing', () => { if (video === session.player) show(''); });
          video.addEventListener('ended', () => {
            if (active === session && video === session.player && options.autoNext !== false) step(1);
          });
          if (wasPlaying) playVideo(video);
        }
        paintSide(item);
        if (!side.hidden && !item.quote) loadDetails(item);
        updateNav();
      }
      async function loadDetails(item) {
        if (!item.post_id || session.details.has(item.post_id)) return;
        session.details.set(item.post_id, null);
        try {
          const post = options.loadPost ? await options.loadPost(item,abort.signal) : (
            await json('/posts?' + new URLSearchParams({post:item.post_id, include_bloggers:'false', limit:'1'}), {signal:abort.signal})
          ).items?.find(p => String(p.id) === item.post_id);
          if (post) {
            session.details.set(item.post_id, post);
            if (active === session && session.current?.post_id === item.post_id) session.paintPost?.();
          }
        } catch { session.details.delete(item.post_id); }
      }
      function paintSide(item) {
        const patch = session.patches.get(item.post_id) || {};
        const post = {...item, ...patch};
        const heading = make(document,'h2','',post.display_name || (post.user ? '@'+post.user : '原帖'));
        const date = make(document,'p','x-reel-meta',post.published_at || '');
        const text = make(document,'p','x-reel-text');
        const quote = make(document,'blockquote','x-reel-quote');
        session.paintPost = () => {
          const detail = session.details.get(item.post_id);
          const ref = detail?.quote ?? detail?.quote_ref ?? detail?.quoted_post ?? post.quote;
          text.textContent = detail?.text ?? detail?.content ?? post.text ?? '';
          quote.replaceChildren();
          quote.hidden = !ref;
          if (ref) {
            quote.append(make(document,'strong','',typeof ref === 'object' && (ref.display_name || ref.user) || '引用原帖'));
            quote.append(make(document,'p','',typeof ref === 'string' ? ref :
              ref.unavailable ? '引用原帖已删除或不可见。' : ref.text || ref.content || '引用正文未收录。'));
            const link = postLink(ref.source_url ?? ref.url);
            if (link && !ref.unavailable) {
              const a = make(document,'a','','打开引用原帖');
              a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer';
              quote.append(a);
            }
          }
        };
        session.paintPost();
        const noteBox = make(document,'label','x-field','私人备注');
        const note = make(document,'textarea');
        note.maxLength = 4000;
        note.rows = 3;
        note.value = post.note || '';
        noteBox.append(note);
        const actions = make(document,'div','x-reel-actions');
        const feedback = make(document,'p','x-video-status');
        feedback.setAttribute('role','status');
        let saving = false;
        const save = button(document,'保存备注', () => commit({note:note.value}));
        const bookmark = button(document,post.favorite ? '移除书签' : '加入书签', () => commit({favorite:!post.favorite}));
        bookmark.setAttribute('aria-pressed',String(post.favorite));
        const target = postLink(post.source_url);
        const original = button(document,'复制原链', async () => {
          try {
            if (options.copyText) {
              const result = await options.copyText(target);
              if (result === false || result?.status && result.status !== 'copied') throw Error();
            } else if (window.navigator?.clipboard) await window.navigator.clipboard.writeText(target);
            else throw Error();
            feedback.textContent = '已复制原帖链接。';
          } catch {
            const field = make(document,'input');
            field.readOnly = true; field.value = target;
            field.setAttribute('aria-label','原帖链接，手动复制');
            feedback.replaceChildren(document.createTextNode('无法自动复制，请手动复制。'), field);
            field.select();
          }
        });
        original.disabled = !target;
        const source = make(document,'a','x-control','打开 X 原帖');
        if (target) { source.href = target; source.target = '_blank'; source.rel = 'noopener noreferrer'; }
        const download = make(document,'a','x-control','下载原文件');
        download.href = mediaPath(item.media_id) + '?download=1';
        download.download = '';
        save.disabled = bookmark.disabled = !item.post_id;
        async function commit(fields) {
          if (saving) return;
          saving = true;
          save.disabled = bookmark.disabled = true;
          try {
            await json('/posts/' + encodeURIComponent(item.post_id), {
              method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(fields)
            });
            const applied = {...session.patches.get(item.post_id), ...fields};
            session.patches.set(item.post_id, applied);
            for (const row of queue.items) if (row.post_id === item.post_id) Object.assign(row,fields);
            Object.assign(post,fields);
            feedback.textContent = '已保存。';
            bookmark.textContent = post.favorite ? '移除书签' : '加入书签';
            bookmark.setAttribute('aria-pressed',String(post.favorite));
            options.onPostChange?.(item.post_id, fields);
            if (active === session && session.current?.post_id === item.post_id && session.current !== item) paintSide(session.current);
          } catch (error) { feedback.textContent = error.message || '暂时无法保存。'; }
          finally { saving = false; save.disabled = bookmark.disabled = false; }
        }
        actions.append(save,bookmark,original,download);
        if (target) actions.append(source);
        side.replaceChildren(heading,date,text,quote,noteBox,actions,feedback);
      }

      function lookahead() {
        queue.prefetch(session.index).then(() => { if (active === session) updateNav(); }, error => show(error.message));
      }
      async function step(direction) {
        if (active !== session || session.moving || session.resolving || session.index < 0) return;
        session.moving = true;
        show('');
        updateNav();
        try {
          const index = await queue.move(session.index,direction);
          if (active !== session) return;
          if (index !== session.index) {
            remember();
            session.index = index;
            redraw(queue.items[index]);
            lookahead();
          } else show(direction > 0 ? '已经是最后一条视频。' : '已经是第一条视频。');
        } catch (error) { show(error.message || '加载失败，请再试。'); }
        finally { session.moving = false; if (active === session) updateNav(); }
      }
      let wheelAt = -Infinity, touchStart;
      session.key = event => {
        if (event.key === 'Tab') {
          const nodes = [...overlay.querySelectorAll('button:not([disabled]), a[href], :is(input,textarea,select):not([disabled]), video[controls]')]
            .filter(node => !node.closest('[hidden]'));
          const first = nodes[0], last = nodes.at(-1);
          if (first && event.shiftKey && (document.activeElement === first || document.activeElement === overlay)) {
            event.preventDefault(); last.focus();
          } else if (last && !event.shiftKey && document.activeElement === last) {
            event.preventDefault(); first.focus();
          }
          return;
        }
        const action = keyAction(event);
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        if (action === 'close') {
          if (fullscreenElement() === overlay) exitFullscreen();
          else close();
        }
        else if (action === 'toggle' && session.player) {
          if (session.player.paused) playVideo(session.player); else session.player.pause();
        } else if (typeof action === 'number') step(action);
      };
      session.fullscreenChange = () => {
        if (fullscreenElement() === overlay) {
          session.native = true;
          enter.hidden = true;
          notice.textContent = '';
        } else if (session.native) {
          session.native = false;
          enter.hidden = false;
        }
      };
      document.addEventListener('keydown',session.key,true);
      document.addEventListener('fullscreenchange',session.fullscreenChange);
      document.addEventListener('webkitfullscreenchange',session.fullscreenChange);
      screen.addEventListener('wheel', event => {
        const now = window.performance?.now() ?? Date.now();
        if (event.ctrlKey || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
        event.preventDefault();
        if (Math.abs(event.deltaY) >= 8 && now - wheelAt >= 400) {
          wheelAt = now;
          step(Math.sign(event.deltaY));
        }
      }, {passive:false});
      screen.addEventListener('touchstart', event => {
        const t = event.touches[0];
        const edge = session.player?.getBoundingClientRect().bottom;
        touchStart = event.touches.length === 1 && t && !(event.target === session.player && edge - t.clientY < 48)
          ? [t.clientX,t.clientY] : null;
      }, {passive:true});
      screen.addEventListener('touchend', event => {
        const t = event.changedTouches[0];
        const direction = swipeDirection(touchStart,t && [t.clientX,t.clientY]);
        touchStart = null;
        if (direction) step(direction);
      }, {passive:true});
      screen.addEventListener('touchcancel', () => { touchStart = null; });
      const initial = queue.items[startIndex] ?? first;
      if (initial) redraw(initial);
      else show('正在加载视频…');
      const ready = (async () => {
        try {
          while (session.index < 0 && queue.hasMore) {
            await queue.load();
            if (active !== session) return;
            session.index = originId ? queue.items.findIndex(row => row.media_id === originId) : queue.items.length ? 0 : -1;
          }
          if (session.index >= 0) {
            const item = queue.items[session.index];
            if (session.current?.media_id !== item.media_id) remember();
            redraw(item);
            lookahead();
          } else if (initial) show('当前视频不在这组筛选结果内，仍可播放原文件。');
          else show('没有匹配的视频。');
        } catch (error) { show(error.message || '加载失败，请重新打开连播。'); }
        finally { session.resolving = false; if (active === session) updateNav(); }
      })();
      return ready;
    }

    function exitFullscreen() {
      try { return Promise.resolve((document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document)).catch(() => {}); }
      catch { return Promise.resolve(); /* Removing the overlay also exits its browser fullscreen. */ }
    }

    function close({ restore = true } = {}) {
      const session = active;
      if (!session) return;
      active = null;
      session.abort.abort();
      document.removeEventListener('keydown',session.key,true);
      document.removeEventListener('fullscreenchange',session.fullscreenChange);
      document.removeEventListener('webkitfullscreenchange',session.fullscreenChange);
      const current = session.current;
      const time = session.player?.currentTime ?? 0;
      session.player?.pause();
      const exiting = fullscreenElement() === session.overlay ? exitFullscreen() : null;
      session.overlay.remove();
      for (const node of session.inert) node.inert = false;
      if (!restore) return;
      const findItem = options.findItem ?? (id => thumbs().find(node => node.dataset.xVideoMediaId === id));
      const position = { mediaId:current?.media_id ?? session.originId, originId:session.originId, time,
        scroller:session.scroller,left:session.left,top:session.top,trigger:session.trigger,findItem,
        fallbackFocus:options.fallbackFocus };
      const restoreOriginal = () => {
        if (active || session.canRestore?.() === false) return;
        const found = restorePlayback(position);
        options.onRestore?.({...position,found,item:current,items:session.queue.items,
          cursor:session.queue.cursor,entryCursor:session.nextCursor,pagesLoaded:session.queue.pagesLoaded});
      };
      if (exiting) exiting.then(restoreOriginal);
      else restoreOriginal();
    }
    return { open, close, destroy:() => close({restore:false}), get current() { return active?.current ?? null; } };
  }

  const api = { createPagedVideos, createPlayer, mountInline, applyPoster, keyAction, swipeDirection, requestReelFullscreen, restorePlayback };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window === 'object') window.XArchiveVideoPlayer = api;
})(globalThis);
