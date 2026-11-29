'use strict';

(() => {
  const paths = {
    close: 'M6 6l12 12M18 6 6 18', prev: 'm15 5-7 7 7 7', next: 'm9 5 7 7-7 7',
    plus: 'M12 5v14M5 12h14', minus: 'M5 12h14',
    info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v6m0-10h.01',
    download: 'M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4',
    favorite: 'm12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.9L12 3Z',
    edit: 'm14 6 4 4M4 20l1-4 11-11a2.8 2.8 0 0 1 4 4L9 20H4Z',
    post: 'M6 3h12v18H6zM9 8h6m-6 4h6m-6 4h4',
    source: 'M13 5h6v6m0-6-8 8m-2-7H5v13h13v-4'
  };
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + paths[name] + '"/></svg>';
  const button = (name, label, attrs = '') => '<button type="button" class="viewer-' + name +
    '" aria-label="' + label + '" title="' + label + '" ' + attrs + '>' + icon(name) + '</button>';
  const dialog = document.createElement('dialog');
  dialog.className = 'media-viewer';
  dialog.setAttribute('aria-label', '媒体查看器');
  dialog.innerHTML = [
    '<div class="viewer-toolbar viewer-glass">',
    button('close', '关闭查看器 (Esc)', 'autofocus'),
    '<span class="viewer-count" role="status"></span>',
    '<div class="viewer-tools"><button type="button" class="viewer-info-toggle" aria-label="展开正文 (I)" title="展开正文 (I)" aria-controls="viewer-full-text" aria-expanded="false">' + icon('info') + '</button>',
    '<a class="viewer-download" aria-label="下载原文件" title="下载原文件" download>' + icon('download') + '<span>原文件</span></a></div>',
    '</div>',
    '<div class="viewer-frame"><div class="viewer-stage"></div>',
    '<div class="viewer-navigation" role="group" aria-label="切换媒体">' + button('prev', '上一项') + button('next', '下一项') + '</div></div>',
    '<footer class="viewer-footer">',
    '<div class="viewer-zoom viewer-glass" role="group" aria-label="图片缩放">',
    '<button type="button" class="viewer-zoom-out" title="缩小 (-)" aria-label="缩小">' + icon('minus') + '</button>',
    '<button type="button" class="viewer-zoom-reset" title="恢复原始大小 (0)">100%</button>',
    '<button type="button" class="viewer-zoom-in" title="放大 (+)" aria-label="放大">' + icon('plus') + '</button></div>',
    '<section class="viewer-info viewer-glass" aria-label="帖子信息" hidden>',
    '<div class="viewer-byline"><button type="button" class="viewer-author"></button><span class="viewer-author-text"></span><time class="viewer-date"></time></div>',
    '<button type="button" class="viewer-excerpt" aria-label="展开完整正文" aria-controls="viewer-full-text" aria-expanded="false"></button>',
    '<p class="viewer-content" id="viewer-full-text" tabindex="0" hidden></p>',
    '<div class="viewer-actions">',
    '<button type="button" class="viewer-favorite" aria-pressed="false">' + icon('favorite') + '<span>收藏</span></button>',
    '<button type="button" class="viewer-edit">' + icon('edit') + '备注/标签</button>',
    '<button type="button" class="viewer-post">' + icon('post') + '帖子详情</button>',
    '<a class="viewer-source" target="_blank" rel="noopener noreferrer">' + icon('source') + '原帖链接</a>',
    '</div></section><p class="viewer-feedback" role="status"></p></footer>'
  ].join('');
  document.body.append(dialog);

  const q = name => dialog.querySelector('.viewer-' + name);
  const stage = q('stage');
  const zoom = q('zoom');
  const zoomReset = q('zoom-reset');
  const zoomOut = q('zoom-out');
  const zoomIn = q('zoom-in');
  const info = q('info');
  const infoToggle = q('info-toggle');
  const content = q('content');
  const excerpt = q('excerpt');
  const author = q('author');
  const date = q('date');
  const favorite = q('favorite');
  const favoriteLabel = favorite.querySelector('span');
  const actionBar = q('actions');
  const source = q('source');
  const download = q('download');
  const feedback = q('feedback');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const minScale = 1;
  const maxScale = 5;

  let session = null;
  let returnFocus = null;
  let media = null, pointer = null, transformAnimation = null;
  let expanded = false, scale = minScale, x = 0, y = 0;
  const current = () => session?.items[session.index];
  const hasPost = id => id != null && id !== '';
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function postLink(value) {
    if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return '';
    try {
      const url = new URL(value);
      return url.origin === 'https://x.com' && !url.username && !url.password &&
        /^\/(?:[\w]{1,15}|i\/web)\/status\/\d{1,25}(?:\/(?:photo|video)\/\d+)?\/?$/.test(url.pathname)
        ? url.href : '';
    } catch { return ''; }
  }

  function downloadLink(value) {
    try {
      const url = new URL(value, location.href);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
      url.searchParams.set('download', 'true');
      return url.href;
    } catch { return ''; }
  }

  function setLink(anchor, href) {
    anchor.hidden = !href;
    if (href) anchor.href = href;
    else anchor.removeAttribute('href');
  }

  function renderExpansion() {
    const hasContent = Boolean(content.textContent);
    content.hidden = !hasContent || !expanded;
    excerpt.hidden = !hasContent || expanded;
    infoToggle.hidden = !hasContent;
    infoToggle.setAttribute('aria-expanded', String(hasContent && expanded));
    excerpt.setAttribute('aria-expanded', String(hasContent && expanded));
    const label = (expanded ? '收起正文' : '展开正文') + ' (I)';
    infoToggle.setAttribute('aria-label', label);
    infoToggle.title = label;
  }

  function toggleInfo() {
    if (infoToggle.hidden) return;
    const previous = document.activeElement;
    expanded = !expanded;
    renderExpansion();
    if (previous === content && content.hidden) infoToggle.focus();
  }

  function renderFavorite() {
    const item = current();
    favorite.hidden = !hasPost(item.postId) || typeof session.options.onToggleFavorite !== 'function';
    favorite.disabled = session.pending.has(String(item.postId));
    favorite.setAttribute('aria-pressed', String(Boolean(item.favorite)));
    favoriteLabel.textContent = item.favorite ? '已收藏' : '收藏';
  }

  function renderInfo(item) {
    const {postId, user, displayName, postedAt} = item;
    const show = Boolean(user || item.content || hasPost(postId));
    info.hidden = !show;
    const handle = user ? '@' + String(user).replace(/^@/, '') : '';
    const byline = [...new Set([displayName, handle].filter(Boolean))].join(' ');
    author.hidden = !user || typeof session.options.onOpenAuthor !== 'function';
    const authorText = q('author-text');
    author.textContent = authorText.textContent = byline;
    authorText.hidden = !author.hidden || !byline;
    date.hidden = !postedAt;
    date.dateTime = postedAt ? String(postedAt) : '';
    date.textContent = date.dateTime.replace('T', ' ');
    content.textContent = excerpt.textContent = item.content || '';
    content.scrollTop = 0;
    renderExpansion();
    renderFavorite();
    const edit = q('edit'), post = q('post');
    edit.hidden = !hasPost(postId) || typeof session.options.onEditPost !== 'function';
    post.hidden = !hasPost(postId) || typeof session.options.onOpenPost !== 'function';
    setLink(source, show ? postLink(item.postUrl) : '');
    actionBar.hidden = [favorite, edit, post, source].every(action => action.hidden);
  }

  async function toggleFavorite() {
    if (!session || favorite.hidden || favorite.disabled) return;
    const active = session, item = current(), key = String(item.postId);
    const next = !item.favorite;
    active.pending.add(key);
    feedback.textContent = '';
    renderFavorite();
    try {
      const result = await active.options.onToggleFavorite(item.postId);
      const saved = typeof result === 'boolean' ? result : result?.favorite ?? next;
      for (const entry of active.items) {
        if (String(entry.postId) === key) entry.favorite = Boolean(saved);
      }
    } catch {
      if (session === active && String(current().postId) === key) feedback.textContent = '收藏未更新，请重试。';
    } finally {
      active.pending.delete(key);
      if (session === active) renderFavorite();
    }
  }

  async function runAction(name, value) {
    const active = session;
    if (typeof active?.options[name] !== 'function' || !hasPost(value)) return;
    try {
      await active.options[name](value);
      if (session === active) closeMedia();
    } catch {
      if (session === active) feedback.textContent = '暂时无法打开，请重试。';
    }
  }

  function resetTransform() {
    pointer = null;
    transformAnimation?.cancel();
    transformAnimation = null;
    scale = minScale;
    x = y = 0;
    stage.classList.toggle('is-zoomed', false);
    stage.classList.toggle('is-dragging', false);
  }

  function drawTransform(smooth = false) {
    const maxX = Math.max(0, (media.offsetWidth * scale - Math.min(stage.clientWidth, media.offsetWidth)) / 2);
    const maxY = Math.max(0, (media.offsetHeight * scale - Math.min(stage.clientHeight, media.offsetHeight)) / 2);
    x = clamp(x, -maxX, maxX);
    y = clamp(y, -maxY, maxY);
    const transform = 'translate3d(' + x + 'px, ' + y + 'px, 0) scale(' + scale + ')';
    // The Web Animations API changes the transform without inline styles under CSP.
    if (smooth && !reducedMotion.matches) {
      const before = getComputedStyle(media).transform;
      transformAnimation?.cancel();
      transformAnimation = media.animate([{transform: before}, {transform}], {
        duration: 200, easing: 'cubic-bezier(.22,.68,.25,1)', fill: 'both'
      });
    } else if (transformAnimation) {
      transformAnimation.effect.setKeyframes([{transform}]);
      transformAnimation.finish();
    } else {
      transformAnimation = media.animate([{transform}], {duration: 0, fill: 'both'});
    }
  }

  function renderZoom() {
    const percent = Math.round(scale * 100) + '%';
    zoomReset.textContent = percent;
    zoomReset.setAttribute('aria-label', percent + '，恢复原始大小');
    zoomOut.disabled = scale === minScale;
    zoomIn.disabled = scale === maxScale;
  }

  function zoomTo(value, event, smooth = false) {
    if (media?.tagName !== 'IMG') return;
    const next = clamp(value, minScale, maxScale);
    if (next === scale) return;
    if (next === minScale) {
      x = y = 0;
    } else if (event) {
      const rect = stage.getBoundingClientRect(), ratio = next / scale;
      const a = event.clientX - rect.left - rect.width / 2;
      const b = event.clientY - rect.top - rect.height / 2;
      x = a - (a - x) * ratio;
      y = b - (b - y) * ratio;
    } else {
      x *= next / scale;
      y *= next / scale;
    }
    scale = next;
    stage.classList.toggle('is-zoomed', scale > minScale);
    drawTransform(smooth);
    renderZoom();
  }

  function loadImage(url) {
    if (!session.images.has(url)) {
      const image = new Image();
      image.decoding = 'async';
      image.draggable = false;
      image.src = url;
      session.images.set(url, image);
    }
    return session.images.get(url);
  }

  function preloadNeighbors() {
    const {items, index, images} = session;
    const keep = new Set(items.slice(Math.max(0, index - 1), index + 2)
      .filter(item => item.kind !== 'video').map(item => item.url));
    for (const url of images.keys()) if (!keep.has(url)) images.delete(url);
    for (const url of keep) if (url !== current().url) loadImage(url);
  }

  function pauseMedia() {
    if (media?.tagName === 'VIDEO') media.pause();
  }

  function renderMedia() {
    const focused = document.activeElement;
    const ownsFocus = Boolean(focused && dialog.contains(focused));
    pauseMedia();
    resetTransform();
    if (media) media.onerror = null;
    const item = current(), isVideo = item.kind === 'video';
    const label = isVideo ? '视频' : '图片';
    const position = (session.index + 1) + ' / ' + session.items.length;
    const element = isVideo ? document.createElement('video') : loadImage(item.url);
    media = element;
    if (isVideo) {
      element.controls = true;
      element.playsInline = true;
      element.preload = 'metadata';
      element.setAttribute('aria-label', label + ' ' + position);
    } else {
      element.alt = label + ' ' + position;
    }
    const fail = () => {
      if (media !== element) return;
      const error = document.createElement('p');
      error.className = 'viewer-error';
      error.setAttribute('role', 'status');
      error.textContent = '无法显示这份媒体，可尝试下载原文件。';
      if (!isVideo) session.images.delete(item.url);
      resetTransform();
      media = null;
      zoom.hidden = true;
      stage.replaceChildren(error);
    };
    element.onerror = fail;
    if (isVideo) element.src = item.url;
    stage.replaceChildren(element);
    stage.classList.toggle('is-image', !isVideo);
    zoom.hidden = isVideo;
    renderZoom();
    if (!isVideo && element.complete && !element.naturalWidth) fail();
    q('count').textContent = label + ' · ' + position;
    q('navigation').hidden = session.items.length < 2;
    q('prev').disabled = session.index === 0;
    q('next').disabled = session.index === session.items.length - 1;
    setLink(download, downloadLink(item.url));
    feedback.textContent = '';
    renderInfo(item);
    preloadNeighbors();
    if (ownsFocus && (!focused.isConnected || focused.disabled || focused.closest('[hidden]'))) q('close').focus();
  }

  function moveMedia(delta) {
    if (!session) return;
    const next = session.index + delta;
    if (next < 0 || next >= session.items.length) return;
    session.index = next;
    renderMedia();
  }

  function openMedia(items, index = 0, options = {}) {
    if (!Array.isArray(items) || !items.length) return;
    if (!dialog.open) returnFocus = document.activeElement;
    document.querySelectorAll('video').forEach(video => {
      if (!video.paused) video.pause();
    });
    const start = Math.trunc(Number(index));
    session = {
      items: items.map(item => ({...item})), index: clamp(Number.isNaN(start) ? 0 : start, 0, items.length - 1),
      options: options || {}, images: new Map(), pending: new Set()
    };
    expanded = false;
    renderMedia();
    if (!dialog.open) dialog.showModal();
  }

  function clearMedia() {
    pauseMedia();
    resetTransform();
    if (media) media.onerror = null;
    stage.replaceChildren();
    media = session = null;
  }

  function closeMedia() {
    if (!dialog.open) return;
    clearMedia();
    dialog.close();
    restoreFocus();
  }

  function restoreFocus() {
    const trigger = returnFocus;
    returnFocus = null;
    if (trigger?.isConnected && !trigger.disabled && trigger !== document.activeElement) {
      trigger.focus({preventScroll: true});
    }
  }

  q('close').addEventListener('click', closeMedia);
  q('prev').addEventListener('click', () => moveMedia(-1));
  q('next').addEventListener('click', () => moveMedia(1));
  zoomOut.addEventListener('click', () => zoomTo(scale - .25, null, true));
  zoomIn.addEventListener('click', () => zoomTo(scale + .25, null, true));
  zoomReset.addEventListener('click', () => zoomTo(minScale, null, true));
  infoToggle.addEventListener('click', toggleInfo);
  excerpt.addEventListener('click', () => {
    toggleInfo();
    if (!content.hidden) content.focus();
  });
  favorite.addEventListener('click', toggleFavorite);
  author.addEventListener('click', () => runAction('onOpenAuthor', current()?.user));
  q('post').addEventListener('click', () => runAction('onOpenPost', current()?.postId));
  q('edit').addEventListener('click', () => runAction('onEditPost', current()?.postId));
  dialog.addEventListener('keydown', event => {
    if (!session || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMedia();
      return;
    }
    if (event.target.tagName === 'VIDEO') return;
    switch (event.key.toLowerCase()) {
      case 'arrowleft': moveMedia(-1); break;
      case 'arrowright': moveMedia(1); break;
      case '+': case '=': zoomTo(scale + .25, null, true); break;
      case '-': zoomTo(scale - .25, null, true); break;
      case '0': zoomTo(minScale, null, true); break;
      case 'i': if (!event.repeat) toggleInfo(); break;
      case 'f': if (!event.repeat) toggleFavorite(); break;
      default: return;
    }
    event.preventDefault();
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    closeMedia();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (session) clearMedia();
    restoreFocus();
  });

  stage.addEventListener('wheel', event => {
    if (media?.tagName !== 'IMG' || event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    zoomTo(scale * (event.deltaY < 0 ? 1.18 : 1 / 1.18), event);
  }, {passive: false});
  stage.addEventListener('dblclick', event => {
    if (event.target !== media || media?.tagName !== 'IMG') return;
    event.preventDefault();
    zoomTo(scale === minScale ? 2.2 : minScale, event, true);
  });
  stage.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || event.target.tagName === 'VIDEO') return;
    pointer = {
      id: event.pointerId, clientX: event.clientX, clientY: event.clientY,
      background: event.target === stage, pan: scale > minScale, x, y
    };
    if (pointer.pan) {
      stage.setPointerCapture(event.pointerId);
      stage.classList.toggle('is-dragging', true);
    }
  });
  stage.addEventListener('pointermove', event => {
    if (!pointer?.pan || pointer.id !== event.pointerId || scale === minScale) return;
    x = pointer.x + event.clientX - pointer.clientX;
    y = pointer.y + event.clientY - pointer.clientY;
    drawTransform();
  });
  function stopPointer(event) {
    if (pointer?.id !== event.pointerId) return;
    pointer = null;
    stage.classList.toggle('is-dragging', false);
  }
  stage.addEventListener('pointerup', event => {
    const start = pointer;
    if (start?.id !== event.pointerId) return;
    stopPointer(event);
    if (start.pan || scale !== minScale) return;
    const dx = event.clientX - start.clientX, dy = event.clientY - start.clientY;
    if (event.pointerType === 'touch' && Math.abs(dx) > 50 && Math.abs(dy) < Math.abs(dx) / 2) {
      moveMedia(dx < 0 ? 1 : -1);
    } else if (start.background && event.target === stage && Math.hypot(dx, dy) < 8) {
      closeMedia();
    }
  });
  stage.addEventListener('pointercancel', stopPointer);
  stage.addEventListener('lostpointercapture', stopPointer);
  window.addEventListener('resize', () => { if (scale > minScale) drawTransform(); });
  window.openMedia = openMedia;
  window.closeMedia = closeMedia;
})();
