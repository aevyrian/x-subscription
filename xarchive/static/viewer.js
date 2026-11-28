'use strict';

const mediaViewer = document.createElement('dialog');
mediaViewer.className = 'media-viewer';
mediaViewer.setAttribute('aria-label', '媒体查看器');
mediaViewer.innerHTML = [
  '<div class="viewer-toolbar">',
  '<button type="button" class="viewer-close" aria-label="关闭查看器" autofocus><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>',
  '<span class="viewer-count" role="status"></span>',
  '<a class="viewer-download" download><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>保存原文件</a>',
  '</div>',
  '<div class="viewer-stage"></div>',
  '<div class="viewer-navigation" role="group" aria-label="切换媒体">',
  '<button type="button" class="viewer-prev" aria-label="上一项"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg></button>',
  '<button type="button" class="viewer-next" aria-label="下一项"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 6 6 6-6 6"/></svg></button>',
  '</div>'
].join('');
document.body.append(mediaViewer);

const viewerStage = mediaViewer.querySelector('.viewer-stage');
const viewerCount = mediaViewer.querySelector('.viewer-count');
const viewerNavigation = mediaViewer.querySelector('.viewer-navigation');
const viewerPrevious = mediaViewer.querySelector('.viewer-prev');
const viewerNext = mediaViewer.querySelector('.viewer-next');
const viewerDownload = mediaViewer.querySelector('.viewer-download');
let viewerItems = [];
let viewerIndex = 0;
let viewerPointer = null;

function renderMedia() {
  viewerStage.querySelector('video')?.pause();
  const item = viewerItems[viewerIndex];
  const isVideo = item.kind === 'video';
  const label = isVideo ? '视频' : '图片';
  const position = (viewerIndex + 1) + ' / ' + viewerItems.length;
  const media = document.createElement(isVideo ? 'video' : 'img');
  if (isVideo) {
    media.controls = true;
    media.playsInline = true;
    media.preload = 'metadata';
    media.setAttribute('aria-label', label + ' ' + position);
  } else {
    media.alt = label + ' ' + position;
    media.decoding = 'async';
  }
  media.addEventListener('error', () => {
    if (media.parentNode !== viewerStage) return;
    const error = document.createElement('p');
    error.className = 'viewer-error';
    error.setAttribute('role', 'status');
    error.textContent = '无法显示这份媒体，可尝试保存原文件。';
    viewerStage.replaceChildren(error);
  }, {once: true});
  media.src = item.url;
  viewerStage.replaceChildren(media);
  viewerCount.textContent = label + ' · ' + position;
  viewerNavigation.hidden = viewerItems.length < 2;
  viewerPrevious.disabled = viewerIndex === 0;
  viewerNext.disabled = viewerIndex === viewerItems.length - 1;
  viewerDownload.href = item.url + '?download=true';
}

function moveMedia(delta) {
  const nextIndex = viewerIndex + delta;
  if (nextIndex < 0 || nextIndex >= viewerItems.length) return;
  viewerIndex = nextIndex;
  renderMedia();
}

function openMedia(items, index = 0) {
  if (!items.length) return;
  document.querySelectorAll('video').forEach(video => {
    if (!video.paused) video.pause();
  });
  viewerItems = items;
  viewerIndex = Math.max(0, Math.min(index, items.length - 1));
  renderMedia();
  if (!mediaViewer.open) mediaViewer.showModal();
}

function closeMedia() {
  if (mediaViewer.open) mediaViewer.close();
}

mediaViewer.querySelector('.viewer-close').addEventListener('click', closeMedia);
viewerPrevious.addEventListener('click', () => moveMedia(-1));
viewerNext.addEventListener('click', () => moveMedia(1));
mediaViewer.addEventListener('keydown', event => {
  if (event.target.tagName === 'VIDEO' || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    moveMedia(event.key === 'ArrowLeft' ? -1 : 1);
  }
});
viewerStage.addEventListener('pointerdown', event => {
  viewerPointer = event.isPrimary && event.button === 0 && event.target.tagName !== 'VIDEO'
    ? {id: event.pointerId, x: event.clientX, y: event.clientY, background: event.target === viewerStage}
    : null;
});
viewerStage.addEventListener('pointerup', event => {
  const start = viewerPointer;
  viewerPointer = null;
  if (!start || start.id !== event.pointerId) return;
  const dx = event.clientX - start.x;
  const dy = event.clientY - start.y;
  if (event.pointerType === 'touch' && Math.abs(dx) > 50 && Math.abs(dy) < Math.abs(dx) / 2) {
    moveMedia(dx < 0 ? 1 : -1);
  } else if (start.background && event.target === viewerStage && Math.hypot(dx, dy) < 8) {
    closeMedia();
  }
});
viewerStage.addEventListener('pointercancel', () => { viewerPointer = null; });
mediaViewer.addEventListener('close', () => {
  if (mediaViewer.open) return;
  viewerStage.querySelector('video')?.pause();
  viewerStage.replaceChildren();
  viewerItems = [];
  viewerPointer = null;
});
