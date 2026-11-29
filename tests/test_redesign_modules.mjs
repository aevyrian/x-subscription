import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const video = () => require('../xarchive/static/video_player.js');
const exports = () => require('../xarchive/static/export_studio.js');
function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url, method: init.method || 'GET', body: init.body && JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    const value = await handler(call);
    return value instanceof Response ? value : Response.json(value);
  };
  return { fetch, calls };
}
const attachment = (id, post = '100', kind) => ({ media_id: id, post_id: post, url: `/api/v1/media/${id}`, kind });

test('视频队列在最后两条共享预取，严格按附件 ID 去重并保持游标和随机种子', async () => {
  const { fetch, calls } = mockFetch(({url}) => url.includes('cursor=p2')
    ? { items: [attachment('3'), {mediaId:4,post_id:'100',kind:'quote',url:'/api/v1/media/4'}, attachment(5, '200')], next_cursor: null }
    : { items: [attachment(1, '100', 'unknown'), attachment(2, '100', 'long'), attachment(3)], next_cursor: 'p2', seed: 'stable' });
  const queue = video().createPagedVideos({ fetch, filters: { order:'random', min_size:100, offset:30 } });
  await queue.load();
  assert.deepEqual(queue.items.map(x => [x.media_id,x.kind,x.postKind]), [
    ['1','video','unknown'], ['2','video','long'], ['3','video',undefined]
  ]);
  await queue.prefetch(0);
  assert.equal(calls.length, 1);
  await Promise.all([queue.prefetch(1), queue.prefetch(2)]);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /seed=stable/);
  assert.match(calls[1].url, /min_size=100/);
  assert.doesNotMatch(calls[1].url, /offset=/);
  assert.deepEqual(queue.items.map(x => x.media_id), ['1','2','3','4','5']);
  assert.equal(queue.items[3].postKind,'quote');
  assert.equal(queue.items[1].post_id, queue.items[2].post_id);
  assert.equal(await queue.move(4, 1), 4);
  assert.equal(await queue.move(0, -1), 0);
});

test('视频信息流首屏与续页按附件注册并保留帖子类型', () => {
  const source = readFileSync(new URL('../xarchive/static/feed.js', import.meta.url), 'utf8');
  const posts = new Map();
  const registerVideos = runInNewContext(source + '\nregisterVideos', {posts,postOrder:[],document:{addEventListener(){}}});
  const page = {items:[],byId:new Map(),cursors:new Set()};
  const first = registerVideos(page, {items:[attachment(1, '100', 'unknown'), attachment(2, '100', 'long')],next_cursor:'p2'});
  assert.deepEqual(Array.from(first, x => [x.media_id,x.kind,x.postKind]), [['1','video','unknown'],['2','video','long']]);
  assert.equal(page.cursor,'p2');
  const second = registerVideos(page, {items:[attachment(2, '100', 'long'),{mediaId:3,post_id:'200',kind:'quote'}]});
  assert.deepEqual(Array.from(second, x => [x.media_id,x.kind,x.postKind]), [['3','video','quote']]);
  assert.deepEqual(page.items.map(x => x.media_id), ['1','2','3']);
  assert.equal(posts.get('200').media[0],second[0]);
  assert.equal(page.cursor,null);
});

test('旧媒体接口只接受真实视频，空重叠页不会让下一条失效', async () => {
  const { fetch, calls } = mockFetch(({url}) => {
    if (url.includes('/videos')) return new Response(null, {status:404});
    if (url.includes('cursor=next')) return {items:[attachment(9)], next_cursor:'last'};
    if (url.includes('cursor=last')) return {items:[attachment(10)], next_cursor:null};
    return {items:[{id:'80', kind:'original', text:'text', media:[{media_id:7,kind:'image'},{mediaId:8},{id:9,kind:'video'}]}],next_cursor:'next'};
  });
  const queue = video().createPagedVideos({fetch});
  await queue.load();
  assert.deepEqual(queue.items.map(x=>[x.media_id,x.postKind]), [['9','original']]);
  assert.equal(await queue.move(0, 1), 1);
  assert.deepEqual(queue.items.map(x=>x.media_id), ['9','10']);
  assert.equal(calls.filter(c=>c.url.includes('/videos')).length, 1);
});

test('键盘和竖滑动作不干扰备注输入、横滑或连续按键', () => {
  const {keyAction, swipeDirection} = video();
  for(const [key, result] of [['ArrowUp',-1],['k',-1],['ArrowDown',1],['J',1],[' ','toggle'],['Escape','close']]) {
    assert.equal(keyAction({key}),result);
  }
  assert.equal(keyAction({key:'j', target:{closest:()=>true,tagName:'TEXTAREA'}}), null);
  assert.equal(keyAction({key:'ArrowDown', repeat:true}),null);
  assert.equal(swipeDirection([100,200],[110,140]),1);
  assert.equal(swipeDirection([100,100],[110,160]),-1);
  assert.equal(swipeDirection([100,100],[180,158]),0);
  assert.equal(swipeDirection([100,100],[100,142]),0);
});

test('封面用独立探针，失败后只移除 poster 并继续使用原视频', () => {
  class ImageProbe { constructor(){ImageProbe.last=this;} }
  const attributes = new Map([['src','/api/v1/media/9']]);
  const player = {setAttribute:(k,v)=>attributes.set(k,v),removeAttribute:k=>attributes.delete(k)};
  const {applyPoster} = video();
  assert.equal(applyPoster(player, {other_photo:'/api/v1/media/8'}, {Image:ImageProbe}), 'fallback');
  let status;
  applyPoster(player, {poster_url:'/api/v1/media/9/thumb'}, {Image:ImageProbe, onState:s=>status=s});
  assert.equal(attributes.get('poster'),'/api/v1/media/9/thumb');
  ImageProbe.last.onerror();
  assert.equal(status,'fallback');
  assert.equal(attributes.has('poster'),false);
  assert.equal(attributes.get('src'),'/api/v1/media/9');
});

test('容器真全屏同步发起，拒绝和不支持都明确降级', async () => {
  const {requestReelFullscreen} = video();
  const document = {};
  const node = { requestFullscreen(){ document.fullscreenElement = this; return Promise.resolve(); } };
  const result = requestReelFullscreen(node,document);
  assert.equal(document.fullscreenElement,node);
  assert.equal((await result).mode,'fullscreen');
  for (const bad of [{}, { requestFullscreen(){ throw Error('denied'); } }, { requestFullscreen:()=>Promise.reject(Error('denied')) }]) {
    const status = await requestReelFullscreen(bad, {});
    assert.equal(status.mode,'overlay');
    assert.match(status.message,/站内沉浸/);
  }
});

test('关闭恢复原入口焦点和精确滚动，并同步当前已渲染视频的播放秒数', () => {
  const happenings = [];
  const player = { readyState:1, duration:120, currentTime:0 };
  const card = {scrollIntoView:()=>assert.fail('不能滚动到当前视频'),querySelector:key=>key==='video'?player:null};
  video().restorePlayback({mediaId:'2', originId:'1', time:47, left:5, top:220,
    scroller:{scrollTo:position=>happenings.push(position)}, findItem:id=>id==='2'?card:null,
    trigger:{isConnected:true,focus:options=>happenings.push(options)}});
  assert.deepEqual(happenings, [{preventScroll:true},{left:5,top:220,behavior:'instant'}]);
  assert.equal(player.currentTime,47);
});

test('退出原生全屏仍保留当前视频，显式关闭才回到原入口', async () => {
  const document = new EventTarget();
  const scroll = [];
  const window = {scrollX:5,scrollY:84,scrollTo:position=>scroll.push(position)};
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag; this.ownerDocument = document; this.children = []; this.dataset = {};
      this.classList = {toggle() {},add() {}};
      this.currentTime = 0; this.duration = 120; this.readyState = 1; this.paused = true; this.isConnected = true;
    }
    append(...nodes) { for (const node of nodes) {this.children.push(node); node.parentElement = this;} }
    remove() { this.parentElement.children.splice(this.parentElement.children.indexOf(this),1); }
    replaceChildren(...nodes) {this.children=[];this.append(...nodes);}
    setAttribute() {}
    removeAttribute() {}
    focus(options) { document.activeElement = this; this.focusOptions = options; }
    scrollIntoView() {this.located = true;}
    pause() {this.paused = true;}
    play() {this.paused = false;return Promise.resolve();}
    matches(tag) {return this.tag === tag;}
    querySelector(tag) {return this.children.find(child=>child.tag===tag);}
    requestFullscreen() {document.fullscreenElement = this;document.dispatchEvent(new Event('fullscreenchange'));return Promise.resolve();}
  }
  Object.assign(document,{createElement:tag=>new Element(tag),body:new Element('body'),defaultView:window,querySelectorAll:()=>[card1,card2]});
  const card1 = new Element('article'), card2 = new Element('article');
  for (const [index,card] of [card1,card2].entries()) {
    card.dataset.xVideoMediaId = String(index + 1);
    card.append(new Element('video'));
    document.body.append(card);
  }
  const trigger = new Element('button');
  card1.append(trigger);
  trigger.focus();
  const {fetch} = mockFetch(()=>({items:[]}));
  const player = video().createPlayer({document,fetch});
  const items = [attachment(1, '100', 'long'), {...attachment(2, '200', 'quote'),quote:{text:'引文'}}];
  await player.open({items,item:items[0],nextCursor:null,trigger,time:13});
  const overlay = document.fullscreenElement, screen = overlay.children[0].children[0];
  const playing = () => screen.children[0].children[0];
  assert.equal(player.current?.postKind,'long');
  assert.equal(playing().currentTime,13);
  const first = playing();
  const key = Object.assign(new Event('keydown',{cancelable:true}),{key:'ArrowDown'});
  document.dispatchEvent(key);
  await Promise.resolve();
  assert.equal(first.paused,true);
  assert.equal(player.current.media_id,'2');
  assert.equal(player.current.postKind,'quote');
  playing().currentTime = 77;
  window.scrollX = 20;
  window.scrollY = 500;
  document.fullscreenElement = null;
  document.dispatchEvent(new Event('fullscreenchange'));
  assert.equal(player.current.media_id,'2');
  assert.equal(playing().currentTime,77);
  assert.equal(playing().paused,false);
  assert.ok(document.body.children.includes(overlay));
  assert.deepEqual(scroll,[]);
  assert.notEqual(document.activeElement,trigger);
  player.close();
  assert.equal(player.current,null);
  assert.equal(document.activeElement,trigger);
  assert.deepEqual(trigger.focusOptions,{preventScroll:true});
  assert.equal(card2.children[0].currentTime,77);
  assert.equal(card2.located,undefined);
  assert.deepEqual(scroll,[{left:5,top:84,behavior:'instant'}]);
  assert.equal(card1.inert,false);
  assert.equal(document.body.children.length,2);
});

const preview = extra => ({snapshot_id:'snap', matched:3, excluded:2, body_chars:60, template_chars:9, tokens:30,
  tokenizer:'approx_cjk_latin_v1', volume_plan:[{index:1,bytes:60,estimated_tokens:30}],
  coverage_warnings:[{code:'unknown_kind',count:1},{code:'truncated',count:2}],
  samples:[{text:'第一条'},{text:'第二条'},{text:'第三条'},{text:'不展示'}], ...extra});

test('导出各范围传递条件，换入口时私人备注和标签重新默认关闭', async () => {
  const {fetch,calls}=mockFetch(()=>preview());
  const s=exports().createExportStudio({fetch});
  const contexts = [
    [{scope:'current',filters:{q:'词',tag:'分类'}}, {q:'词',tag:'分类'}],
    [{scope:'author',user:'@alice'}, {user:'alice'}],
    [{scope:'bookmarks'}, {favorite:true}],
    [{scope:'collection',collection_id:'3'}, {collection_id:'3'}],
    [{scope:'selected',post_ids:['a','a','b']}, {post_ids:['a','b']}],
  ];
  for (const [context, required] of contexts) {
    s.setOptions({include_notes:true,include_tags:true});
    s.setContext(context);
    await s.refresh();
    const body=calls.at(-1).body;
    assert.equal(body.include_notes,false);
    assert.equal(body.include_tags,false);
    for(const [key,value] of Object.entries(required)) assert.deepEqual(body[key],value);
  }
});

test('AI 默认预算适用于预览，默认模板随快照提交，不能默认带私人字段', async () => {
  const {fetch,calls}=mockFetch(({url})=>url.endsWith('/preview')?preview():{id:'done',status:'succeeded'});
  const s=exports().createExportStudio({fetch,defaults:{token_budget:16000,reply_reserve:1000,format:'jsonl',template_version:'v1',include_notes:true}});
  await s.refresh();
  assert.equal(calls[0].body.token_budget,16000);
  assert.equal(calls[0].body.reply_reserve,1000);
  assert.equal(calls[0].body.format,'jsonl');
  assert.equal(calls[0].body.include_notes,false);
  await s.download();
  assert.equal(calls.find(row=>row.url.endsWith('/exports')).body.template_version,'v1');
});

test('从书签或博主筛选进入时保留明确的范围，私人字段仍关闭', async () => {
  const {fetch,calls}=mockFetch(()=>preview());
  const s=exports().createExportStudio({fetch,context:{scope:'current',filters:{view:'favorites',user:'alice',include_replies:'1'}}});
  await s.refresh();
  assert.equal(calls[0].body.user,'alice');
  assert.equal(calls[0].body.favorite,true);
  assert.equal('view' in calls[0].body,false,'书签入口视图要转换成 API 支持的 favorite 参数');
  assert.equal(calls[0].body.include_replies,true);
  assert.equal(calls[0].body.include_tags,false);
  s.setContext({scope:'author',user:'alice'});await s.refresh();
  assert.equal(calls[1].body.include_replies,false);
  assert.equal('favorite' in calls[1].body,false);
  for (const post_ids of ['11,22',[]]) {
    s.setContext({scope:'current',user:'alice',post_ids});await s.refresh();
    assert.match(s.getState().previewError,/已选帖子/);
    assert.equal(calls.length,2,'未明确选择帖子时不能提交 ID 或扩大为全部归档');
  }
});

test('预览显示正文与模板、覆盖告警和最多三条样本，慢旧请求不能覆盖新结果', async () => {
  let finish, signalStarted;
  const started = new Promise(resolve=>{signalStarted=resolve;});
  const {fetch}=mockFetch(({body})=>body.q==='旧' ? new Promise(resolve=>{finish=resolve;signalStarted();}) : preview({matched:9,
    coverage_warnings:{unknown_kind:1,truncated_body:2}}));
  const {createExportStudio,previewText}=exports();
  const s=createExportStudio({fetch,context:{filters:{q:'旧'}}});
  const old=s.refresh();
  await started;
  s.setContext({filters:{q:'新'}});
  await s.refresh();
  finish(preview({matched:1}));
  await old;
  const view=previewText(s.getState().preview);
  assert.match(view.summary,/匹配 9 条.*排除 2 条.*正文 60.*模板 9.*30 Token/);
  assert.match(view.warnings.join(' '),/未知.*截断/);
  assert.deepEqual(view.samples,['第一条','第二条','第三条']);
});

test('六千余条深度筛选只提交结构化条件，由服务端预览全部匹配', async () => {
  const filters={user:'alice',q:'词',favorite:true,tag:'x',tags:'a,b',tags_mode:'all',collection_id:'3',
    date_from:'2026-06-01',date_to:'2026-06-02',has_note:true,kind:'video',view:'long_quote',post_kinds:'original,reply',
    include_replies:true,orientation:'portrait',min_duration:0,max_duration:90,min_size:1024};
  const {fetch,calls}=mockFetch(()=>preview({matched:6300,filter_summary:filters}));
  const studio=exports().createExportStudio({fetch,context:{filters}});
  await studio.refresh();
  assert.deepEqual(calls.map(({method,url})=>[method,url]),[['POST','/api/v1/exports/preview']]);
  for (const [key,value] of Object.entries(filters)) assert.deepEqual(calls[0].body[key],value);
  assert.equal('post_ids' in calls[0].body,false);
  assert.ok(Buffer.byteLength(JSON.stringify(calls[0].body)) < 1024);
  assert.equal(studio.getState().preview?.matched,6300);
});

test('视频入口别名与路由数字转成真实预览接口接受的类型', async () => {
  const {fetch,calls}=mockFetch(()=>preview({filter_summary:{kind:'video',min_duration:0,max_duration:2.5,min_size:1024}}));
  const studio=exports().createExportStudio({fetch,context:{filters:{view:'videos',min_duration:'0',max_duration:'2.5',min_size:'1024'}}});
  await studio.refresh();
  const [call]=calls;
  assert.equal('view' in call.body,false);
  assert.deepEqual([call.body.kind,call.body.min_duration,call.body.max_duration,call.body.min_size],['video',0,2.5,1024]);
  assert.equal(studio.getState().previewState,'ready');
});

test('旧端未确认深度筛选时不能显示扩大后的预览、下载或外发', async () => {
  const {fetch,calls}=mockFetch(()=>preview({filter_summary:{kind:'video'}}));
  const studio=exports().createExportStudio({fetch,context:{filters:{kind:'video',orientation:'portrait'}}});
  await studio.refresh();
  assert.equal(studio.getState().preview,undefined);
  assert.match(studio.getState().previewError,/未确认.*筛选/);
  await assert.rejects(studio.download(),/预览/);
  await assert.rejects(studio.prepare('c1'),/预览/);
  assert.equal(calls.length,1);
});

test('导出任务轮询成功后下载真实格式，Markdown 复制使用服务端 copy_content', async () => {
  const downloads=[], written=[];
  const {fetch,calls}=mockFetch(({url,body})=>{
    if(url.endsWith('/preview')) return preview({can_copy_inline:true});
    if(url.endsWith('/job-a')) return {export_id:'job-a',status:'succeeded',manifest:{volumes:[{index:1}]}};
    if(body.format==='markdown') return {export_id:'job-b',status:'succeeded',copy_content:'已核对正文'};
    return {export_id:'job-a',status:'running'};
  });
  const s=exports().createExportStudio({fetch,polling:0,onDownload:url=>downloads.push(url),
    navigator:{clipboard:{writeText:async text=>written.push(text)}}});
  await s.refresh();
  await s.download('jsonl');
  await s.copy();
  assert.equal(downloads[0],'/api/v1/exports/job-a/download?volume=1');
  assert.deepEqual(written,['已核对正文']);
  assert.equal(calls.some(c=>c.url.endsWith('/job-a')&&c.method==='GET'),true);
  assert.equal(calls.filter(c=>c.url.endsWith('/download')).length,0);
});

test('只取消已接受的本地导出任务，不下载已取消的成品', async () => {
  let onAccepted;
  const accepted=new Promise(resolve=>{onAccepted=resolve;});
  const {fetch,calls}=mockFetch(({url,method})=>{
    if(url.endsWith('/preview'))return preview();
    if(url.endsWith('/exports'))return {id:'local',status:'running'};
    if(url.endsWith('/cancel')&&method==='POST')return {id:'local',status:'cancelled'};
    return {id:'local',status:'succeeded'};
  });
  const downloads=[];
  const s=exports().createExportStudio({fetch,polling:1,onDownload:url=>downloads.push(url),onChange:state=>{
    if(state.exportJob?.status==='running')onAccepted();
  }});
  assert.equal(typeof s.cancelExport,'function');
  await s.refresh();
  const started=s.download();
  const stopped=assert.rejects(started,/已取消/);
  await accepted;
  await s.cancelExport();
  await stopped;
  assert.deepEqual(calls.filter(row=>row.url.endsWith('/cancel')).map(({url,method})=>[url,method]),[['/api/v1/exports/local/cancel','POST']]);
  assert.deepEqual(downloads,[]);
});

test('复制上限按 UTF-8 计算，拒绝过大内容并回退至选中文本', async () => {
  const {copyText}=exports();
  const exact='中'.repeat(87381)+'a';
  const copies=[];
  const navigator={clipboard:{writeText:async s=>copies.push(s)}};
  assert.equal((await copyText(exact,{navigator})).status,'copied');
  const oversized=await copyText(exact+'a',{navigator});
  assert.equal(oversized.status,'too_large');
  assert.match(oversized.message,/按卷复制.*ZIP/);
  assert.equal(copies.length,1);
  let fallback;
  const area={style:{},setAttribute(){},select(){fallback=this.value;},remove(){}};
  const document={createElement:()=>area,body:{append(){}},execCommand:()=>true};
  navigator.clipboard.writeText=async()=>{throw Error('blocked');};
  assert.equal((await copyText('测试',{navigator,document})).status,'copied');
  assert.equal(fallback,'测试');
  document.execCommand=()=>false;
  assert.equal((await copyText('可手动复制',{navigator,document})).text,'可手动复制');
});

test('连接管理拒绝回显凭据及原始错误，空密钥保留、清空走显式标志', async () => {
  const secret='do-not-echo-key';
  const connection={id:'c1',name:'端口',type:'openai_compatible',enabled:true,key_configured:true,
    api_key:secret,key:secret,endpoint:`https://user:${secret}@example.com/chat?token=${secret}`};
  const {fetch,calls}=mockFetch(({url,method})=>url.endsWith('/test')
    ? Response.json({error:secret},{status:400}) : method==='GET' ? {items:[connection]} : connection);
  const s=exports().createExportStudio({fetch});
  assert.doesNotMatch(JSON.stringify(await s.listConnections()),new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(await s.saveConnection({id:'c1',name:'端口',api_key:secret})),new RegExp(secret));
  assert.equal(calls.at(-1).body.api_key,secret);
  await s.saveConnection({id:'c1',name:'端口',api_key:''});
  assert.equal('api_key' in calls.at(-1).body,false);
  await s.clearConnectionKey('c1');
  assert.deepEqual(calls.at(-1).body,{clear_key:true});
  await assert.rejects(s.testConnection('c1'),error=>!error.message.includes(secret));
});

test('删除分析端口使未确认的目的地失效，不发送归档', async () => {
  const {fetch,calls}=mockFetch(({url,method})=>{
    if(url.endsWith('/preview'))return preview();
    if(url.endsWith('/prepare'))return {confirm_token:'grant',target_name:'端口',target_type:'local_webhook',target_endpoint:'http://localhost:9000',fields_included:['text'],volume_count:1};
    if(method==='DELETE')return {ok:true};
    return {items:[{id:'gone',name:'端口',enabled:true,type:'local_webhook'}]};
  });
  const s=exports().createExportStudio({fetch});
  await s.refresh();await s.listConnections();
  const grant=await s.prepare('gone');
  await s.deleteConnection('gone');
  assert.deepEqual(s.getState().connections,[]);
  await assert.rejects(s.confirm(grant),/确认/);
  assert.equal(calls.at(-1).method,'DELETE');
  assert.equal(calls.at(-1).url,'/api/v1/analysis/connections/gone');
});

test('只有二次确认当前快照才能外发，失败卷可重试且未知超时不自动重发', async () => {
  const run={id:'r1', status:'partial', volumes:[{index:1,status:'succeeded'},{index:2,status:'failed'},{index:3,status:'unknown_timeout'}]};
  const {fetch,calls}=mockFetch(({url})=>{
    if(url.endsWith('/preview')) return preview();
    if(url.endsWith('/prepare')) return {confirm_token:'token',target_name:'测试',target_type:'local_webhook',target_endpoint:'http://localhost:9000',fields_included:['text'],volume_count:3};
    return run;
  });
  const s=exports().createExportStudio({fetch});
  await s.refresh();
  await assert.rejects(s.confirm(),/确认/);
  const stale=await s.prepare('c1');
  assert.equal(calls.some(c=>c.url.endsWith('/runs')),false);
  assert.doesNotMatch(JSON.stringify(stale),/confirm_token/);
  s.setOptions({include_notes:true});
  await assert.rejects(s.confirm(stale),/确认/);
  await s.refresh();
  const confirm=await s.prepare('c1');
  assert.equal(confirm.volumeCount,3);
  assert.deepEqual(confirm.fields,['text']);
  assert.equal((await s.confirm(confirm)).volumes[1].status,'failed');
  assert.equal(calls.at(-1).body.confirm_token,'token');
  assert.deepEqual(Object.keys(calls.at(-1).body).sort(),['confirm_token','connection_id','idempotency_key','snapshot_id']);
  await assert.rejects(s.confirm(confirm),/确认/);
  await s.retryRun();
  assert.match(calls.at(-1).url,/\/runs\/r1\/retry$/);
  assert.equal(calls.at(-1).body,undefined);
});

function analysisDom() {
  const checkboxes = new Set(['include_replies','include_notes','include_tags','include_media_meta']);
  function node(tag) {
    const nodes = new Map(), listeners = new Map();
    const child = key => { if (!nodes.has(key)) nodes.set(key,node(key)); return nodes.get(key); };
    return {tag,ownerDocument:document,children:[],textContent:'',dataset:{},classList:{add(){}},
      querySelector:child,elements:{namedItem(name){const field=child(name);field.type=checkboxes.has(name)?'checkbox':'';return field;}},
      append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},
      setAttribute(){},addEventListener(type,fn){listeners.set(type,fn);},click(){return listeners.get('click')?.();}};
  }
  const document={createElement:node};
  return node('root');
}

const lastRunKey='xarchive_last_analysis_run';
function analysisStorage() {
  const values=new Map();
  return {getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
}

test('离页后收到的任务仍可找回，逐卷结果只显示和复制纯文本，失败可重试并取消', async () => {
  const storage=analysisStorage(), hostile='<img src=x onerror=alert(1)>\n<script>bad()</script>';
  const run={run_id:'r1',status:'partial',volumes:[{index:1,status:'succeeded',result:hostile},{index:2,status:'failed'}]};
  let accepted, release;
  const inFlight=new Promise(resolve=>{accepted=resolve;});
  const {fetch,calls}=mockFetch(({url,method})=>{
    if(url.endsWith('/preview'))return preview();
    if(url.endsWith('/prepare'))return {confirm_token:'grant',target_name:'端口',target_endpoint:'http://localhost:9000',fields_included:['text'],volume_count:2};
    if(url.endsWith('/runs')&&method==='POST')return new Promise(resolve=>{release=resolve;accepted();});
    if(url.endsWith('/retry'))return {...run,status:'running',volumes:[run.volumes[0],{index:2,status:'running'}]};
    if(url.endsWith('/cancel'))return {...run,status:'cancelled',cancel_requested:true};
    assert.equal(url,'/api/v1/analysis/runs/r1');
    return run;
  });
  const studio=exports().createExportStudio({fetch,storage});
  await studio.refresh();
  const acceptedRun=studio.confirm(await studio.prepare('c1'));
  await inFlight;
  studio.destroy();
  release({...run,status:'running'});await acceptedRun;
  const cached=JSON.parse(storage.getItem(lastRunKey));
  assert.deepEqual(cached,{run_id:'r1',status:'running',volume_count:2});

  const container=analysisDom(), copied=[];
  const view=exports().mount(container,{fetch,storage,debounce:60000,polling:60000,navigator:{clipboard:{async writeText(text){copied.push(text);}}}});
  try {
    assert.equal(container.querySelector('.x-export-analysis details').open,true);
    await Promise.resolve();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(view.getState().run.status,'partial');
    assert.equal(calls.at(-1).url,'/api/v1/analysis/runs/r1');
    const all=parent=>[parent,...parent.children.flatMap(all)];
    const content=()=>all(container.querySelector('[data-run]'));
    const result=content().find(node=>node.tag==='pre');
    assert.equal(result.textContent,hostile);
    assert.equal(result.innerHTML,undefined);
    await content().find(node=>node.textContent==='刷新进度').click();
    assert.equal(content().find(node=>node.tag==='pre'),result,'相同进度刷新不应让结果与复制按钮丢失焦点');
    await content().find(node=>node.tag==='button'&&/复制.*结果/.test(node.textContent)).click();
    assert.deepEqual(copied,[hostile]);
    await content().find(node=>node.textContent==='只重试失败卷').click();
    assert.ok(content().some(node=>node.textContent==='第 2 卷 · 进行中'));
    await content().find(node=>node.textContent==='取消剩余卷').click();
    assert.equal(view.getState().run.status,'cancelled');
    assert.deepEqual(calls.slice(-3).map(({url})=>url),['/api/v1/analysis/runs/r1','/api/v1/analysis/runs/r1/retry','/api/v1/analysis/runs/r1/cancel']);
    assert.doesNotMatch(storage.getItem(lastRunKey),/img|grant|localhost/);
  } finally { view.destroy(); }
});

test('恢复分析遇到 404 只清理该任务缓存，不重复外发', async () => {
  const storage=analysisStorage(), {fetch,calls}=mockFetch(()=>new Response(null,{status:404}));
  storage.setItem(lastRunKey,JSON.stringify({run_id:'gone',status:'running',volume_count:1}));
  const studio=exports().createExportStudio({fetch,storage});
  await studio.refreshRun();
  assert.equal(storage.getItem(lastRunKey),null);
  assert.equal(studio.getState().run,null);
  assert.match(studio.getState().runMessage,/失效|不存在/);
  assert.deepEqual(calls.map(({method,url})=>[method,url]),[['GET','/api/v1/analysis/runs/gone']]);
});
