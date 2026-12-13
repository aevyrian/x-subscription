'use strict';

try {
  const theme = localStorage.getItem('xarchive_theme');
  if (['light', 'dark', 'system'].includes(theme)) document.documentElement.dataset.theme = theme;
} catch { /* Storage may be disabled on the public origin. */ }

const sharedPost = document.getElementById('shared-post');
const shareStatus = document.getElementById('share-status');
const sharedAttachment = document.getElementById('shared-attachment');
const sharedMedia = document.getElementById('shared-media');

function renderSharedAttachment(item, index, total) {
  const element = sharedAttachment.content.firstElementChild.cloneNode(true);
  const isVideo = item.kind === 'video';
  const kind = isVideo ? '视频' : '图片';
  const label = total > 1 ? kind + ' ' + (index + 1) : kind;
  const button = element.querySelector(isVideo ? '.shared-expand' : '.shared-image');
  button.hidden = false;
  button.dataset.index = String(index);
  button.setAttribute('aria-label', '放大查看' + label);

  if (isVideo) {
    const video = element.querySelector('video');
    video.hidden = false;
    video.preload = index === 0 ? 'metadata' : 'none';
    video.setAttribute('aria-label', label);
    video.src = item.url;
  } else {
    const image = button.querySelector('img');
    image.alt = label;
    image.loading = index === 0 ? 'eager' : 'lazy';
    image.src = item.url;
  }

  element.querySelector('.shared-position').textContent = label;
  const download = element.querySelector('.shared-download');
  download.href = item.url + '?download=true';
  download.setAttribute('aria-label', '下载' + label + '原文件');
  return element;
}

async function loadSharedPost() {
  try {
    const base = location.pathname.replace(/\/$/, '');
    const response = await fetch(base + '/data');
    if (!response.ok) {
      shareStatus.textContent = response.status === 404 ? '这个分享已停止或不存在。' : '暂时无法读取帖子，请刷新重试。';
      return;
    }
    const post = await response.json();
    const name = String(post.display_name || post.user || '未知作者');
    document.title = name + ' 的帖子 · 拾存';
    document.getElementById('shared-name').textContent = name;
    document.querySelector('.shared-avatar').textContent = Array.from(name)[0] || '';
    document.getElementById('shared-handle').textContent = post.user ? '@' + post.user : '';
    if (post.posted_at) {
      const date = document.getElementById('shared-date');
      date.dateTime = String(post.posted_at);
      date.textContent = date.dateTime.replace('T', ' ');
      date.hidden = false;
    }

    const source = document.querySelector('.shared-source');
    if (/^[A-Za-z0-9_]{1,15}$/.test(post.user || '') && /^\d{1,25}$/.test(post.id)) {
      source.href = 'https://x.com/' + post.user + '/status/' + post.id;
      source.hidden = false;
    }
    if (post.content) {
      const content = document.getElementById('shared-text');
      content.textContent = post.content;
      content.hidden = false;
    }

    const prefix = base + '/media/';
    const items = (Array.isArray(post.media) ? post.media : []).filter(item =>
      typeof item?.url === 'string' && item.url.startsWith(prefix) && /^\d+$/.test(item.url.slice(prefix.length)));
    if (items.length) {
      sharedMedia.dataset.layout = ['empty', 'single', 'pair', 'trio', 'quad'][items.length] || 'grid';
      sharedMedia.replaceChildren(...items.map((item, index) => renderSharedAttachment(item, index, items.length)));
      document.getElementById('shared-media-count').textContent = items.length + ' 项';
      document.querySelector('.shared-gallery').hidden = false;
      const viewerItems = items.map(({kind, url}) => ({
        kind, url, displayName: name, user: post.user, postedAt: post.posted_at,
        content: post.content, postUrl: source.hidden ? '' : source.href
      }));
      sharedMedia.addEventListener('click', event => {
        const button = event.target.closest('button[data-index]');
        if (button) openMedia(viewerItems, Number(button.dataset.index));
      });
    }
    shareStatus.hidden = true;
    sharedPost.hidden = false;
  } catch {
    shareStatus.textContent = '暂时无法读取帖子，请刷新重试。';
  }
}

loadSharedPost();
