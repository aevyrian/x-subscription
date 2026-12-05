import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => readFileSync(new URL('../xarchive/static/' + name, import.meta.url), 'utf8');
const viewerSource = read('viewer.js');
const shareSource = read('share.js');
const shareHtml = read('share.html');

test('关闭跨页连播恢复原入口和滚动，同时保留新视频的播放位',()=>{
  const module={exports:{}};
  vm.runInNewContext(read('video_player.js'),{module});
  let deferred,focused=false,located=false,originFocused=false;
  const scrolls=[],video={currentTime:0,preload:'none',addEventListener(name,fn){if(name==='loadedmetadata')deferred=fn;}};
  const card={querySelector(selector){return selector==='video'?video:{focus(){focused=true;}};},scrollIntoView(){located=true;}};
  const found=module.exports.restorePlayback({mediaId:'202',originId:'101',time:47,left:0,top:600,
    scroller:{scrollTo(...args){scrolls.push(args);}},findItem:id=>id==='202'?card:null,
    trigger:{isConnected:true,focus(options){originFocused=options.preventScroll;}}});
  assert.equal(found,true);
  assert.deepEqual(JSON.parse(JSON.stringify(scrolls)),[[{left:0,top:600,behavior:'instant'}]]);
  assert.equal(located,false);
  assert.equal(focused,false);
  assert.equal(originFocused,true);
  assert.equal(video.currentTime,47);
  assert.equal(video.preload,'metadata');
  video.duration=32;deferred();
  assert.equal(video.currentTime,32);
});

// Node has no DOM. Keep the browser shim small and drive the real scripts via DOM events.
class Element {
  constructor(tag = '') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attrs = new Map();
    this.dataset = {};
    this.events = new Map();
    this.textContent = '';
    this.hidden = this.disabled = this.open = false;
    this.paused = true;
    this.clientWidth = 800;
    this.clientHeight = 600;
    this.offsetWidth = 640;
    this.offsetHeight = 480;
    if (tag === 'template') this.content = new Element();
  }
  set className(value) { this.setAttribute('class', value); }
  get className() { return this.getAttribute('class') || ''; }
  get firstElementChild() { return this.children[0] || null; }
  get classList() {
    return {toggle: (key, enabled) => {
      const names = new Set(this.className.split(/\s+/).filter(Boolean));
      enabled ? names.add(key) : names.delete(key);
      this.className = [...names].join(' ');
    }};
  }
  get innerHTML() { return this.markup; }
  set innerHTML(markup) {
    this.markup = markup;
    this.replaceChildren();
    const stack = [this];
    for (const [token, closing, tag, attrs] of markup.matchAll(/<(\/?)([\w-]+)([^>]*)>/g)) {
      if (closing) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const child = new Element(tag);
      for (const [, key, value = ''] of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) child.setAttribute(key, value);
      stack.at(-1).append(child);
      if (!/^(meta|link|img|input|br|hr)$/.test(tag) && !token.endsWith('/>')) stack.push(child.content || child);
    }
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    if (name === 'hidden') this.hidden = true;
    if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value);
  }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) {
    this.attrs.delete(name);
    if (name === 'href') delete this.href;
  }
  append(...children) {
    for (const child of children) { child.parentNode = this; this.children.push(child); }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  cloneNode() {
    const node = new Element(this.tagName.toLowerCase());
    for (const [k, v] of this.attrs) node.setAttribute(k, v);
    node.append(...this.children.map(child => child.cloneNode()));
    return node;
  }
  matches(selector) {
    if (selector[0] === '.') return this.className.split(/\s+/).includes(selector.slice(1));
    if (selector[0] === '#') return this.getAttribute('id') === selector.slice(1);
    if (selector === 'button[data-index]') return this.tagName === 'BUTTON' && this.dataset.index != null;
    return this.tagName === selector.toUpperCase();
  }
  closest(selector) {
    return this.matches(selector) ? this : this.parentNode?.closest(selector);
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(element) { return element === this || this.children.some(child => child.contains(element)); }
  addEventListener(name, fn) {
    if (!this.events.has(name)) this.events.set(name, []);
    this.events.get(name).push(fn);
  }
  removeEventListener(name,fn) {
    this.events.set(name,(this.events.get(name)||[]).filter(listener=>listener!==fn));
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children=this.parentNode.children.filter(child=>child!==this);
    this.parentNode=null;
  }
  emit(name, data = {}) {
    const event = {target: this, preventDefault() { this.defaultPrevented = true; }, ...data};
    return this.events.get(name)?.map(fn => fn(event)) || [];
  }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
  pause() { this.paused = true; }
  focus() {}
  setPointerCapture() {}
  getBoundingClientRect() { return {left: 0, top: 0, width: this.clientWidth, height: this.clientHeight}; }
  animate(frames) {
    const apply = values => { this.transform = values.at(-1).transform; };
    apply(frames);
    return {cancel() {}, finish() {}, effect: {setKeyframes: apply}};
  }
}

test('全屏退出留在同一视频，真正关闭才恢复原焦点和滚动位置',async()=>{
  const document=new Element(),body=document.body=new Element('body'),requestLog=[];
  const trigger={isConnected:true,focus(options){document.activeElement=this;assert.equal(options.preventScroll,true);}};
  const scroller={scrollLeft:5,scrollTop:612,scrollTo({left,top}){this.scrollLeft=left;this.scrollTop=top;}};
  document.defaultView={matchMedia:()=>({matches:true})};
  document.fullscreenEnabled=true;
  document.createElement=tag=>{
    const node=new Element(tag);
    node.requestFullscreen=()=>{document.fullscreenElement=node;document.emit('fullscreenchange');};
    return node;
  };
  const items=[{media_id:101,post_id:'10',kind:'video'},{media_id:202,post_id:'11',kind:'video'}];
  const module={exports:{}};
  vm.runInNewContext(read('video_player.js'),{module,AbortController,URL,URLSearchParams});
  const reel=module.exports.createPlayer({document,fetch:async url=>{
    requestLog.push(url);
    return {ok:true,json:async()=>({items:items.slice(1),next_cursor:null})};
  }});
  await reel.open({items:items.slice(0,1),item:items[0],nextCursor:'more',filters:{user:'alice',view:'profile',include_replies:'0'},
    trigger,scroller,play:false});
  const overlay=body.querySelector('.x-reel-overlay');
  assert.equal(document.fullscreenElement,overlay);
  const button=text=>overlay.querySelectorAll('button').find(control=>control.textContent===text);
  await button('下一条').emit('click')[0];
  assert.equal(reel.current.media_id,'202');
  const query=new URL(requestLog[0],'https://archive.test').searchParams;
  assert.equal(query.get('cursor'),'more');
  assert.equal(query.get('user'),'alice');
  document.fullscreenElement=null;document.emit('fullscreenchange');
  assert.equal(reel.current?.media_id,'202');
  assert.equal(body.querySelector('.x-reel-overlay'),overlay);
  assert.equal(button('浏览器全屏').hidden,false);
  assert.equal(query.get('view'),'profile');
  assert.equal(query.get('include_replies'),'0');
  scroller.scrollTop=999;
  button('关闭连播').emit('click');
  assert.equal(body.querySelector('.x-reel-overlay'),null);
  assert.equal(scroller.scrollTop,612);
  assert.equal(scroller.scrollLeft,5);
  assert.equal(document.activeElement,trigger);
  let finishExit;
  document.exitFullscreen=()=>new Promise(resolve=>{finishExit=()=>{
    document.fullscreenElement=null;document.emit('fullscreenchange');resolve();
  };});
  await reel.open({item:items[0],items,nextCursor:null,trigger,scroller,play:false});
  scroller.scrollTop=999;
  body.querySelector('.x-reel-overlay').querySelectorAll('button').find(control=>control.textContent==='关闭连播').emit('click');
  assert.equal(scroller.scrollTop,999,'wait for the native viewport to settle before restoring');
  finishExit();await new Promise(setImmediate);
  assert.equal(scroller.scrollTop,612);
  assert.equal(document.activeElement,trigger);
  let routeCurrent=true;
  await reel.open({item:items[0],items,nextCursor:null,trigger,scroller,play:false,canRestore:()=>routeCurrent});
  reel.close();
  routeCurrent=false;
  scroller.scrollTop=2024;document.activeElement=body;
  finishExit();await new Promise(setImmediate);
  assert.equal(scroller.scrollTop,2024,'a late fullscreen exit cannot move the replacement route');
  assert.equal(document.activeElement,body);
});

function harness(onFetch) {
  const root = new Element();
  if (onFetch) root.innerHTML = shareHtml;
  const body = root.querySelector('body') || root;
  const images = [];
  const location = new URL('https://archive.test/s/abcdefghijklmnopqrstuvwxyz012345');
  const requests = [];
  const document = {
    body, createElement: tag => new Element(tag),
    getElementById: id => root.querySelector('#' + id),
    querySelector: selector => root.querySelector(selector),
    querySelectorAll: selector => root.querySelectorAll(selector)
  };
  const ctx = vm.createContext({
    document, location, URL,
    Image: class extends Element { constructor() { super('img'); images.push(this); } },
    matchMedia: () => ({matches: false}),
    getComputedStyle: el => ({transform: el.transform || 'none'}),
    addEventListener() {},
    fetch: async url => { requests.push(url); return onFetch(url); }
  });
  ctx.window = ctx;
  vm.runInContext(viewerSource, ctx);
  const dialog = root.querySelector('.media-viewer');
  return {ctx, document, dialog, images, requests, location,
    node: name => dialog.querySelector('.viewer-' + name),
    key: (key, target = dialog) => dialog.emit('keydown', {key, target})};
}

const image = (name, meta = {}) => ({url: '/media/' + name, kind: 'image', ...meta});
const video = {url: '/media/movie', kind: 'video'};
const pointer = (target, clientX, clientY, pointerType = 'touch') => ({
  target, clientX, clientY, pointerType, isPrimary: true, button: 0, pointerId: 1
});

test('旧调用打开纯媒体模式，保留下载并能关闭', () => {
  const {ctx, dialog, node, key} = harness();
  ctx.openMedia([image('first')]);
  assert.equal(dialog.open, true);
  assert.equal(node('stage').querySelector('img').src, '/media/first');
  assert.match(node('download').href, /\/media\/first\?download=true$/);
  assert.equal(node('info').hidden, true);
  assert.equal(node('info-toggle').hidden, true);
  key('Escape');
  assert.equal(dialog.open, false);
});

test('Esc 或原生关闭时看图器恢复原触发按钮的键盘焦点', () => {
  const {ctx, document, dialog, node, key} = harness();
  const trigger = new Element('button');
  trigger.isConnected = true;
  trigger.focus = options => {
    assert.equal(options.preventScroll, true);
    document.activeElement = trigger;
  };
  document.activeElement = trigger;
  ctx.openMedia([image('first')]);
  document.activeElement = node('close');
  ctx.openMedia([image('second')]); // 更新打开中的看图器不能覆盖原触发按钮。
  key('Escape');
  assert.equal(dialog.open, false);
  assert.equal(document.activeElement, trigger);

  ctx.openMedia([image('first')]);
  document.activeElement = node('close');
  dialog.close();
  assert.equal(document.activeElement, trigger);

  ctx.openMedia([image('first')]);
  document.activeElement = node('close');
  trigger.isConnected = false;
  key('Escape');
  assert.notEqual(document.activeElement, trigger);
});

test('滚轮、双击、快捷键及拖拽只改变图片，翻页会复位', () => {
  const {ctx, node, key, dialog, images} = harness();
  ctx.openMedia([image('a'), image('b')]);
  const stage = node('stage');
  const photo = stage.querySelector('img');
  assert.ok(images.some(img => img.src === '/media/b'), '相邻图提前加载');
  key('+');
  assert.equal(node('zoom-reset').textContent, '125%');
  stage.emit('pointerdown', pointer(photo, 500, 300));
  stage.emit('pointermove', pointer(photo, 420, 340));
  stage.emit('pointerup', pointer(photo, 420, 340));
  assert.match(photo.transform, /translate3d\(-80px, 40px, 0/);
  assert.match(node('count').textContent, /1 \/ 2$/);
  assert.equal(dialog.open, true);
  key('0');
  assert.equal(node('zoom-reset').textContent, '100%');
  assert.match(photo.transform, /translate3d\(0px, 0px, 0/);
  stage.emit('dblclick', {target: photo, clientX: 400, clientY: 300});
  assert.equal(node('zoom-reset').textContent, '220%');
  stage.emit('dblclick', {target: photo, clientX: 400, clientY: 300});
  assert.equal(node('zoom-reset').textContent, '100%');
  for (let i = 0; i < 20; i++) stage.emit('wheel', {target: photo, deltaY: -120, clientX: 400, clientY: 300});
  assert.equal(node('zoom-reset').textContent, '500%');
  key('ArrowRight');
  assert.equal(stage.querySelector('img').src, '/media/b');
  assert.equal(node('zoom-reset').textContent, '100%');
  stage.emit('pointerdown', pointer(stage.querySelector('img'), 250, 300));
  stage.emit('pointerup', pointer(stage.querySelector('img'), 350, 308));
  assert.equal(stage.querySelector('img').src, '/media/a');
  const background = pointer(stage, 15, 15, 'mouse');
  stage.emit('pointerdown', background);
  stage.emit('pointerup', background);
  assert.equal(dialog.open, false);
});

test('可跨帖翻页，展开纯文本正文并调用归档回调', async () => {
  const {ctx, node, key} = harness();
  const calls = [];
  ctx.openMedia([
    image('a', {postId: '123', user: 'alice', displayName: '爱丽丝', content: '<b>正文</b>', postedAt: '2026-11-29T09:00:00'}),
    image('b', {postId: '456', user: 'bob', content: '另一条'})
  ], 0, {
    onOpenAuthor: user => calls.push(['author', user]),
    onOpenPost: id => calls.push(['post', id]),
    onEditPost: id => calls.push(['edit', id])
  });
  assert.equal(node('info').hidden, false);
  assert.match(node('author').textContent, /@alice/);
  assert.match(node('date').textContent, /2026-11-29/);
  assert.equal(node('content').hidden, true);
  key('i');
  assert.equal(node('content').hidden, false);
  assert.equal(node('content').textContent, '<b>正文</b>');
  node('next').emit('click');
  assert.match(node('author').textContent, /@bob/);
  assert.equal(node('content').textContent, '另一条');
  for (const name of ['author', 'post', 'edit']) {
    ctx.openMedia([image('a', {postId: '456', user: 'bob'})], 0, {
      onOpenAuthor: user => calls.push(['author', user]),
      onOpenPost: id => calls.push(['post', id]),
      onEditPost: id => calls.push(['edit', id])
    });
    await Promise.all(node(name).emit('click'));
  }
  assert.deepEqual(calls, [['author', 'bob'], ['post', '456'], ['edit', '456']]);
});

test('收藏等待异步回调并同步同帖多图，不影响其他帖子', async () => {
  const {ctx, node, key} = harness();
  const calls = [];
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  ctx.openMedia([
    image('a', {postId: '1', favorite: false}), image('b', {postId: '1', favorite: false}),
    image('c', {postId: '2', favorite: false})
  ], 0, {onToggleFavorite: id => { calls.push(id); return pending; }});
  key('f');
  key('f');
  assert.deepEqual(calls, ['1']);
  assert.equal(node('favorite').disabled, true);
  key('ArrowRight');
  assert.equal(node('favorite').disabled, true);
  resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('favorite').getAttribute('aria-pressed'), 'true');
  key('ArrowRight');
  assert.equal(node('favorite').getAttribute('aria-pressed'), 'false');
  key('ArrowLeft');
  key('ArrowLeft');
  assert.equal(node('favorite').getAttribute('aria-pressed'), 'true');
});

test('视频模式隐藏缩放、保留原生方向键并在切换和关闭时暂停', () => {
  const {ctx, node, key} = harness();
  ctx.openMedia([video, image('a')]);
  const stage = node('stage');
  let player = stage.querySelector('video');
  assert.equal(player.controls, true);
  assert.equal(node('zoom').hidden, true);
  player.paused = false;
  key('ArrowRight', player);
  assert.equal(stage.querySelector('video'), player);
  assert.equal(player.paused, false);
  key('ArrowRight');
  assert.equal(player.paused, true);
  key('ArrowLeft');
  player = stage.querySelector('video');
  player.paused = false;
  ctx.closeMedia();
  assert.equal(player.paused, true);
});

test('原帖入口只接受 HTTPS x.com 帖子链接，不保留上张的 href', () => {
  const {ctx, node, key} = harness();
  const good = 'https://x.com/alice/status/123?s=20';
  const rejected = [
    'javascript:alert(1)', 'http://x.com/alice/status/123',
    'https://x.com.attacker.test/alice/status/123', 'https://x.com@attacker.test/alice/status/123',
    'https://me@x.com/alice/status/123', 'https://x.com:8443/alice/status/123',
    'https://x.com/example', '//x.com/alice/status/123'
  ];
  ctx.openMedia([good, ...rejected].map((postUrl, i) => image(String(i), {postId: i + 1, postUrl})));
  assert.equal(node('source').hidden, false);
  assert.equal(node('source').href, good);
  for (const url of rejected) {
    key('ArrowRight');
    assert.equal(node('source').hidden, true, url);
    assert.equal(node('source').href, undefined, url);
  }
});

test('分享页从 token 接口读取，下载和放大保持与媒体顺序一致', async () => {
  const token = 'abcdefghijklmnopqrstuvwxyz012345';
  const first = '/s/' + token + '/media/1';
  const second = '/s/' + token + '/media/2';
  const payload = {
    id: '123', user: 'alice', display_name: 'Alice <i>名字</i>', content: '<img src=x>',
    media: [image('a', {url: first}), {...video, url: second}]
  };
  const {ctx, document, node, requests} = harness(async () => ({ok: true, json: async () => payload}));
  vm.runInContext(shareSource, ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/s/' + token + '/data']);
  assert.equal(document.getElementById('shared-name').textContent, payload.display_name);
  assert.equal(document.getElementById('shared-text').textContent, payload.content);
  assert.equal(document.querySelector('.shared-source').href, 'https://x.com/alice/status/123');
  const gallery = document.getElementById('shared-media');
  assert.equal(gallery.children.length, 2);
  assert.match(gallery.children[0].querySelector('.shared-download').href, /\/media\/1\?download=true$/);
  gallery.emit('click', {target: gallery.children[1].querySelector('.shared-expand')});
  assert.equal(node('stage').querySelector('video').src, second);
  assert.equal(node('info').hidden, true);
});

test('分享页不把异常作者或其他路径的附件变成链接', async () => {
  const token = 'abcdefghijklmnopqrstuvwxyz012345';
  const own = '/s/' + token + '/media/3';
  const payload = {id: '123', user: '../intruder', media: [
    image('a', {url: 'https://other.test/123'}),
    image('b', {url: '/api/v1/media/1'}),
    image('c', {url: own})
  ]};
  const {ctx, document} = harness(async () => ({ok: true, json: async () => payload}));
  vm.runInContext(shareSource, ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('.shared-source').hidden, true);
  const gallery = document.getElementById('shared-media');
  assert.equal(gallery.children.length, 1);
  assert.equal(gallery.dataset.layout, 'single');
  assert.equal(gallery.children[0].querySelector('img').src, own);
});

test('分享页四项静态资源已换版本，保留禁止索引和外链 CSP 约束', () => {
  for (const file of ['viewer.js', 'viewer.css', 'share.js', 'share.css']) {
    const version = file === 'share.css' ? '20261205-xa5' : '20261129v2';
    assert.ok(shareHtml.includes('"/static/' + file + '?v=' + version + '"'), file);
  }
  assert.match(shareHtml, /name="robots" content="noindex,nofollow"/);
  assert.doesNotMatch(shareHtml, /\s(?:style|on\w+)=|<(?:script|style)>/i);
});
