import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const staticFile = name => fs.readFileSync(new URL('../xarchive/static/' + name, import.meta.url), 'utf8');
const index = staticFile('index.html');
for (const [attribute, files] of [
  ['href', ['style.css', 'feed.css', 'profile.css', 'management.css', 'queue.css', 'viewer.css', 'x-theme.css']],
  ['src', ['viewer.js', 'video_player.js', 'feed.js', 'profile.js', 'export_studio.js', 'management.js', 'queue.js', 'app.js']],
]) {
  const matched = [...index.matchAll(new RegExp(attribute + '="/static/([^"?]+)\\?v=\\d{8}(?:v|-x)\\d+"([^>]*)>', 'g'))];
  assert.deepEqual(matched.map(match => match[1]), files);
  assert.ok(matched.every(match => match[0].includes('?v=20261205-x19"')));
  if (attribute === 'src') assert.ok(matched.every(match => /\bdefer\b/.test(match[2])));
}
assert.equal((index.match(/<header id="view-header" class="masthead">/g) || []).length, 1);
assert.match(index, /id="view-header"[^]*?id="page-head"[^]*?id="archive-filters" class="x-tab-bar archive-controls"[^]*?class="x-tabs feed-tabs"[^]*?<\/header>\s*<div class="workspace">[^]*?id="applied-filters"[^>]*\bhidden/);
assert.match(index, /id="queue-anchor" class="xa-queue-anchor x-rail-end"[^]*?id="rail-more"[^]*?id="settings-menu"[^]*?id="queue-trigger"/);
const desktopNav = index.match(/<nav aria-label="主导航"[^]*?<\/nav>/)[0];
assert.equal([...desktopNav.matchAll(/data-nav=/g)].length,9);
assert.match(desktopNav, /data-nav="search"/);
assert.doesNotMatch(index, /class="(?:topbar|right-sidebar)"|id="collection-panel"|\sstyle\s*=/i);
assert.match(index, /<dialog id="command-dialog"/);
assert.match(index, /id="feed-toolbar"/);
assert.match(index, /id="advanced-filters"/);
assert.match(index, /id="shell" class="shell x-shell"/);
for (const id of ['rail-tasks-slot','view-exports','exports-studio-root','archive-tabs','mobile-nav']) assert.match(index,new RegExp('id="'+id+'"'));

const nodes = new Map(), values = new Map(), observed = new Set(), requests = [];
const listeners = new Map(), selectorNodes = new Map(), historyWrites = [], scrolls = [];
const windowEvents = new Map(), broadcasts=[];
const listenerOptions = new Map();
const timers = new Map();
let timerId = 0;
const node = id => {
  if (!nodes.has(id)) nodes.set(id, {
    id, dataset: {}, classList: {toggle() {},add() {},remove() {}}, value: '', innerHTML: '', hidden: true,
    append(child) {
      if (child.id==='feed-toolbar' && child.parentElement!==this && ctx.document.activeElement===node('filter-trigger')) ctx.document.body.focus();
      child.parentElement = this;
    },
    insertBefore(child) { this.append(child); },
    before(child) { child.parentElement = this.parentElement; },
    appendHTML: '', insertAdjacentHTML(_, html) { this.appendHTML += html; },
    querySelectorAll() { return []; }, querySelector() { return null; },
    attrs: {}, setAttribute(name, value) { this.attrs[name] = value; }, removeAttribute(name) { delete this.attrs[name]; },
    focus() { ctx.document.activeElement = this; }, select() {},
    showModal() { this.open = true; }, close() { this.open = false; }
  });
  return nodes.get(id);
};
const location = {search: '?view=favorites&kind=text&has_note=true&date_from=2026-01-02&date_to=2026-10-31&user=abc'};
const historyEntries=[{state:null,search:location.search}];
let historyIndex=0;
let sentinel;
const ctx = vm.createContext({
  URL, URLSearchParams, AbortController, location,
  setTimeout(callback, delay) {timers.set(++timerId, {callback, delay});return timerId;}, clearTimeout(id) {timers.delete(id);}, setInterval() {},
  fetch: () => new Promise(() => {}), matchMedia: query => ({matches: query === '(min-width: 760px)'}),
  localStorage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)},
  CustomEvent:class {constructor(type,params){this.type=type;this.detail=params.detail;}},
  window: {scrollY: 0, innerHeight: 800, scrollTo(...args) {scrolls.push(args);}, addEventListener(type,fn){windowEvents.set(type,fn);},dispatchEvent(event){broadcasts.push(event);}},
  history: {
    state: null,
    pushState(state, _, url) {
      historyEntries[historyIndex].search=location.search;
      this.state=state;historyWrites.push('push');location.search=url.replace(/^\//, '');
      historyEntries.splice(++historyIndex,Infinity,{state,search:location.search});
    },
    replaceState(state, _, url) {
      this.state=state;historyWrites.push('replace');
      if(url!==undefined)location.search=url.replace(/^\//, '');
      historyEntries[historyIndex]={state,search:location.search};
    },
    go(delta) {
      const entry=historyEntries[historyIndex+=delta];
      this.state=entry.state;location.search=entry.search;return windowEvents.get('popstate')();
    },
  },
  document: {documentElement: node('html'), body: node('body'), getElementById: node,
    querySelector: selector => selector.includes('.filter-shade') ? node('filter-shade') : selector==='.x-assist-inner'?node('assist-inner'):null,
    querySelectorAll: selector => selectorNodes.get(selector) || [], addEventListener(type, listener, options) {
      listeners.set(type,listener);listenerOptions.set(type,options);
    }},
  IntersectionObserver: class {
    constructor(callback) { sentinel = callback; }
    observe(target) { observed.add(target); }
    disconnect() { observed.clear(); }
  },
  openMedia(items, index, options) { ctx.viewerCall = {items, index, options}; }, closeMedia() {},
  requests
});
for (const file of ['feed.js', 'management.js', 'app.js']) {
  vm.runInContext(fs.readFileSync(new URL('../xarchive/static/' + file, import.meta.url), 'utf8'), ctx);
}
const run = code => vm.runInContext(code, ctx);
const galleryOnReload = (saved, matchMedia) => vm.runInNewContext(staticFile('feed.js') + '\nuseGallery()', {
  state: {}, feedView: saved === 'gallery' ? 'gallery' : 'stream', preference: () => saved, matchMedia,
  document: {addEventListener() {}}
});
const narrowScreen = () => ({matches: false});
assert.equal(run('useGallery()'), false, 'without a saved view, the archive starts in the stream');
assert.equal(galleryOnReload(null, narrowScreen), false, 'mobile without a saved view starts in the stream');
assert.equal(galleryOnReload(null), false, 'the default works without matchMedia');
assert.equal(galleryOnReload('gallery', narrowScreen), true, 'a saved gallery preference survives a narrow viewport');
const click = listeners.get('click');
const requestUrls=[];
ctx.fetch=async url=>{requestUrls.push(url);return {ok:true,json:async()=>({})};};
await run("api('/bloggers?featured=true','GET',undefined,undefined,new URLSearchParams({offset:30}))");
await run("api('/subscriptions','GET',undefined,undefined,'q=example')");
await run("api('/subscriptions','GET',undefined,undefined,new URLSearchParams())");
assert.deepEqual(requestUrls, ['/api/v1/bloggers?featured=true&offset=30','/api/v1/subscriptions?q=example','/api/v1/subscriptions']);
ctx.fetch=async()=>({ok:false,status:409,json:async()=>{throw SyntaxError('Not a JSON response');}});
await assert.rejects(run("api('/backups','POST')"),{status:409});

const linked = run("postCopy('<img src=x onerror=alert(1)> https://example.test/?a=1&b=2 @Some_User #拾存 javascript:alert(1) a@b.com')");
assert.match(linked, /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.match(linked, /href="https:\/\/example\.test\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/);
assert.match(linked, /data-action="feed-author" data-user="Some_User"/);
assert.match(linked, /data-action="feed-topic" data-topic="#拾存"/);
assert.match(linked, /javascript:alert\(1\) a@b\.com$/);
assert.doesNotMatch(linked, /<img|href="javascript:/);

run(`sample={id:'1',user:'abc',display_name:'作者',content:'长文',media:[{kind:'image',url:'/api/v1/media/1',thumb_url:'/api/v1/media/1/thumb',width:800,height:1200}]};
  coverVideo={kind:'video',url:'/api/v1/media/31',poster_url:'/api/v1/media/31/poster',width:1280,height:720,duration:91.8};
  failDelete=false;api=async(path,method='GET',body)=>{
    requests.push({path,method,body});
    if (path.startsWith('/tags?')) return {items:[{tag:'摄影',count:9},{tag:'风景',count:5},{tag:'"<img src=x>',count:2}]};
    if (path==='/collections') return {items:[{id:7,name:'<测试合集>'}]};
    if (path.startsWith('/bloggers?')) return {items:[{user:'abc',display_name:'<img src=x>'}]};
    if (path==='/tasks' && method==='POST') return {task:{id:'queued-1'},duplicate:false};
    if (path==='/stats') return {posts:30,media:30,bloggers:1,subscriptions:0,active_tasks:0,featured_bloggers:[]};
    if (method==='DELETE' && failDelete) throw Error('无法删除');
    if (path.startsWith('/posts/')) return {ok:true};
    const params=new URLSearchParams(path.split('?')[1]), offset=Number(params.get('offset'));
    return {items:offset? [{...sample,id:'30'}, {...sample,id:'31',media:[coverVideo]}] :
      Array.from({length:30},(_,i)=>({...sample,id:String(i+1)})), total:32, snapshot:4242};
  };`);
assert.match(run('postCard(sample)'), /class="feed-entry"/);
assert.match(run('postCard(sample)'), /显示更多/);
assert.equal(run("postTimeLabel('2026-11-29 10:00:00',Date.UTC(2026,10,29,12))"),'2 小时');
assert.equal(run("postTimeLabel('2026-11-29T18:00:00+08:00',Date.UTC(2026,10,29,10))"),'刚刚');
assert.equal(run("postTimeLabel('bad')"),'');
assert.match(run("postCard({...sample,is_long:true,quote_ref:{tweet_id:'2',user:'Some_User',display_name:'<Example>',text:'Quoted body'}})"), /is-long-copy[^]*?<blockquote[^]*?&lt;Example&gt;[^]*?@Some_User[^]*?Quoted body/);
assert.match(run("postCard({...sample,posted_at:'2026-11-29 10:00:00'},true)"), /<dt>发布时间<\/dt>/);
const mobileNav = index.match(/<nav id="mobile-nav"[^]*?<\/nav>/)[0];
assert.deepEqual([...mobileNav.matchAll(/data-nav="([^"]+)"/g)].map(match=>match[1]),['archive','tasks','search','settings']);
assert.doesNotMatch(mobileNav, /data-nav="(?:videos|bloggers|favorites)"|mobile-more/);
assert.match(index, /id="page-head-actions"[^]*?id="mobile-more"[^>]*aria-controls="mobile-nav-menu"/);
assert.match(index, /<dialog id="filter-sheet"[^>]*aria-labelledby="sheet-title"/);
assert.match(index, /<dialog id="mobile-nav-menu"[^]*?data-nav="bloggers"[^]*?data-nav="favorites"[^]*?data-action="open-queue"[^]*?id="mobile-export-current"[^]*?data-action="refresh-view"[^]*?data-action="logout"/);
assert.match(run('galleryCard(sample)'), /class="wall-card"/);
assert.match(run('galleryCard({...sample,media:[]})'), /wall-quote/);
assert.match(run("galleryCard({...sample,media:[{kind:'video',url:'/api/v1/media/5',duration:91.8}]})"), /data-video-duration>1:31</);
for (const renderer of ['galleryCard', 'postCard']) {
  assert.match(run(`${renderer}(sample)`), /<img src="\/api\/v1\/media\/1\/thumb"[^>]*width="800" height="1200"/);
  const legacy = run(`${renderer}({...sample,media:[{kind:'image',url:'/original.jpg',width:0,height:100}]})`);
  assert.match(legacy, /<img src="\/original\.jpg"/);
  assert.doesNotMatch(legacy, /\b(?:width|height)="(?:0|100)"/);
}
const videoGallery = run('galleryCard({...sample,media:[coverVideo]})');
assert.match(videoGallery, /<img src="\/api\/v1\/media\/31\/poster"[^>]*width="1280" height="720"/);
assert.match(videoGallery, /class="wall-ratio" viewBox="0 0 1280 720"/, 'the card reserves the source ratio independently of the preview');
assert.match(videoGallery, /data-action="detail"[^>]*aria-label="放大查看视频"/);
assert.doesNotMatch(videoGallery, /<video\b/);
assert.match(run('postCard({...sample,media:[coverVideo]})'), /<video src="\/api\/v1\/media\/31"[^>]*poster="\/api\/v1\/media\/31\/poster"[^>]*controls/);
const legacyVideo = run("galleryCard({...sample,media:[{kind:'video',url:'/original.mp4'}]})");
assert.match(legacyVideo, /<video src="\/original\.mp4#t=0\.1" preload="metadata"/);
assert.doesNotMatch(legacyVideo, /<img\b/);
assert.match(run("postCard({...sample,media:[{kind:'video',url:'/original.mp4'}]})"), /<video src="\/original\.mp4"[^>]*controls preload="metadata"/);
assert.doesNotMatch(run("postCard({...sample,media:[{kind:'video',url:'/original.mp4'}]})"), /\bposter=/);
for(const renderer of ['galleryCard','postCard']){
  assert.match(run(`${renderer}(sample)`), /data-thumb-fallback="\/api\/v1\/media\/1"/);
  assert.doesNotMatch(run(`${renderer}({...sample,media:[{kind:'image',url:'/image.jpg',thumb_url:'/image.jpg'}]})`), /data-thumb-fallback/);
}
assert.match(videoGallery,/data-poster-fallback="\/api\/v1\/media\/31#t=0\.1"/);
let imageWrites=0;
const thumbnail={tagName:'IMG',dataset:{thumbFallback:'/original.jpg'},set src(value){imageWrites++;this.original=value;}};
const onPreviewError=listeners.get('error');
assert.equal(listenerOptions.get('error'),true,'resource errors need a capture listener');
onPreviewError({target:thumbnail});
onPreviewError({target:thumbnail});
assert.equal(thumbnail.original,'/original.jpg');
assert.equal(imageWrites,1,'a failed original must not trigger another request');
const attributes=new Map();
ctx.document.createElement=tag=>({tagName:tag.toUpperCase(),setAttribute(name,value){attributes.set(name,value);}});
let replacementCount=0, replacement;
const poster={
  tagName:'IMG',dataset:{posterFallback:'/original.mp4#t=0.1'},
  getAttribute(name){return {width:'1280',height:'720'}[name]??null;},
  replaceWith(video){replacementCount++;replacement=video;}
};
onPreviewError({target:poster});
onPreviewError({target:poster});
assert.equal(replacementCount,1);
assert.equal(replacement.tagName,'VIDEO');
assert.equal(replacement.src,'/original.mp4#t=0.1');
assert.equal(replacement.preload,'metadata');
assert.equal(replacement.muted,true);
assert.equal(replacement.playsInline,true);
assert.equal(replacement.poster,undefined);
assert.equal(attributes.get('loading'),'lazy');
assert.equal(attributes.get('aria-hidden'),'true');
assert.equal(attributes.get('width'),'1280');
assert.equal(attributes.get('height'),'720');
onPreviewError({target:replacement});
onPreviewError({target:{tagName:'IMG',dataset:{}}});
assert.equal(replacementCount,1);
await run('route()');
assert.ok(node('content').innerHTML.includes('id="feed-items" class="feed-list"'));
const first = new URLSearchParams(requests[0].path.split('?')[1]);
assert.equal(first.get('favorite'), 'true');
assert.equal(first.get('kind'), 'text');
assert.equal(first.get('has_note'), 'true');
assert.equal(first.get('date_from'), '2026-01-02');
assert.equal(first.get('date_to'), '2026-10-31');
assert.equal(first.get('user'), 'abc');
assert.equal(node('pagination').hidden, true);
assert.equal(observed.has(node('feed-sentinel')), true);
assert.equal(requests.some(r => r.path.startsWith('/tags?')), false, 'opening the archive must not fetch tag suggestions');

await sentinel([{isIntersecting: true}]);
const next = new URLSearchParams(requests.find(r => r.path.startsWith('/posts?') && r.path !== requests[0].path).path.split('?')[1]);
assert.equal(next.get('offset'), '30');
assert.equal(next.get('snapshot'), '4242');
assert.equal(next.get('seed'), first.get('seed'));
assert.equal(run('posts.size'), 31, 'duplicate IDs should not be reinserted');
assert.match(node('feed-items').appendHTML, /data-post-id="31"/);
assert.match(node('feed-status').textContent, /已浏览全部 32 篇帖子/);

run("showDetail('31')");
assert.equal(ctx.viewerCall.items.length, 31);
assert.equal(ctx.viewerCall.index, 30);
assert.equal(ctx.viewerCall.items[30].postId, '31');
assert.equal(ctx.viewerCall.items[30].url, '/api/v1/media/31', 'the viewer plays the original, not the poster');
assert.equal(ctx.viewerCall.items[0].url, '/api/v1/media/1', 'the viewer opens the original, not the thumbnail');
assert.equal(typeof ctx.viewerCall.options.onToggleFavorite, 'function');
assert.equal(await ctx.viewerCall.options.onToggleFavorite('31'), true);
assert.equal(run("posts.get('31').favorite"), true);
assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1))), {path:'/posts/31',method:'PATCH',body:{favorite:true}});
await run("action({dataset:{action:'feed-view',feedView:'gallery'}})");
await run("action({dataset:{action:'feed-view',feedView:'stream'}})");
assert.match(node('feed-items').innerHTML, /class="feed-entry"/);
assert.equal(values.get('shicun.feedView'), 'stream');
assert.equal(galleryOnReload(values.get('shicun.feedView'), ctx.matchMedia), false, 'desktop respects the manually saved stream');
const cards = [
  {dataset:{postId:'10'},getBoundingClientRect:()=>({top:-520,bottom:90})},
  {dataset:{postId:'11'},getBoundingClientRect:()=>({top:100,bottom:680})},
];
const reflowed = [{dataset:{postId:'11'},getBoundingClientRect:()=>({top:330,bottom:560})}];
let afterViewSwitch=false;
node('feed-items').querySelectorAll = selector => selector==='[data-post-id]' ? (afterViewSwitch?reflowed:cards) : [];
ctx.window.scrollY=640;
Object.defineProperty(node('feed-items'), 'className', {set() {afterViewSwitch=true;}});
await run("action({dataset:{action:'feed-view',feedView:'gallery'}})");
assert.deepEqual(scrolls.at(-1), [0,870], 'view switching should preserve the position of the nearest visible post');
assert.match(node('feed-items').innerHTML, /class="wall-card"/);
assert.equal(values.get('shicun.feedView'), 'gallery');
assert.equal(run('posts.size'), 31, 'changing view must keep loaded posts');
node('filter-trigger').dataset.popupToggle='advanced-filters';
run("togglePopup($('filter-trigger'))");
await Promise.resolve();
assert.equal(node('advanced-filters').hidden, false);
assert.ok(requests.some(r=>r.path==='/tags?limit=1000&favorite=true&user=abc'));
assert.match(node('feed-tag-options').innerHTML, /#摄影/);
assert.doesNotMatch(node('feed-tag-options').innerHTML, /<img/);
assert.match(node('feed-collection').innerHTML,/&lt;测试合集&gt;/);
const option = value => node('feed-tag-options').onchange({target:{type:'checkbox',checked:true,value}});
option('摄影');option('风景');
node('feed-tags-mode').value='all';
node('feed-collection').value='7';
node('feed-load-mode').value='pages';
assert.doesNotMatch(location.search, /tags=/, 'filter changes remain in the draft');
await node('advanced-filter-form').onsubmit({preventDefault() {}});
assert.equal(node('advanced-filters').hidden, true);
assert.equal(ctx.document.activeElement, node('filter-trigger'), 'applying bookmark filters restores focus after moving the toolbar');
assert.equal(new URLSearchParams(requests.at(-1).path.split('?')[1]).get('tags'),'摄影,风景');
assert.equal(new URLSearchParams(requests.at(-1).path.split('?')[1]).get('tags_mode'),'all');
assert.equal(new URLSearchParams(requests.at(-1).path.split('?')[1]).get('collection_id'),'7');
assert.equal(node('filter-count').textContent, 4, 'dates, notes, tags and collection are four groups');
assert.match(node('filter-context').innerHTML, /#风景/);
assert.equal(values.get('shicun.feedLoadMode'), 'pages');
assert.equal(node('pagination').hidden, false);
assert.match(node('page-number').textContent, /第 1 \/ 2 页（共 32 项）/);
node('feed-page-input').value = '2';
await node('feed-page-form').onsubmit({preventDefault() {}});
assert.match(location.search, /offset=30/);
assert.match(node('page-number').textContent, /第 2 \/ 2 页/);
run("togglePopup($('filter-trigger'))");
node('feed-load-mode').value='infinite';
await node('advanced-filter-form').onsubmit({preventDefault() {}});
assert.equal(node('pagination').hidden, true);
assert.doesNotMatch(location.search, /offset=/);
const beforeMediaFilters=location.search;
await run("navigate('archive',{kind:'video'})");
run("togglePopup($('filter-trigger'))");
assert.match(node('feed-media-filters').innerHTML, /画面方向[\s\S]*最短（秒）[\s\S]*最长（秒）/);
assert.match(node('feed-duration-help').textContent, /视频时长（仅筛视频）/);
node('feed-orientation').value='landscape';
node('feed-min-duration').value='181';node('feed-max-duration').value='180';
await node('advanced-filter-form').onsubmit({preventDefault() {}});
assert.match(node('feed-filter-error').textContent,/最短时长/);
assert.doesNotMatch(location.search,/orientation=/);
node('feed-min-duration').value='0';
await node('advanced-filter-form').onsubmit({preventDefault() {}});
for(const search of [location.search,requests.at(-1).path.split('?')[1]]){
  const params=new URLSearchParams(search);
  assert.equal(params.get('orientation'),'landscape');
  assert.equal(params.get('min_duration'),'0');
  assert.equal(params.get('max_duration'),'180');
}
assert.equal(node('filter-count').textContent,2);
assert.match(node('filter-context').innerHTML,/data-filter-key="orientation"[^>]*横屏/);
assert.match(node('filter-context').innerHTML,/data-filter-key="duration"[^>]*0 秒至 180 秒/);
await run("action({dataset:{action:'remove-filter',filterKey:'orientation'}})");
assert.doesNotMatch(location.search,/orientation=/);
assert.match(location.search,/min_duration=0/);
await run("action({dataset:{action:'remove-filter',filterKey:'duration'}})");
assert.doesNotMatch(location.search,/(?:min|max)_duration=/);
location.search='?kind=image&orientation=portrait&min_duration=10';
await run('route()');
assert.doesNotMatch(requests.at(-1).path,/min_duration=/);
assert.match(requests.at(-1).path,/orientation=portrait/);
run("togglePopup($('filter-trigger'))");
assert.equal(node('feed-min-duration').disabled,true);
run('dismissPopup()');
location.search='?kind=text&orientation=portrait&max_duration=10';
await run('route()');
assert.doesNotMatch(requests.at(-1).path,/orientation=|max_duration=/);
for(const invalid of ['-1','0','1.5','1e6','true']){
  location.search='?min_size='+invalid;
  assert.equal(run('readRoute().min_size'),'');
}
location.search='?kind=text&min_size=1800000';
await run('route()');
assert.doesNotMatch(requests.at(-1).path,/min_size=/);
run("togglePopup($('filter-trigger'))");
assert.equal(node('feed-min-size').disabled,true);
run('dismissPopup()');
location.search='?kind=image&min_size=9223372036854775808';
await run('route()');
assert.equal(new URLSearchParams(requests.at(-1).path.split('?')[1]).get('min_size'),'9223372036854775808');
run("togglePopup($('filter-trigger'))");
assert.equal(node('feed-min-size').value,'9223372036854.775808','shared byte thresholds round-trip without Number rounding');
node('reset-filter-draft').onclick();
assert.equal(node('feed-min-size').value,'');
assert.match(location.search,/min_size=9223372036854775808/,'reset only changes the open draft');
node('feed-min-size').value='1.0000001';
await node('advanced-filter-form').onsubmit({preventDefault(){}});
assert.match(node('feed-filter-error').textContent,/MB/);
assert.match(location.search,/min_size=9223372036854775808/);
node('feed-min-size').value='1.234567';
await node('advanced-filter-form').onsubmit({preventDefault(){}});
assert.match(location.search,/min_size=1234567/);
assert.equal(new URLSearchParams(requests.at(-1).path.split('?')[1]).get('min_size'),'1234567');
assert.equal(node('filter-count').textContent,1);
assert.match(node('filter-context').innerHTML,/data-filter-key="min_size"[^>]*1\.234567 MB/);
await run('route()');
run("togglePopup($('filter-trigger'))");
assert.equal(node('feed-min-size').value,'1.234567');
run('dismissPopup()');
await run("action({dataset:{action:'remove-filter',filterKey:'min_size'}})");
assert.doesNotMatch(location.search,/min_size=/);
assert.doesNotMatch(requests.at(-1).path,/min_size=/);
location.search='?min_size=5000000&has_note=true';
await run('route()');
await node('clear-filters').onclick();
assert.doesNotMatch(location.search,/min_size=|has_note=/);
assert.doesNotMatch(requests.at(-1).path,/min_size=|has_note=/);
assert.equal(node('filter-count').hidden,true);
location.search=beforeMediaFilters;
await run('route()');
run('bindManagementAppearance()');
node('settings-theme').value='dark';
node('settings-theme').onchange();
windowEvents.get('xarchive:set-theme')(broadcasts.at(-1));
assert.equal(node('html').dataset.theme, 'dark');
assert.equal(values.get('xarchive_theme'), 'dark');
assert.equal(broadcasts.at(-1).type,'xarchive:theme-change');
for (const theme of ['light','system']){
  windowEvents.get('xarchive:set-theme')({detail:{theme}});
  assert.equal(node('html').dataset.theme,theme);
  assert.equal(values.get('xarchive_theme'),theme);
}

node('shell').hidden=false;
run("updateOverview({active_tasks:1,featured_bloggers:[{user:'abc',display_name:'精选作者'}]});rememberBlogger('recent','最近作者');");
node('command-scope').options=[{}, {}, {}];
const keydown = listeners.get('keydown');
const key = (name, extra={}) => keydown({key:name,target:node('search'),preventDefault(){},...extra});
const scrollBeforeCommand=scrolls.length;
key('k',{ctrlKey:true});
await new Promise(resolve=>setImmediate(resolve));
assert.equal(node('command-dialog').open,true);
assert.equal(ctx.document.activeElement,node('search'));
assert.match(node('command-results').innerHTML,/最近作者/);
assert.match(node('command-results').innerHTML,/精选作者/);
assert.match(node('command-results').innerHTML,/#摄影/);
assert.ok(requests.some(r=>r.path==='/tags?limit=12'));
for(const [term, label] of [['硬盘','资料库与存储'],['周期','订阅计划'],['重试','工作台 · 下载'],['星标','精选博主'],['代理','下载代理'],['cookie','X 登录与 Cookie'],['脚本','脚本与扩展'],
  ...['横屏','竖屏','时长','文件体积','最小文件','MB'].map(term=>[term,'进阶筛选']),...['账号池','多账号','备用号'].map(term=>[term,'多账号 Cookie 池']),
  ...['巡检','去重','坏文件'].map(term=>[term,'媒体巡检与重复文件清理']),...['快照','热备','数据库备份'].map(term=>[term,'数据库热备快照'])]){
  assert.equal(run(`commandMatches(${JSON.stringify(term)})[0].label`),label);
}
node('search').value='@abc';
node('search').oncompositionstart();
node('search').oninput({isComposing:true});
node('search-form').onsubmit({preventDefault(){}});
assert.equal(node('command-dialog').open,true,'IME Enter should not launch another route');
node('search').oncompositionend();
await [...timers.values()].find(timer=>timer.delay===180).callback();
assert.ok(requests.some(r=>r.path==='/bloggers?q=abc&limit=6'));
assert.match(node('command-results').innerHTML,/&lt;img src=x&gt;/);
assert.doesNotMatch(node('command-results').innerHTML,/<img/);
key('ArrowDown');
assert.equal(node('search').attrs['aria-activedescendant'],'command-option-0');
key('k',{metaKey:true});
assert.equal(node('command-dialog').open,false);
assert.equal(scrolls.length,scrollBeforeCommand,'opening and closing the command must not scroll');
node('command-trigger').onclick();
node('search').value='#摄影';
node('search').oninput({});
assert.match(node('command-results').innerHTML,/私人标签/);
await node('search-form').onsubmit({preventDefault(){}});
assert.equal(new URLSearchParams(location.search).get('view'),'favorites');
assert.equal(new URLSearchParams(location.search).get('tag'),'摄影');

const queued=[];
ctx.window.xarchiveQueue={notifyQueued:data=>queued.push(data)};
const historyBeforeSubmit=historyWrites.length;
node('intake-url').value='https://x.com/abc/status/123';
node('add-dialog').showModal();
await node('intake-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
await run("action({dataset:{action:'download-user',user:'abc'}})");
assert.equal(node('add-dialog').open,false);
assert.equal(historyWrites.length,historyBeforeSubmit,'queued downloads should stay on the current page');
assert.equal(queued.length,2);
assert.equal(queued[0].task.id,'queued-1');
delete ctx.window.xarchiveQueue;

await run("action({dataset:{action:'delete-post',id:'1'}})");
assert.equal(node('delete-post-dialog').open, true);
assert.equal(requests.some(r => r.method === 'DELETE'), false, 'opening the confirmation must not delete');
run('failDelete=true');
const submit={preventDefault() {}, submitter: {disabled: false}};
await node('delete-post-form').onsubmit(submit);
assert.equal(node('delete-post-dialog').open, true, 'a failed deletion keeps the confirmation open');
assert.equal(run("posts.has('1')"), true);
run('failDelete=false');
await node('delete-post-form').onsubmit(submit);
assert.equal(node('delete-post-dialog').open, false);
assert.equal(run("posts.has('1')"), false);
assert.equal(run('feedPage.nextOffset'), 29, 'deletion must not skip the next post');
assert.equal(requests.filter(r => r.path === '/posts/1' && r.method === 'DELETE').length, 2);

const palette = selector => Object.fromEntries([...selector.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2]]));
const css = staticFile('style.css');
const feedCss = staticFile('feed.css');
const themeCss = staticFile('x-theme.css');
assert.match(themeCss, /grid-template-columns:\s*var\(--x-rail-track\)\s+minmax\(0,\s*1fr\)/);
assert.doesNotMatch(css, /\.archive-view[^{}]*\.workspace\s*\{/);
assert.match(feedCss, /\.feed-list\s*\{[^}]*width:\s*min\(760px,\s*100%\)[^}]*margin-inline:\s*auto/);
for (const selector of [/\.feed-gallery\.layout-1/, /\.layout-1 \.feed-tile/]) {
  const single = feedCss.match(new RegExp(selector.source + String.raw`\s*\{([^}]+)\}`))?.[1] || '';
  assert.match(single, /width:\s*fit-content/);
  assert.match(single, /max-width:\s*100%/);
  assert.match(single, /background:\s*transparent/);
}
const singleMedia = feedCss.match(/\.layout-1 \.feed-tile :is\(img,\s*video\)\s*\{([^}]+)\}/)?.[1] || '';
assert.match(singleMedia, /width:\s*auto/);
assert.match(singleMedia, /height:\s*auto/);
assert.match(singleMedia, /max-height:\s*min\(72vh,\s*660px\)/);
assert.match(singleMedia, /border:\s*1px solid var\(--line\)/);
assert.match(feedCss, /\.wall-sized\s*\{[^}]*aspect-ratio:\s*auto/);
assert.match(feedCss, /\.wall-ratio\s*\{[^}]*width:\s*100%[^}]*height:\s*auto/);
const columns = [...feedCss.matchAll(/@media \(min-width: (\d+)px\)\s*\{\s*\.gallery-wall\s*\{\s*--wall-columns:\s*(\d+)/g)];
assert.match(feedCss, /\.gallery-wall\s*\{\s*--wall-columns:\s*2\s*;/);
assert.deepEqual([390, 820, 1440, 1680, 1920, 3840].map(width => Number(columns.findLast(([, min]) => width >= Number(min))?.[2] ?? 2)), [2, 3, 4, 5, 5, 6]);
const light = palette(themeCss.match(/:root, :root\[data-theme="light"\]\s*\{([^}]+)\}/)[1]);
const systemDark = palette(themeCss.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/)?.[1] || '');
const manualDark = palette(themeCss.match(/:root\[data-theme="dark"\][^{]*\{([^}]+)\}/)?.[1] || '');
for (const color of ['bg', 'canvas', 'text', 'soft', 'muted', 'line', 'edge', 'hover', 'link', 'on-accent', 'selected', 'green', 'red', 'amber', 'glass', 'veil']) {
  const token = '--x-' + color;
  assert.ok(light[token] && !light[token].includes('light-dark('), token);
  assert.ok(manualDark[token] && manualDark[token] !== light[token], token);
  assert.equal(systemDark[token], manualDark[token], token);
}
assert.match(themeCss, /--canvas:\s*var\(--x-canvas\)/);
assert.equal(light['--x-canvas'],'#f5f5f7');
assert.equal(manualDark['--x-canvas'],'#161617');
assert.match(themeCss, /prefers-reduced-transparency: reduce/);
assert.match(themeCss, /--accent:\s*var\(--x-link\)/);
assert.equal(light['--x-bg'],'#fff');assert.equal(manualDark['--x-bg'],'#202022');
for(const name of ['app.js','feed.js'])assert.doesNotMatch(staticFile(name),/\sstyle\s*=|\.style(?:\.|\[)/i);
assert.match(themeCss, /:root\[data-theme="light"\]\s*\{\s*color-scheme:\s*light/);
assert.match(staticFile('index.html'), /删除归档记录和本地新下载媒体[^<]*只读旧媒体文件不会被删除[^<]*取消[^<]*保留任务记录[^<]*稍后重试/);

run(`fixturePosts=Array.from({length:32},(_,i)=>({...sample,id:String(i+1),favorite:true}));
  deleteResult={ok:true,deleted_files:1,legacy_preserved:0,cleanup_complete:false,failed_files:2};
  api=async(path,method='GET',body)=>{
    requests.push({path,method,body});
    if(path.startsWith('/tags?'))return {items:[]};
    if(path==='/stats')return {active_tasks:0,featured_bloggers:[]};
    if(method==='PATCH'){fixturePosts.find(post=>post.id===path.split('/').at(-1)).favorite=body.favorite;return {ok:true};}
    if(method==='DELETE'){fixturePosts=fixturePosts.filter(post=>post.id!==path.split('/').at(-1));return deleteResult;}
    const params=new URLSearchParams(path.split('?')[1]),offset=Number(params.get('offset'));
    const favorites=fixturePosts.filter(post=>post.favorite);
    const items=params.get('favorite')==='true'?favorites:fixturePosts;
    return {items:items.slice(offset,offset+30).map(post=>({...post})),total:items.length,snapshot:4242,
      bloggers:[{user:'abc',post_count:fixturePosts.length,media_count:fixturePosts.length,favorite_count:favorites.length}]};
  };`);
location.search = '?view=favorites&user=abc&offset=300';
const start = requests.length, historyStart = historyWrites.length;
await run('route()');
const reads = requests.slice(start).filter(request => request.path.startsWith('/posts?')).map(request => new URLSearchParams(request.path.split('?')[1]));
assert.deepEqual(reads.map(params => params.get('offset')), ['300', '30']);
assert.equal(reads[1].get('snapshot'), '4242');
assert.match(location.search, /offset=30/);
assert.deepEqual(historyWrites.slice(historyStart), ['replace']);
assert.match(node('page-number').textContent, /第 2 \/ 2 页/);
await run("togglePostFavorite('32')");
assert.equal(run("rows.get('abc').favorite_count"), 31, 'server count must not be decremented twice');

location.search = '?view=favorites&user=abc&offset=300';
run("fixturePosts=fixturePosts.slice(0,2);feedLoadMode='pages'");
await run('route()');
assert.doesNotMatch(location.search, /offset=/);
assert.match(node('page-number').textContent, /第 1 \/ 1 页（共 2 项）/);
assert.equal(run('posts.size'), 2);

location.search = '?user=abc';
run("feedLoadMode='infinite'");
await run('route()');
const counts = ['posts', 'media', 'favorites'].map(kind => {
  const element = {dataset: {['author'+kind[0].toUpperCase()+kind.slice(1)]: 'abc'},textContent:'2'};
  selectorNodes.set('[data-author-'+kind+']', [element]);
  return element;
});
const trigger = {dataset:{action:'detail',id:'1',index:'0'}, set disabled(value) {
  if (value) ctx.document.activeElement = null;
}, closest(selector) {return selector === '[data-action]' ? this : null;}};
ctx.document.activeElement = trigger;
await click({target: trigger});
assert.equal(ctx.document.activeElement, trigger, 'the media trigger must not be disabled before opening');
await run("action({dataset:{action:'delete-post',id:'1'}})");
await node('delete-post-form').onsubmit(submit);
assert.match(node('toast').textContent, /归档记录已删除[^。]*2 个本地文件清理失败[^。]*磁盘权限.*占用/);
assert.deepEqual(counts.map(count => count.textContent), ['1', '1', '1']);
assert.deepEqual(Array.from(run("Object.values(rows.get('abc')).slice(1)")), [1, 1, 1]);
await run("togglePostFavorite('2')");
assert.equal(counts[2].textContent, '0', 'in-place toggles still update the author count once');

location.search = '?post=2&user=abc';
await run('route()');
run('deleteResult={ok:true,deleted_files:1,legacy_preserved:2,cleanup_complete:true,failed_files:0}');
await run("action({dataset:{action:'delete-post',id:'2'}})");
await node('delete-post-form').onsubmit(submit);
assert.match(node('toast').textContent, /已删除归档记录.*清理 1 份新媒体.*保留 2 份只读旧媒体/);
assert.deepEqual(Array.from(run("Object.values(rows.get('abc')).slice(1)")), [0, 0, 0]);

location.search='?view=blogger&user=abc&tab=videos&task=task-1&tags=摄影%2C风景';
assert.equal(run('readRoute().tab'),'videos');
assert.equal(run('readRoute().task'),'task-1');
assert.equal(run('readRoute().tags'),'摄影,风景');
location.search='?view=favorites&user=abc';
assert.equal(run('readRoute().tab'),'bookmarks');
location.search='?q=holiday';
await run('route()');
ctx.window.scrollY=360;
ctx.renderBloggerProfile=async()=>'<div id="profile-tab-bar"></div><div id="profile-feed-controls">博主图片</div>';
ctx.afterRenderProfile=()=>{};
await run("navigate('archive',{user:'abc',tab:'images'})");
assert.match(node('content').innerHTML,/博主图片/);
assert.equal(node('profile-back').hidden,false);
assert.equal(node('feed-toolbar').parentElement,node('profile-tab-bar'));
assert.equal(node('applied-filters').parentElement,node('profile-feed-controls'));
const context=run('getReturnContext()');
assert.equal(context.label,'返回搜索结果');
assert.equal(context.context.top,360);
run("togglePopup($('filter-trigger'))");
const applyingProfileFilters=node('advanced-filter-form').onsubmit({preventDefault() {}});
assert.equal(ctx.document.activeElement,ctx.document.body,'moving the toolbar blurs the filter trigger');
await applyingProfileFilters;
assert.equal(node('feed-toolbar').parentElement,node('profile-tab-bar'));
assert.equal(ctx.document.activeElement,node('filter-trigger'),'applying profile filters restores focus after moving the toolbar');
await run("navigate('archive',{user:'abc',tab:'downloads',task:'tsk'})");
assert.equal(node('archive-filters').hidden,true);
assert.equal(node('feed-toolbar').hidden,true);
assert.equal(run('getReturnContext().label'),'返回搜索结果');
await run('navigateBackFromProfile()');
assert.equal(location.search,'?q=holiday');
assert.deepEqual(scrolls.at(-1),[0,360]);

for (const [url, tabs, title, add, bookmarks] of [
  ['',true,'媒体库',false,false],
  ['?view=videos',true,'仅视频',false,false],
  ['?view=favorites',false,'书签',false,true],
  ['?view=bloggers',false,'博主',true,false],
  ['?view=tasks',false,'工作台',true,false],
  ['?view=subscriptions',false,'订阅',true,false],
  ['?view=settings',false,'设置',false,false],
  ['?view=exports',false,'导出',false,false],
]){
  location.search=url;
  await run('route()');
  assert.equal(node('archive-filters').hidden,!tabs,url);
  assert.equal(node('page-head').hidden,false,url);
  assert.equal(node('workbench-nav').hidden,!/view=(tasks|subscriptions|exports)/.test(url),url);
  assert.equal(node('assist-inner').hidden,Boolean(url),url);
  assert.equal(node('page-title').textContent,title,url);
  assert.equal(node('page-add').hidden,!add,url);
  assert.equal(node('page-export-bookmarks').hidden,!bookmarks,url);
  assert.equal(node('applied-filters').hidden,true,url);
  if(bookmarks){
    assert.equal(node('feed-toolbar').parentElement,node('page-head-actions'));
    await run("action({dataset:{action:'search-bookmarks'}})");
    assert.equal(node('command-scope').value,'favorites');
    run('closeCommand()');
    await run("action({dataset:{action:'export-bookmarks'}})");
    assert.equal(run('exportContext().scope'),'bookmarks');
  }
}

const aliasStart=requests.length;
for(const [word,section,id] of [['账号池','account','management-accounts'],['去重','about','management-maintenance'],['数据库备份','about','management-backups']]){
  let scrolled=false;node(id).scrollIntoView=()=>{scrolled=true;};
  await run(`commandMatches(${JSON.stringify(word)})[0].run()`);
  assert.equal(new URLSearchParams(location.search).get('section'),section);
  assert.equal(ctx.document.activeElement,node(id));
  assert.ok(scrolled);
}
await run("commandMatches('横屏')[0].run()");
assert.equal(node('advanced-filters').hidden,false);
assert.ok(requests.slice(aliasStart).every(request=>request.method==='GET'));

run(`dismissPopup();testVideos=[
  {post_id:'51',media_id:501,user:'abc',text:'同一张推文',video_count:2,video_index:1,poster_url:'/p/501.webp'},
  {post_id:'51',media_id:502,user:'abc',text:'同一张推文',video_count:2,video_index:2},
  {post_id:'52',media_id:503,user:'abc',text:'在下一页'}
];
api=async path=>{
  requests.push({path,method:'GET'});
  if(path.startsWith('/media/videos?')){
    const cursor=new URLSearchParams(path.split('?')[1]).get('cursor');
    return {items:cursor?testVideos.slice(2):testVideos.slice(0,2),total:3,next_cursor:cursor?null:'more-videos'};
  }
  return {items:[{...sample,is_long:1,quote_ref:{unavailable:true},media:[coverVideo,...sample.media]}],total:1,snapshot:4};
};`);
location.search='?view=videos&tags=摄影,风景&tags_mode=all&collection_id=7&min_size=400&min_duration=0&order=timeline';
const mounted=[], restored=[];
const holder=id=>({dataset:{videoCard:id},replaceChildren(){}});
const holders=[holder('501'),holder('502')];
node('feed-items').querySelectorAll=selector=>selector.startsWith('[data-video-card]')?holders.filter(card=>!card.dataset.xVideoMediaId):[];
let reelOptions;
ctx.window.XArchiveVideoPlayer={
  createPlayer(options){reelOptions=options;return {destroy(){}};},
  mountInline(card,item,options){card.dataset.xVideoMediaId=item.media_id;mounted.push({item,options});},
  restorePlayback(position){restored.push(position);}
};
await run('route()');
const request=new URL(requests.at(-1).path,'https://test.invalid');
assert.equal(request.pathname,'/media/videos');
assert.equal(request.searchParams.get('order'),'timeline');
assert.equal(request.searchParams.get('min_size'),'400');
assert.equal(request.searchParams.get('min_duration'),'0');
assert.equal(request.searchParams.get('tags_mode'),'all');
assert.equal(request.searchParams.get('collection_id'),'7');
assert.deepEqual(mounted.map(({item})=>item.media_id),['501','502']);
assert.equal(mounted[1].item.poster_url,undefined);
assert.equal(mounted[1].options.openOptions().nextCursor,'more-videos');
assert.equal(mounted[1].options.openOptions().items.length,2);
const beforeRestore=requests.length;
holders.push(holder('503'));
reelOptions.onRestore({mediaId:'503',found:false,time:47,entryCursor:'more-videos',cursor:null,items:run('testVideos')});
assert.equal(requests.length,beforeRestore,'restore reuses the prefetched page');
assert.equal(restored[0].time,47);
assert.equal(mounted.at(-1).item.media_id,'503');
assert.match(node('feed-status').textContent,/已浏览全部 3 条视频/);
assert.equal(run("posts.get('51').media.length"),2);

await run("navigate('images')");
assert.match(requests.at(-1).path,/view=images/);
assert.match(node('content').innerHTML,/class="wall-card"/);
assert.doesNotMatch(node('content').innerHTML,/<video\b/);
run("showDetail('1')");
assert.equal(ctx.viewerCall.items.length,1);
assert.equal(ctx.viewerCall.items[0].kind,'image');
await run("navigate('long_quote')");
assert.match(requests.at(-1).path,/view=long_quote/);
assert.match(node('content').innerHTML,/长文<\/p>.*引用原帖已删除或不可见。/s);
await run("action({dataset:{action:'export-current'}})");
assert.equal(new URLSearchParams(location.search).get('view'),'exports');
assert.equal(run('exportContext().filters.kind'),'long');
assert.equal(node('view-exports').hidden,false);
const settingsStart=historyWrites.length;
await run("commandMatches('自动工作窗口').find(row=>row.label==='自动工作窗口').run()");
assert.equal(new URLSearchParams(location.search).get('section'),'schedule');
assert.equal(new URLSearchParams(location.search).get('settings_field'),'schedule-window');
assert.equal(historyWrites.length,settingsStart+1,'settings routing must not navigate recursively');
console.log('三栏挂载、四个归档视图、视频游标与回位、筛选、旧深链和主题通过');

test('筛选和快速搜索可打开合集管理，帖子勾选同步真实成员状态',async()=>{
  run(`collectionFixtures=[{id:7,name:'<已存在>',post_count:1}];inCollection=true;failCollectionWrite=false;
    api=async(path,method='GET',body)=>{
      requests.push({path,method,body});
      if(path==='/collections'&&method==='GET')return {items:collectionFixtures.slice()};
      if(path==='/collections'&&method==='POST'){const item={id:8,name:body.name,post_count:0};collectionFixtures.push(item);return item;}
      if(path==='/collections/8'&&method==='PATCH'){collectionFixtures[1].name=body.name;return collectionFixtures[1];}
      if(path==='/collections/8'&&method==='DELETE'){collectionFixtures.pop();return {ok:true};}
      if(path==='/collections/7/posts'&&method==='PUT'){
        if(failCollectionWrite)throw Error('合集写入失败');
        inCollection=Boolean(body.add_ids.length);return {ok:true};
      }
      if(path.startsWith('/posts?')){return {items:inCollection?[sample]:[],total:inCollection?1:0};}
      return {items:[]};
    };`);
  node('feed-collection').parentElement=node('collection-field');node('collection-field').appendHTML='';
  run("togglePopup($('filter-trigger'))");await Promise.resolve();
  assert.match(node('collection-field').appendHTML,/管理合集/);
  assert.equal(run("commandMatches('新建合集')[0]?.label"),'管理合集');
  const actions=node('post-actions-content');
  await run("action({dataset:{action:'manage-collections'}})");
  assert.match(actions.innerHTML,/&lt;已存在&gt;/);
  const submit=name=>actions.onsubmit({preventDefault(){},target:{elements:{name:{value:name}}},submitter:{}});
  const click=(collectionCommand,id)=>actions.onclick({target:{closest:()=>({dataset:{collectionCommand,id}})}});
  await submit('新合集');
  await click('rename','8');
  await submit('改名完成');
  assert.match(actions.innerHTML,/改名完成/);
  let warning;ctx.confirm=message=>{warning=message;return true;};
  await click('delete','8');
  assert.match(warning,/删除合集不删帖子和书签/);
  assert.doesNotMatch(actions.innerHTML,/改名完成/);
  node('post-actions-dialog').close();run('dismissPopup();posts=new Map([[sample.id,sample]])');
  run("showPostActions('1')");
  assert.match(actions.innerHTML,/加入\/移出合集/);
  await run("action({dataset:{action:'post-collections',id:'1'}})");
  assert.match(actions.innerHTML,/value="7" checked/);
  assert.ok(requests.some(request=>request.path.startsWith('/posts?')&&new URLSearchParams(request.path.split('?')[1]).get('collection_id')==='7'));
  const member={type:'checkbox',value:'7',checked:false};
  await actions.onchange({target:member});
  assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1))),{path:'/collections/7/posts',method:'PUT',body:{add_ids:[],remove_ids:['1']}});
  member.checked=true;await actions.onchange({target:member});
  assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1))),{path:'/collections/7/posts',method:'PUT',body:{add_ids:['1'],remove_ids:[]}});
  run('failCollectionWrite=true');
  member.checked=false;await actions.onchange({target:member});
  assert.equal(member.checked,true);
  assert.equal(node('feed-collection-feedback').textContent,'合集写入失败');
});

test('博主档案保留标签，独立队列不再挤占资料正文',()=>{
  const profile=staticFile('profile.js');
  assert.match(profile,/id="profile-tab-bar" class="x-tab-bar"><nav class="profile-tabs"/);
  assert.doesNotMatch(profile,/id="profile-queue-slot"/);
  assert.match(index,/<button[^>]*data-action="all-tasks">查看全部任务<\/button>/);
});

test('移动端次要页面操作保留展开状态，选择所有博主后焦点返回主内容', async () => {
  const more=node('mobile-more'), menu=node('mobile-nav-menu');
  run("api=async path=>path==='/settings'?{}:{items:[]}");
  more.onclick();
  assert.equal(menu.open,true);
  assert.equal(more.attrs['aria-expanded'],'true');
  menu.close();
  menu.onclose();
  assert.equal(more.attrs['aria-expanded'],'false');
  more.onclick();
  const option={dataset:{nav:'bloggers'},closest:selector=>selector==='#mobile-nav-menu'?menu:null};
  await click({target:{closest:selector=>selector==='[data-nav]'?option:null}});
  assert.equal(menu.open,false);
  assert.equal(new URLSearchParams(location.search).get('view'),'bloggers');
  assert.equal(ctx.document.activeElement,node('main-content'));
});

test('新主题在浅深表面上保持正文、强调色和主要操作的可读对比度', () => {
  const luminance=hex=>{
    const six=hex.slice(1).padEnd(6,'0');
    const rgb=(hex.length===4?[...hex.slice(1)].map(c=>c+c):six.match(/../g)).map(c=>parseInt(c,16)/255);
    return rgb.map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4)
      .reduce((sum,c,index)=>sum+c*[.2126,.7152,.0722][index],0);
  };
  const ratio=(a,b)=>{const values=[luminance(a),luminance(b)].sort((x,y)=>x-y);return (values[1]+.05)/(values[0]+.05);};
  for(const theme of [light,manualDark]){
    const get=key=>theme['--x-'+key];
    for(const [fg,bg] of [['text','canvas'],['muted','bg'],['muted','canvas'],['link','bg'],['link','selected'],['on-accent','link']]){
      assert.ok(ratio(get(fg),get(bg))>=4.5,fg+' on '+bg);
    }
    assert.ok(ratio(get('edge'),get('bg'))>=3,'input outline');
  }
});


test('搜索是独立非模态页面并复用原来的帖子与作者检索',async()=>{
  run("api=async path=>{requests.push({path});return {items:[],total:0};}");
  location.search='?view=search';
  await run('route()');
  assert.equal(node('search-page').hidden,false);
  assert.equal(node('command-content').parentElement,node('search-page'));
  assert.equal(Boolean(node('command-dialog').open),false);
  node('search').value='测试检索';
  node('search').oninput({isComposing:false});
  await node('search-form').onsubmit({preventDefault(){}});
  assert.equal(new URLSearchParams(location.search).get('q'),'测试检索');
  assert.ok(requests.some(r=>r.path.startsWith('/posts?')&&new URLSearchParams(r.path.split('?')[1]).get('q')==='测试检索'));
  assert.equal(node('command-dialog').open,false);
});

test('作者筛选复用帖子查询的 user 参数，不把媒体库跳成博主档案',async()=>{
  location.search='?author=abc&kind=image';
  await run('route()');
  assert.equal(run('state.user'),'');
  assert.equal(run('state.author'),'abc');
  assert.equal(run("archiveParams().get('user')"),'abc');
  assert.equal(run("archiveParams().has('author')"),false);
  assert.match(node('filter-context').innerHTML,/作者：@abc/);
});
