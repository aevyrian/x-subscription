import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const source=fs.readFileSync(new URL('../xarchive/integration/xarchive.user.js',import.meta.url),'utf8');
const trustedClick={isTrusted:true};
const settingEvent={isTrusted:true,preventDefault(){}};
function harness(resume=false,server='https://archive.test',schedule,migrated=false,{backup,activeServer,posts=[]}={}) {
  const nodes=new Map(), requests=[], lookups=[], statuses=[], timers=new Map(), intervals=[], renderedIds=new Set(), opened=[], listeners=new Map(), values=new Map([['server',server],['token','test-only']]);
  if(backup!==undefined)values.set('serverBackup',backup);
  if(activeServer!==undefined)values.set('activeServer',activeServer);
  if(resume)values.set('activeTask',{server,id:'job'});
  if(schedule!==undefined)values.set('schedule',schedule);
  if(migrated)values.set('quarterlyDefaultV1',true);
  let now=1_792_800_000_000, serial=0;
  const element=(id='')=>({hidden:['section','settings-view','feedback'].includes(id),disabled:false,textContent:'',innerHTML:'',value:'',style:{setProperty(){}},attributes:new Map(),children:[],
    classList:{values:new Set(),toggle(key,on){on?this.values.add(key):this.values.delete(key);},contains(key){return this.values.has(key);}},setAttribute(key,value){this.attributes.set(key,value);},
    get parentElement(){return this.parentNode??null;},
    get isConnected(){return this.tag==='article'?articles.includes(this):!!this.parentElement?.isConnected;},
    contains(child){return child===this||this.children.some(el=>el.contains(child));},
    matches(selector){return selector.split(',').some(s=>s===this.tag||s==='a[href*="/status/"]'&&this.href?.includes('/status/')||
      [...this.attributes].some(([key,value])=>s===`[${key}="${value}"]`));},
    closest(selector){return this.matches(selector)?this:this.parentElement?.closest(selector)??null;},
    querySelectorAll(selector){return this.children.flatMap(el=>[...(el.matches(selector)?[el]:[]),...el.querySelectorAll(selector)]);},
    querySelector(selector){return this.querySelectorAll(selector)[0]??null;},
    appendChild(child){child.remove();this.children.push(child);child.parentNode=this;return child;},
    remove(){if(this.parentNode){this.parentNode.children.splice(this.parentNode.children.indexOf(this),1);this.parentNode=null;}},
    attachShadow(){const button=element();return this.shadow={querySelector:()=>button};},
  });
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,element(id));
    return nodes.get(id);
  };
  const root={getElementById:node,querySelector:()=>node('section'),set innerHTML(value){for(const [,id] of value.matchAll(/\bid="([^"]+)"/g))renderedIds.add(id);}};
  const host={style:{setProperty(){}},attachShadow:()=>root};
  const articles=[];
  const tweet=(id,{user='example',testId=true,time=true,quote,header=true,adjacent=false}={})=>{
    const article=element();article.tag='article';
    if(testId)article.setAttribute('data-testid','tweet');
    const author=element();author.setAttribute('data-testid','User-Name');
    if(header)article.appendChild(author);
    if(id){
      const link=element();link.tag='a';link.href='https://x.com/'+user+'/status/'+id;
      if(time){const stamp=element();stamp.tag='time';link.appendChild(stamp);}
      (header&&!adjacent?author:article).appendChild(link);article.link=link;
    }
    if(quote){
      const card=element();card.setAttribute('role','link');article.appendChild(card);
      const quoteAuthor=element();quoteAuthor.setAttribute('data-testid','User-Name');card.appendChild(quoteAuthor);
      const link=element();link.tag='a';link.href='https://x.com/quoted/status/'+quote;
      const stamp=element();stamp.tag='time';link.appendChild(stamp);quoteAuthor.appendChild(link);
    }
    const controls=element(),media=element(),native=element();
    controls.setAttribute('role','group');media.setAttribute('role','group');native.setAttribute('data-testid','reply');
    controls.appendChild(native);article.appendChild(media);article.appendChild(controls);
    Object.assign(article,{controls,media});
    return article;
  };
  const window={addEventListener:(name,handler)=>listeners.set(name,handler)};window.top=window.self=window;
  let mutate=()=>{};
  const add=(id,options)=>{const article=tweet(id,options);articles.push(article);mutate();return article;};
  posts.forEach(id=>add(id));
  const context={window,document:{createElement:tag=>tag==='div'?host:element(),body:{appendChild(){}},querySelectorAll:selector=>selector.includes('article')?articles:[],addEventListener:(name,handler)=>listeners.set(name,handler)},
    location:{href:'https://x.com/example/status/123',pathname:'/example/status/123'},innerWidth:1920,innerHeight:1080,
    getComputedStyle:()=>({backgroundColor:'rgb(255, 255, 255)'}),
    URL,TextEncoder,btoa:value=>Buffer.from(value,'binary').toString('base64'),
    Date:class extends Date{static now(){return now;}},
    MutationObserver:class{constructor(fn){mutate=()=>fn([]);}observe(){}disconnect(){}},
    GM_getValue:(key,fallback)=>values.get(key)??fallback,GM_setValue:(key,value)=>values.set(key,value),GM_registerMenuCommand(){},GM_openInTab:(...args)=>opened.push(args),
    GM_xmlhttpRequest:options=>(options.url.includes('/scriptcat/bloggers/')?lookups:options.url.includes('/scriptcat/posts/status?')?statuses:requests).push(options),
    setInterval:fn=>intervals.push(fn),clearInterval(){},setTimeout:(fn,delay)=>{timers.set(++serial,{fn,delay,due:now+delay});return serial;},clearTimeout:id=>timers.delete(id)};
  vm.runInNewContext(source,context);
  const reply=(index,data,status=200)=>requests[index].onload({status,responseText:JSON.stringify(data)});
  const replyLookup=(index,data,status=200)=>lookups[index].onload({status,responseText:JSON.stringify(data)});
  const flush=async()=>{for(let n=0;n<12;n++)await Promise.resolve();};
  const nextTimer=()=>[...timers].sort((a,b)=>a[1].due-b[1].due)[0];
  const tick=async()=>{const next=nextTimer();if(next){now=Math.max(now,next[1].due);timers.delete(next[0]);next[1].fn();await flush();}};
  const runFor=async ms=>{const end=now+ms;while(nextTimer()?.[1].due<=end)await tick();now=end;};
  const navigate=path=>{context.location.pathname=path;context.location.href='https://x.com'+path;intervals.forEach(fn=>fn());};
  const hover=url=>{const [,user,,id]=new URL(url).pathname.split('/');const article=add(id,{user});listeners.get('pointerover')({target:article});};
  return {node,requests,lookups,statuses,timers,intervals,renderedIds,opened,values,articles,add,reply,replyLookup,flush,tick,runFor,navigate,hover,
    mutate:()=>mutate(),advance:ms=>{now+=ms;intervals.forEach(fn=>fn());}};
}
const app=harness();
assert.equal(app.node('schedule').value,'quarterly','New script connections default to quarterly');
app.reply(0,{ok:true,method:'password'});await app.flush();
assert.equal(app.node('post').disabled,false);
const submit=app.node('post').onclick(trustedClick);
app.node('post').onclick(trustedClick);
assert.equal(app.requests.filter(r=>r.method==='POST').length,1,'Double click must submit once');
assert.equal(app.node('post').classList.contains('primary'),true,'Click becomes active before the network replies');
assert.equal(app.node('toggle').classList.contains('active'),true);
assert.equal(app.node('post').disabled,true);
assert.equal(app.node('post').textContent,'正在提交…');
assert.match(app.node('status').textContent,/正在提交/);
for(const id of ['feedback','task-subject','progress','elapsed','tasks'])assert.equal(app.renderedIds.has(id),false,'Submission must not render a background task card');
app.advance(181_000);
assert.match(app.node('status').textContent,/正在提交/,'A pending response keeps only submission feedback');
const task={id:'job',user:'example',post_id:'123',created:1_792_800_000,status:'queued',progress:0,scanned_posts:0};
app.reply(1,{task});await submit;await app.flush();
assert.match(app.node('status').textContent,/已提交.*后台/);
assert.equal(app.node('post').disabled,false);
assert.equal(app.node('profile').disabled,false,'An accepted post must not block another submission');
assert.equal(app.node('post').textContent,'已提交');
assert.equal(app.node('toggle').classList.contains('active'),false,'The dock must stop showing busy after acceptance');
assert.equal(app.node('toggle').attributes.get('aria-busy'),'false');
app.advance(60_000);
assert.equal(app.requests.length,2,'Acceptance must not fetch or poll task progress');
assert.equal(app.timers.size,0);
const duplicate=app.node('post').onclick(trustedClick);
app.reply(2,{task,duplicate:true});await duplicate;
assert.match(app.node('status').textContent,/已在队列/);
app.navigate('/other/status/456');
assert.equal(app.node('post').textContent,'下载当前帖子');
const next=app.node('post').onclick(trustedClick);
app.navigate('/third/status/789');
assert.equal(app.node('post').disabled,true,'Only the in-flight submit prevents concurrent clicks');
app.node('profile').onclick(trustedClick);
assert.equal(app.requests.length,4);
app.reply(3,{task:{...task,user:'other',post_id:'456'}});await next;
assert.equal(app.node('post').disabled,false);
assert.equal(app.node('post').classList.contains('primary'),false,'A slow reply must not select a different post');
const third=app.node('post').onclick(trustedClick);
assert.equal(JSON.parse(app.requests[4].data).url,'https://x.com/third/status/789');
assert.equal(JSON.parse(app.requests[4].data).schedule,'once');
app.reply(4,{task:{...task,user:'third',post_id:'789'}});await third;
app.node('archive').onclick(trustedClick);
assert.equal(app.opened[0][0],'https://archive.test/?user=third','A selected post may not be archived yet');
app.navigate('/home');app.hover('https://x.com/hovered/status/987');
assert.match(app.node('subject').textContent,/@hovered/);
const hovered=app.node('post').onclick(trustedClick);
assert.equal(JSON.parse(app.requests[5].data).url,'https://x.com/hovered/status/987');
app.reply(5,{task:{...task,user:'hovered',post_id:'987'}});await hovered;
const resumed=harness(true);
resumed.reply(0,{ok:true,method:'password'});await resumed.flush();
resumed.advance(60_000);
assert.equal(resumed.requests.length,1,'Old saved tasks must not resume task requests');
assert.equal(resumed.values.get('activeTask'),null,'The old task-tracking entry must be cleared');
assert.equal(resumed.timers.size,0);
assert.equal(resumed.node('post').disabled,false);
for(const failure of ['network','timeout','unauthorized','malformed']){
  const failed=harness();failed.reply(0,{ok:true,method:'password'});await failed.flush();
  const pending=failed.node('post').onclick(trustedClick);
  if(failure==='network')failed.requests[1].onerror();
  if(failure==='timeout')failed.requests[1].ontimeout();
  if(failure==='unauthorized')failed.reply(1,{error:'denied'},401);
  if(failure==='malformed')failed.reply(1,{ok:true});
  await pending;failed.advance(60_000);
  assert.equal(failed.node('post').disabled,false,'Failure must release the in-flight submit lock');
  assert.equal(failed.node('post').classList.contains('primary'),false);
  assert.equal(failed.requests.length,2,'An uncertain result must never automatically resubmit or poll');
  assert.equal(failed.timers.size,0);
  assert.match(failed.node('status').textContent,{network:/无法连接/,timeout:/超时.*网站.*检查/,unauthorized:/连接密码/,malformed:/核对/}[failure]);
  if(failure==='unauthorized'){
    assert.equal(failed.node('connection').textContent,'连接验证失败');
    await failed.node('post').onclick(trustedClick);
    assert.equal(failed.node('settings-view').hidden,false);
    assert.equal(failed.requests.length,2,'A rejected credential must be verified before another submission');
  }
}
for(const server of ['http://archive.test','http://nas.example:8787','http://9.255.255.255','http://11.0.0.0',
  'http://172.15.255.255','http://172.32.0.0','http://192.167.255.255','http://192.169.0.0','http://169.254.1.1',
  'http://10.20.30.40.evil.test','http://172.16.0.1.evil.test','http://192.168.1.1.evil.test','http://localhost.evil.test',
  'http://10.0.0.1e1','http://172.16.0.1e1','http://192.168.0.1e1']){
  const legacy=harness(true,server);await legacy.flush();
  assert.equal(legacy.requests.length,0,'Public or disguised HTTP settings must never send stored credentials');
  assert.match(legacy.node('status').textContent,/HTTPS/);
  legacy.node('server').value=server;legacy.node('credential').value='test-replacement-only';
  await legacy.node('settings-view').onsubmit(settingEvent);
  assert.equal(legacy.requests.length,0,'Saving public or disguised HTTP must fail before verification sends credentials');
  assert.match(legacy.node('status').textContent,/HTTPS/);
  assert.equal(legacy.values.get('server'),server,'Insecure old settings are not silently migrated');
  assert.equal(legacy.values.get('token'),'test-only','Rejected settings do not replace the stored credential');
  assert.equal(legacy.node('status').textContent.includes('test-replacement-only'),false);
}
for(const server of ['http://localhost:8787','http://127.0.0.1:8787','http://[::1]:8787',
  'http://10.0.0.0:8787','http://10.20.30.40:8787','http://10.255.255.255:8787',
  'http://172.16.0.0:8787','http://172.31.255.255:8787','http://192.168.0.0:8787','http://192.168.255.255:8787']){
  const local=harness(false,server);
  assert.equal(local.requests.length,1,'Loopback and private IPv4 HTTP must remain available');
  assert.equal(local.requests[0].url,server+'/api/v1/connection/check');
  local.reply(0,{ok:true,method:'password'});await local.flush();
  local.node('server').value=server;local.node('credential').value='';
  const save=local.node('settings-view').onsubmit(settingEvent);
  local.reply(1,{ok:true,method:'password'});await save;
  assert.equal(local.values.get('server'),server);
}
const secure=harness();secure.reply(0,{ok:true,method:'password'});await secure.flush();
const oldSubmission=secure.node('post').onclick(trustedClick);
secure.node('server').value='https://secure.example';secure.node('credential').value='test-secure-only';
const secureSave=secure.node('settings-view').onsubmit(settingEvent);
assert.equal(secure.requests[2].url,'https://secure.example/api/v1/connection/check');
secure.reply(2,{ok:true,method:'password'});await secureSave;
assert.equal(secure.values.get('server'),'https://secure.example');
assert.equal(secure.node('post').textContent,'下载当前帖子','Changing servers clears the last submission');
secure.reply(1,{task});await oldSubmission;
assert.match(secure.node('status').textContent,/连接验证成功/,'An old server response must not overwrite the new connection feedback');
const newSubmission=secure.node('post').onclick(trustedClick);
assert.equal(secure.requests[3].url,'https://secure.example/api/v1/tasks');
secure.reply(3,{task});await newSubmission;
test('a saved credential unlocks the panel without letting the old response unlock a new submission',async()=>{
  const renewed=harness();renewed.reply(0,{ok:true,method:'password'});await renewed.flush();
  const staleSubmission=renewed.node('post').onclick(trustedClick);
  renewed.node('server').value='https://archive.test';renewed.node('credential').value='test-renewed-only';
  const renewedSave=renewed.node('settings-view').onsubmit(settingEvent);
  renewed.reply(2,{ok:true,method:'password'});await renewedSave;
  assert.equal(renewed.node('post').disabled,false,'Successful password validation unlocks submission before the old response');
  const renewedSubmission=renewed.node('post').onclick(trustedClick);
  assert.equal(renewed.requests.length,4,'The new credential can submit while the old request is pending');
  renewed.reply(1,{error:'旧密码已失效'},401);await staleSubmission;
  assert.equal(renewed.node('connection').textContent,'已连接','An old credential response must not invalidate a newly verified credential on the same server');
  assert.match(renewed.node('status').textContent,/正在提交/);
  assert.equal(renewed.node('post').disabled,true,'The old request cannot release the new submission lock');
  assert.equal(renewed.values.get('token'),'test-renewed-only');
  renewed.reply(3,{task});await renewedSubmission;
});
for(const [schedule,migrated,expected] of [['monthly',false,'quarterly'],['daily',false,'quarterly'],[undefined,false,'quarterly'],
  ['weekly',true,'weekly'],['monthly',true,'monthly'],['yearly',true,'yearly'],['daily',true,'daily']]){
  const legacySchedule=harness(false,'https://archive.test',schedule,migrated);
  assert.equal(legacySchedule.node('schedule').value,expected,'The quarterly default migration runs once, then preserves manual choices');
  assert.equal(legacySchedule.values.get('quarterlyDefaultV1'),true);
  assert.equal(legacySchedule.values.get('schedule'),expected);
  assert.equal(legacySchedule.values.get('server'),'https://archive.test');
  assert.equal(legacySchedule.values.get('token'),'test-only','Changing the default must not touch connection credentials');
  if(expected==='daily')assert.match(legacySchedule.node('schedule').innerHTML,/每天（旧计划）/);
  legacySchedule.reply(0,{ok:true,method:'password'});await legacySchedule.flush();
  legacySchedule.navigate('/example');
  assert.equal(legacySchedule.node('profile').textContent,expected==='once'?'下载博主历史内容':'下载博主并订阅');
  const submitted=legacySchedule.node('profile').onclick(trustedClick);
  assert.equal(JSON.parse(legacySchedule.requests[1].data).schedule,expected);
  assert.equal(JSON.parse(legacySchedule.requests[1].data).mode,'subscribe','Subscribe immediately queues the first history download');
  assert.equal(JSON.parse(legacySchedule.requests[1].data).url,'https://x.com/example/timeline');
  legacySchedule.reply(1,{task:{id:'legacy-schedule',user:'example',status:'queued',created:Date.now()/1000}});await submitted;
  assert.equal(legacySchedule.node('profile').disabled,false);
  assert.equal(legacySchedule.requests.length,2);
}
for(const status of ['queued','running','awaiting_confirmation']){
  const subscription=harness(false,'https://archive.test','once',true);
  subscription.reply(0,{ok:true,method:'password'});await subscription.flush();subscription.navigate('/example');
  assert.equal(subscription.node('profile').textContent,'下载博主历史内容');
  const pending=subscription.node('profile').onclick(trustedClick);
  assert.equal(JSON.parse(subscription.requests[1].data).schedule,'once');
  subscription.reply(1,{task:{...task,post_id:null,status}});await pending;subscription.advance(60_000);
  assert.match(subscription.node('status').textContent,/已提交.*后台/);
  assert.equal(subscription.node('profile').disabled,false,'Background history status must not lock submission');
  assert.equal(subscription.requests.length,2,'History confirmation remains owned by the website');
  assert.equal(subscription.timers.size,0);
}
const summary=(user='example',subscription=null)=>({user,display_name:'Example',subscription,last_success_at:null,active_task:null});
const blogger=harness();blogger.reply(0,{ok:true,method:'password'});await blogger.flush();
assert.equal(blogger.lookups.length,0,'A closed panel must not query subscription data');
blogger.node('toggle').onclick(trustedClick);
assert.equal(blogger.lookups.length,1,'Opening the panel checks the selected blogger');
assert.match(blogger.node('subscription-state').textContent,/查询/);
blogger.replyLookup(0,{...summary(),subscription:{enabled:true,schedule:'weekly',next_run:1_793_400_000},last_success_at:1_793_000_000});await blogger.flush();
assert.match(blogger.node('subscription-state').textContent,/已订阅/);
assert.doesNotMatch(blogger.node('last-update').textContent,/暂无|未获取/);
assert.doesNotMatch(blogger.node('next-update').textContent,/暂无|未获取/);
blogger.advance(120_000);
assert.equal(blogger.lookups.length,1,'Subscription summaries must not become task polling');
const updateBlogger=blogger.node('update').onclick(trustedClick);
assert.equal(JSON.parse(blogger.requests[1].data).mode,'update','Immediate update must not change the subscription');
assert.equal(JSON.parse(blogger.requests[1].data).url,'https://x.com/example/timeline');
blogger.reply(1,{task:{...task,post_id:null,task_kind:'incremental'}});await updateBlogger;await blogger.flush();
assert.equal(blogger.node('update').disabled,false,'Accepted background update releases the lock');
assert.equal(blogger.lookups.length,2,'Submitting a blogger update refreshes its summary once');
blogger.replyLookup(1,{...summary(),subscription:{enabled:true,schedule:'weekly',next_run:1_793_400_000},active_task:{status:'queued',task_kind:'incremental',next_run:0}});await blogger.flush();
assert.match(blogger.node('subscription-note').textContent,/队列|排队/);
blogger.advance(120_000);assert.equal(blogger.lookups.length,2);
blogger.navigate('/other');assert.equal(blogger.lookups.length,3);
assert.match(blogger.node('subscription-state').textContent,/查询/,'Previous author state must disappear on navigation');
blogger.navigate('/third');assert.equal(blogger.lookups.length,4);
blogger.replyLookup(2,summary('other',{enabled:true,schedule:'yearly',next_run:1_799_000_000}));await blogger.flush();
assert.doesNotMatch(blogger.node('subscription-state').textContent,/已订阅/,'A stale author response must be ignored');
blogger.replyLookup(3,summary('third',{enabled:false,schedule:'quarterly',next_run:null}));await blogger.flush();
assert.match(blogger.node('subscription-state').textContent,/暂停/);
assert.match(blogger.node('next-update').textContent,/暂停/);
blogger.node('refresh-subscription').onclick(trustedClick);assert.equal(blogger.lookups.length,5);
blogger.replyLookup(4,{error:'fixture unavailable'},503);await blogger.flush();
assert.match(blogger.node('subscription-state').textContent,/失败|无法/);
assert.doesNotMatch(blogger.node('subscription-state').textContent,/未订阅/,'Request failure cannot imply no subscription');
blogger.node('refresh-subscription').onclick(trustedClick);blogger.replyLookup(5,summary('third'));await blogger.flush();
assert.match(blogger.node('subscription-state').textContent,/未订阅/);
assert.match(blogger.node('last-update').textContent,/暂无/);
assert.match(blogger.node('subscription-note').textContent,/首次下载.*历史/);
blogger.node('refresh-subscription').onclick(trustedClick);blogger.replyLookup(6,summary('third',{enabled:false,schedule:'once',next_run:null}));await blogger.flush();
assert.match(blogger.node('subscription-state').textContent,/仅.*一次/);
assert.match(blogger.node('next-update').textContent,/不自动/);
const firstUpdate=harness();firstUpdate.reply(0,{ok:true,method:'password'});await firstUpdate.flush();
const firstUpdateRequest=firstUpdate.node('update').onclick(trustedClick);
firstUpdate.reply(1,{task:{...task,post_id:null,task_kind:'history'}});await firstUpdateRequest;
assert.match(firstUpdate.node('status').textContent,/已提交历史下载/,'A first-time update must disclose historical scope');
const switched=harness();switched.reply(0,{ok:true,method:'password'});await switched.flush();switched.node('toggle').onclick(trustedClick);
switched.node('server').value='https://new.example';switched.node('credential').value='test-new-only';
const changedServer=switched.node('settings-view').onsubmit(settingEvent);switched.reply(1,{ok:true,method:'password'});await changedServer;
switched.replyLookup(0,{error:'old connection'},401);await switched.flush();
assert.equal(switched.node('connection').textContent,'已连接','Old summary authentication failures must not invalidate a new connection');
assert.equal(switched.lookups.at(-1).url,'https://new.example/api/v1/scriptcat/bloggers/example');

const switchedPassword={ok:true,method:'password'};
const readBatch=request=>new URL(request.url).searchParams.get('ids').split(',');
const actionButton=article=>article.controls.children[1]?.shadow.querySelector('button');
const inline=harness(false,'https://archive.test',undefined,false,{posts:['123','456']});
inline.reply(0,switchedPassword);await inline.flush();
const [visible,other]=inline.articles;
assert.ok(actionButton(visible),'A tweet receives an accessible button in its action bar');
assert.equal(visible.media.children.length,0,'Never put the button in an unrelated group');
const button=actionButton(visible);
const generic=inline.add('987',{testId:false});
inline.mutate();await inline.tick();
assert.equal(actionButton(visible),button,'Rendering the same article again must not duplicate its button');
assert.equal(visible.controls.children.length,2);
assert.ok(actionButton(generic),'Generic articles with a timestamp permalink are supported');
assert.ok([...inline.timers.values()].some(timer=>timer.delay===250),'Archive lookups wait for the batch debounce');
await inline.tick();
assert.deepEqual(readBatch(inline.statuses[0]),['123','456','987']);
assert.equal(inline.statuses[0].method,'GET');
assert.match(inline.statuses[0].headers.Authorization,/^Bearer xarchive\./);
inline.statuses[0].onload({status:200,responseText:'{"saved":["123"]}'});await inline.flush();
assert.equal(button.attributes.get('data-state'),'saved');
assert.match(button.title,/已归档到拾存，点击可再次检查/);
assert.equal(actionButton(other).attributes.get('data-state'),'idle');
const samePost=inline.add('123');
await inline.tick();
assert.equal(actionButton(samePost).attributes.get('data-state'),'saved','A newly rendered copy inherits the cached archive state');
assert.equal(inline.statuses.length,1,'A previously queried post is not polled');
other.link.href='https://x.com/other/status/678';
inline.navigate('/home');
await inline.tick();await inline.tick();
assert.deepEqual(readBatch(inline.statuses[1]),['678'],'Navigation refreshes recycled article identity');

const oldServer=harness(false,'https://archive.test',undefined,false,{posts:['123']});
oldServer.reply(0,switchedPassword);await oldServer.flush();await oldServer.tick();
oldServer.add('456');await oldServer.tick();await oldServer.tick();
assert.equal(oldServer.statuses.length,1,'Wait for the current archive lookup before probing a new batch');
oldServer.statuses[0].onload({status:404,responseText:'<h1>Missing</h1>'});await oldServer.flush();
oldServer.add('789');await oldServer.tick();await oldServer.tick();
assert.equal(oldServer.statuses.length,1,'An old backend returning 404 is silently skipped for later posts');
assert.equal(oldServer.node('connection').textContent,'已连接');
assert.equal(oldServer.node('status').textContent,'');

const many=harness(false,'https://archive.test',undefined,false,{posts:Array.from({length:105},(_,i)=>String(500+i))});
many.reply(0,switchedPassword);await many.flush();await many.tick();
assert.equal(readBatch(many.statuses[0]).length,100);
many.statuses[0].onload({status:200,responseText:'{"saved":[]}'});await many.flush();await many.tick();
assert.deepEqual(readBatch(many.statuses[1]),['600','601','602','603','604']);

const silent=harness(false,'https://archive.test',undefined,false,{posts:['123','456']});
silent.reply(0,switchedPassword);await silent.flush();
const silentButton=actionButton(silent.articles[1]);
let prevented=false,stopped=false;
const clickEvent={isTrusted:true,preventDefault(){prevented=true;},stopPropagation(){stopped=true;}};
const inlineSubmit=silentButton.onclick(clickEvent);
assert.ok(prevented&&stopped,'The click never reaches the X article');
assert.equal(silent.node('section').hidden,true,'Inline downloads keep the main panel collapsed');
assert.equal(silentButton.attributes.get('data-state'),'submitting');
assert.equal(JSON.parse(silent.requests[1].data).url,'https://x.com/example/status/456','Download the clicked tweet, not the current detail route');
silent.reply(1,{task:{...task,post_id:'456'}});await inlineSubmit;
assert.equal(silentButton.attributes.get('data-state'),'queued');
assert.equal(silent.node('section').hidden,true);
await silent.tick();
silent.statuses[0].onload({status:200,responseText:'{"saved":[]}'});await silent.flush();
assert.equal(silentButton.attributes.get('data-state'),'queued','A negative lookup must not overwrite accepted submission feedback');
const invalidClick=silentButton.onclick(clickEvent);
silent.reply(2,{},401);await invalidClick;
assert.equal(silent.node('settings-view').hidden,false,'An expired password opens settings');
assert.match(silent.node('status').textContent,/连接密码/);
const unconfigured=harness(false,'',undefined,false,{posts:['123']});
await actionButton(unconfigured.articles[0]).onclick(clickEvent);
assert.equal(unconfigured.node('settings-view').hidden,false,'An unconfigured inline click opens settings');
assert.equal(unconfigured.requests.length,0);
unconfigured.node('server').value='https://first.example';unconfigured.node('credential').value='test-first-connection';
const firstSave=unconfigured.node('settings-view').onsubmit(settingEvent);
assert.equal(unconfigured.requests[0]?.url,'https://first.example/api/v1/connection/check','A new installation can save just a primary address');
unconfigured.reply(0,switchedPassword);await firstSave;
assert.equal(unconfigured.values.get('server'),'https://first.example');

const lan='http://192.168.1.24:8787', wan='https://archive.test';
const rechecked=harness(false,wan,undefined,false,{posts:['123']});
rechecked.reply(0,switchedPassword);await rechecked.flush();await rechecked.tick();
rechecked.node('server').value=wan;
const recheck=rechecked.node('settings-view').onsubmit(settingEvent);
rechecked.reply(1,switchedPassword);await recheck;
rechecked.statuses[0].onload({status:200,responseText:'{"saved":["123"]}'});await rechecked.flush();
assert.equal(actionButton(rechecked.articles[0]).attributes.get('data-state'),'idle','Late archive replies from an older verification must be ignored');
await rechecked.tick();
assert.deepEqual(readBatch(rechecked.statuses[1]),['123'],'The new verification can query IDs whose older responses were discarded');

const dual=harness();
dual.reply(0,switchedPassword);await dual.flush();
dual.node('server').value=wan;
for(const bad of ['http://public.example','http://8.8.8.8','http://192.168.1.24.evil.test','http://10.0.0.8/path']){
  dual.node('server-backup').value=bad;dual.node('credential').value='test-dual-only';
  await dual.node('settings-view').onsubmit(settingEvent);
  assert.equal(dual.requests.length,1,'Unsafe optional addresses must not send either credential');
  assert.equal(dual.values.get('serverBackup'),undefined);
}
dual.node('server-backup').value=lan;
const saveDual=dual.node('settings-view').onsubmit(settingEvent);
assert.equal(dual.requests[1].url,wan+'/api/v1/connection/check');
dual.reply(1,switchedPassword);await saveDual;
assert.equal(dual.values.get('server'),wan,'The existing server setting remains the primary address');
assert.equal(dual.values.get('serverBackup'),lan);
assert.equal(dual.values.get('token'),'test-dual-only');
assert.equal(dual.node('switch-address').hidden,false);
const switchToLan=dual.node('switch-address').onclick(trustedClick);
assert.equal(dual.requests[2].url,lan+'/api/v1/connection/check');
assert.equal(dual.requests[2].headers.Authorization,dual.requests[1].headers.Authorization);
dual.reply(2,switchedPassword);await switchToLan;
assert.equal(dual.values.get('activeServer'),'backup');
dual.node('archive').onclick(trustedClick);
assert.equal(dual.opened[0][0],lan+'/?user=example','Archive navigation follows the active address');
const switchToWan=dual.node('switch-address').onclick(trustedClick);
assert.equal(dual.requests[3].url,wan+'/api/v1/connection/check');
dual.reply(3,switchedPassword);await switchToWan;
assert.equal(dual.values.get('activeServer'),'primary');

const bootFallback=harness(false,wan,undefined,false,{backup:lan});
bootFallback.requests[0].onerror();await bootFallback.flush();
assert.equal(bootFallback.requests[1].url,lan+'/api/v1/connection/check');
bootFallback.reply(1,switchedPassword);await bootFallback.flush();
assert.equal(bootFallback.node('connection').textContent,'已连接');
assert.match(bootFallback.node('connection-notice').textContent,/已自动切换到备用地址/);
assert.equal(bootFallback.values.get('activeServer'),'backup');
const savedActive=harness(false,wan,undefined,false,{backup:lan,activeServer:'backup'});
assert.equal(savedActive.requests[0].url,lan+'/api/v1/connection/check','A reload remembers the active address');
savedActive.requests[0].ontimeout();await savedActive.flush();
assert.equal(savedActive.requests[1].url,wan+'/api/v1/connection/check','Failover also works from backup to primary');
savedActive.requests[1].onerror();await savedActive.flush();
assert.equal(savedActive.requests.length,2,'Failover never bounces between addresses');

const taskFallback=harness(false,wan,undefined,false,{backup:lan,posts:['123']});
taskFallback.reply(0,switchedPassword);await taskFallback.flush();
await taskFallback.tick();
taskFallback.statuses[0].onload({status:200,responseText:'{"saved":["123"]}'});await taskFallback.flush();
const retryPost=actionButton(taskFallback.articles[0]).onclick(clickEvent);
taskFallback.requests[1].onerror();await taskFallback.flush();
assert.equal(taskFallback.requests[2].url,lan+'/api/v1/tasks');
assert.equal(taskFallback.requests[2].data,taskFallback.requests[1].data);
taskFallback.reply(2,{task,duplicate:true});await retryPost;
assert.equal(actionButton(taskFallback.articles[0]).attributes.get('data-state'),'queued');
assert.equal(taskFallback.node('section').hidden,true);
await taskFallback.tick();
assert.equal(taskFallback.statuses[1].url,lan+'/api/v1/scriptcat/posts/status?ids=123','Automatic failover also clears the active status cache');

const bothOffline=harness(false,wan,undefined,false,{backup:lan,posts:['123']});
bothOffline.reply(0,switchedPassword);await bothOffline.flush();
const noRoute=actionButton(bothOffline.articles[0]).onclick(clickEvent);
bothOffline.requests[1].onerror();await bothOffline.flush();
bothOffline.requests[2].onerror();await noRoute;
assert.equal(bothOffline.node('section').hidden,true,'Ordinary network failures do not open the panel');
assert.equal(actionButton(bothOffline.articles[0]).attributes.get('data-state'),'error','The clicked button displays failure when both routes are unavailable');
assert.equal(bothOffline.requests.length,3);

for(const failure of [401,403,503]){
  const refuse=harness(false,wan,undefined,false,{backup:lan});
  refuse.requests[0].onload({status:failure,responseText:'<h1>Denied</h1>'});await refuse.flush();
  assert.equal(refuse.requests.length,1,'An HTTP error, including a non-JSON 401, never replays the password');
  if(failure===401)assert.equal(refuse.node('connection').textContent,'连接验证失败');
}
const unauthorizedCallback=harness(false,wan,undefined,false,{backup:lan});
unauthorizedCallback.requests[0].onerror({status:401});await unauthorizedCallback.flush();
assert.equal(unauthorizedCallback.requests.length,1,'An error callback with HTTP 401 is not a network failure');
assert.equal(unauthorizedCallback.node('connection').textContent,'连接验证失败');
const deny=harness(false,wan,undefined,false,{backup:lan,posts:['123']});
deny.reply(0,switchedPassword);await deny.flush();
const deniedPost=actionButton(deny.articles[0]).onclick(clickEvent);
deny.reply(1,{},401);await deniedPost;
assert.equal(deny.requests.length,2,'401 from the task endpoint does not retry elsewhere');
assert.equal(deny.node('settings-view').hidden,false);
const unsafeStored=harness(false,wan,undefined,false,{backup:'http://public.example'});
unsafeStored.requests[0].onerror();await unsafeStored.flush();
assert.equal(unsafeStored.requests.length,1,'A tampered public HTTP backup never receives the persisted password');
const staleFallback=harness(false,wan,undefined,false,{backup:lan,posts:['123']});
staleFallback.reply(0,switchedPassword);await staleFallback.flush();
const staleInline=actionButton(staleFallback.articles[0]).onclick(clickEvent);
staleFallback.node('server').value=wan;staleFallback.node('server-backup').value=lan;staleFallback.node('credential').value='test-rotated-only';
const rotate=staleFallback.node('settings-view').onsubmit(settingEvent);
staleFallback.reply(2,switchedPassword);await rotate;
staleFallback.requests[1].onerror();await staleInline;
assert.equal(staleFallback.requests.length,3,'An old in-flight request cannot replay a rotated password on the alternate address');
assert.equal(actionButton(staleFallback.articles[0]).attributes.get('data-state'),'idle');

const connected=async options=>{
  const app=harness(false,wan,undefined,false,options);
  app.reply(0,switchedPassword);await app.flush();return app;
};
const statusReply=(app,index,saved=[])=>app.statuses[index].onload({status:200,responseText:JSON.stringify({saved})});

test('a 401 from a discarded blogger lookup blocks a separate request from retrying the password',async()=>{
  const app=await connected({backup:lan});
  app.node('toggle').onclick(trustedClick);
  app.navigate('/other/status/456');
  const post=app.node('post').onclick(trustedClick);
  app.replyLookup(0,{},401);
  app.requests[1].onerror();await app.flush();
  assert.equal(app.requests.length,2,'The concurrent POST must not reach the alternate host');
  await post;
  assert.equal(app.node('connection').textContent,'连接验证失败');
});

test('a read timeout cannot replay the password after a concurrent write is refused',async()=>{
  const app=await connected({backup:lan,posts:['123']});
  await app.tick();
  const post=actionButton(app.articles[0]).onclick(clickEvent);
  app.reply(1,{},401);
  app.statuses[0].ontimeout();await post;await app.flush();
  assert.equal(app.statuses.length,1);
});

test('manual backup 401 stays blocked after other checks until settings are saved',async()=>{
  const app=await connected({backup:lan});
  const deniedSwitch=app.node('switch-address').onclick(trustedClick);
  app.reply(1,{},401);await deniedSwitch;
  assert.equal(app.node('connection').textContent,'已连接','The primary still works');
  const post=app.node('post').onclick(trustedClick);
  app.requests[2].onerror();await app.flush();
  assert.equal(app.requests.length,3,'A failed manual backup must not be retried automatically');
  await post;
  app.node('settings').onclick(trustedClick);
  app.node('server').value=wan;app.node('server-backup').value=lan;
  const save=app.node('settings-view').onsubmit(settingEvent);
  app.reply(3,switchedPassword);await save;
  const retry=app.node('post').onclick(trustedClick);
  app.requests[4].onerror();await app.flush();
  assert.equal(app.requests[5]?.url,lan+'/api/v1/tasks','Explicit verification clears the rejected-address record');
  app.reply(5,{task});await retry;
});

test('a late 401 from the old route remains blocked after a manual address switch',async()=>{
  const app=await connected({backup:lan});
  app.node('toggle').onclick(trustedClick);
  const switching=app.node('switch-address').onclick(trustedClick);
  app.reply(1,switchedPassword);await switching;
  app.replyLookup(0,{},401);await app.flush();
  assert.equal(app.node('connection').textContent,'已连接');
  const post=app.node('post').onclick(trustedClick);
  app.requests[2].onerror();await app.flush();
  assert.equal(app.requests.length,3,'The request may not fall back to the old rejected primary');
  await post;
});

test('only the outer tweet permalink is used for the button and status batch',async()=>{
  const app=await connected();
  const outer=app.add('111',{time:false,quote:'222'});
  const quoteOnly=app.add(null,{quote:'333'});
  const noOuterHeader=app.add(null,{header:false,quote:'444'});
  const adjacent=app.add('555',{adjacent:true,quote:'666'});
  adjacent.link.setAttribute('role','link');
  await app.tick();
  assert.ok(actionButton(outer));
  assert.equal(actionButton(quoteOnly),undefined);
  assert.equal(actionButton(noOuterHeader),undefined);
  assert.ok(actionButton(adjacent));
  await app.tick();
  assert.deepEqual(readBatch(app.statuses[0]),['111','555']);
});

test('an inline click on a recycled article rechecks identity before submission',async()=>{
  const app=await connected({posts:['123']});
  const article=app.articles[0],button=actionButton(article);
  article.link.href='https://x.com/new_author/status/777';
  app.mutate();
  const stale=button.onclick(clickEvent);
  assert.equal(app.requests.length,1,'The first click cannot submit against stale button metadata');
  await stale;
  assert.equal(actionButton(article),button,'The existing button now tracks the live article');
  const current=button.onclick(clickEvent);
  assert.equal(JSON.parse(app.requests[1].data).url,'https://x.com/new_author/status/777');
  app.reply(1,{task:{...task,user:'new_author',post_id:'777'}});await current;
  article.link.remove();
  const missing=button.onclick(clickEvent);
  assert.equal(app.requests.length,2,'A missing outer permalink must not reuse an old ID');
  await missing;
  assert.equal(actionButton(article),undefined);
});

test('untrusted clicks and form submits cannot trigger privileged actions',async()=>{
  const app=await connected({backup:lan,posts:['123']});
  const synthetic={...clickEvent,isTrusted:false};
  app.node('toggle').onclick(synthetic);
  assert.equal(app.node('section').hidden,true);
  app.node('toggle').onclick(trustedClick);
  app.replyLookup(0,summary());await app.flush();
  for(const id of ['post','profile','update','switch-address','refresh-subscription','archive']){
    app.node(id).onclick(synthetic);
  }
  actionButton(app.articles[0]).onclick(synthetic);
  app.node('server').value='https://new.example';app.node('credential').value='test-new-only';
  app.node('settings-view').onsubmit({...settingEvent,isTrusted:false});
  assert.equal(app.requests.length,1);
  assert.equal(app.lookups.length,1);
  assert.equal(app.opened.length,0);
  assert.equal(app.values.get('server'),wan);
  assert.equal(actionButton(app.articles[0]).attributes.get('data-state'),'idle');
});

for(const [name,fail] of [
  ['503',request=>request.onload({status:503,responseText:'{}'})],
  ['timeout',request=>request.ontimeout()],
  ['network error',request=>request.onerror()],
  ['malformed JSON',request=>request.onload({status:200,responseText:'not json'})],
  ['incorrect schema',request=>request.onload({status:200,responseText:'{"saved":[123]}'})],
])test(`archive status ${name} is retried on a later rescan`,async()=>{
  const app=await connected({posts:['123']});
  await app.tick();fail(app.statuses[0]);await app.flush();
  app.mutate();await app.tick();await app.tick();
  assert.equal(app.statuses.length,2,'The same ID must be eligible for a later lookup');
  assert.deepEqual(readBatch(app.statuses[1]),['123']);
  statusReply(app,1,['123']);await app.flush();
  assert.equal(actionButton(app.articles[0]).attributes.get('data-state'),'saved');
});

test('switching addresses drops saved, checked and 404 downgrade state',async()=>{
  const app=await connected({backup:lan,posts:['123']});
  await app.tick();app.statuses[0].onload({status:404,responseText:''});await app.flush();
  const switchAddress=async index=>{const pending=app.node('switch-address').onclick(trustedClick);app.reply(index,switchedPassword);await pending;};
  await switchAddress(1);await app.tick();
  statusReply(app,1,['123']);await app.flush();
  assert.equal(actionButton(app.articles[0]).attributes.get('data-state'),'saved');
  await switchAddress(2);await app.tick();
  assert.equal(app.statuses[2]?.url,wan+'/api/v1/scriptcat/posts/status?ids=123','A previously unsupported address is probed again');
  statusReply(app,2);await app.flush();
  await switchAddress(3);
  assert.equal(actionButton(app.articles[0]).attributes.get('data-state'),'idle','Returning to an address does not reuse old saved state');
  await app.tick();
  assert.equal(app.statuses[3]?.url,lan+'/api/v1/scriptcat/posts/status?ids=123','Returning to an address does not reuse checked IDs');
  statusReply(app,3,['123']);await app.flush();
  app.node('server').value=wan;app.node('server-backup').value=lan;
  const revalidate=app.node('settings-view').onsubmit(settingEvent);app.reply(4,switchedPassword);await revalidate;
  assert.equal(actionButton(app.articles[0]).attributes.get('data-state'),'idle','Revalidating the same address clears the cache too');
  await app.tick();
  assert.equal(app.statuses[4]?.url,lan+'/api/v1/scriptcat/posts/status?ids=123');
});

test('archive lookups evict old saved and checked entries during a long browse',async()=>{
  const app=await connected({posts:['123']});
  await app.tick();statusReply(app,0,['123']);await app.flush();
  app.articles.length=0;
  for(let id=1000;id<3000;id++)app.add(String(id));
  await app.tick();
  for(let index=1;index<=20;index++){
    await app.tick();statusReply(app,index,readBatch(app.statuses[index]));await app.flush();
  }
  app.articles.length=0;
  const revisited=app.add('123');await app.tick();
  assert.equal(actionButton(revisited).attributes.get('data-state'),'idle','Old saved entries are evicted');
  await app.tick();
  assert.deepEqual(readBatch(app.statuses[21]),['123'],'Old checked IDs are also evicted');
});

test('continuous X DOM mutations cannot starve inline rescans',async()=>{
  const app=await connected();
  const article=app.add('123');
  for(let elapsed=0;elapsed<800;elapsed+=40){await app.runFor(40);app.mutate();}
  assert.ok(actionButton(article),'The button must appear by 800 ms with uninterrupted mutations');
});

test('address validation rejects URL syntax that normalization would hide',async()=>{
  const app=await connected();
  for(const suffix of ['?','#','/..','/a/..','/%2e','/a/%2e%2e','//','\\']){
    app.node('server').value=wan+suffix;app.node('credential').value='test-new-only';
    const save=app.node('settings-view').onsubmit(settingEvent);
    assert.equal(app.requests.length,1,`No credentials may be sent for raw suffix ${JSON.stringify(suffix)}`);
    await save;
  }
  for(const address of ['https://@archive.test','https://:@archive.test','https:archive.test','https:///archive.test']){
    const legacy=harness(false,address);
    assert.equal(legacy.requests.length,0,`Stored ${address} must also be refused`);
    await legacy.flush();
  }
  app.node('server').value=wan+'/';
  const save=app.node('settings-view').onsubmit(settingEvent);
  assert.equal(app.requests[1]?.url,wan+'/api/v1/connection/check');
  app.reply(1,switchedPassword);await save;
  assert.equal(app.values.get('server'),wan);
});

test('a task timeout leaves an uncertain result without replaying the POST',async()=>{
  const app=await connected({backup:lan,posts:['123']});
  const button=actionButton(app.articles[0]);
  const submit=button.onclick(clickEvent);
  app.requests[1].ontimeout({status:200});await app.flush();
  assert.equal(app.requests.length,2);
  await submit;
  assert.match(button.title,/超时.*网站.*检查/);
  assert.equal(app.values.get('activeServer'),'primary');
});
