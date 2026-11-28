'use strict';

const sharedPost = document.getElementById('shared-post');
const shareStatus = document.getElementById('share-status');

function renderSharedAttachment(item, index, total) {
  const element = document.getElementById('shared-attachment').content.cloneNode(true);
  const preview = element.querySelector('.shared-preview');
  const kind = item.kind === 'video' ? '视频' : '图片';
  const label = total > 1 ? kind + ' ' + (index + 1) + ' / ' + total : kind;

  if (item.kind === 'video') {
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = index === 0 ? 'metadata' : 'none';
    video.setAttribute('aria-label', label);
    video.src = item.url;
    preview.append(video);
  } else {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shared-image';
    button.dataset.index = index;
    button.setAttribute('aria-label', '放大' + label);
    const image = document.createElement('img');
    image.alt = label;
    image.loading = index === 0 ? 'eager' : 'lazy';
    image.decoding = 'async';
    image.src = item.url;
    button.append(image);
    preview.append(button);
  }

  element.querySelector('.shared-position').textContent = label;
  element.querySelector('.shared-expand').dataset.index = index;
  const download = element.querySelector('.shared-download');
  download.href = item.url + '?download=true';
  download.setAttribute('aria-label', '下载' + label + '原文件');
  return element;
}

async function loadSharedPost() {
  try {
    const response = await fetch(location.pathname.replace(/\/$/, '') + '/data');
    if (!response.ok) throw Error(response.status === 404 ? '这个分享已停止或不存在。' : '暂时无法读取帖子，请刷新重试。');
    const post = await response.json();
    const name = post.display_name || post.user;
    document.title = name + ' 的帖子 · 拾存';
    document.getElementById('shared-name').textContent = name;
    document.querySelector('.shared-avatar').textContent = Array.from(name)[0] || '';
    document.getElementById('shared-handle').textContent = '@' + post.user;
    if (post.posted_at) {
      const date = document.getElementById('shared-date');
      date.textContent = post.posted_at.replace('T', ' ');
      date.hidden = false;
    }
    const source = document.querySelector('.shared-source');
    if (/^\d{1,25}$/.test(post.id)) {
      source.href = 'https://x.com/' + encodeURIComponent(post.user) + '/status/' + post.id;
    } else {
      source.hidden = true;
    }
    if (post.content) {
      const content = document.getElementById('shared-text');
      content.textContent = post.content;
      content.hidden = false;
    }
    const media = document.getElementById('shared-media');
    media.replaceChildren(...post.media.map((item, index) => renderSharedAttachment(item, index, post.media.length)));
    media.addEventListener('click', event => {
      const button = event.target.closest('button[data-index]');
      if (button) openMedia(post.media, Number(button.dataset.index));
    });
    shareStatus.hidden = true;
    sharedPost.hidden = false;
  } catch (error) {
    shareStatus.textContent = error instanceof TypeError ? '暂时无法连接，请刷新重试。' : error.message;
  }
}

loadSharedPost();
