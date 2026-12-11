import {existsSync, readFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import vm from 'node:vm';

const scriptPath = new URL('../xarchive/static/profile.js', import.meta.url);
const cssPath = new URL('../xarchive/static/profile.css', import.meta.url);
const author = {user:'alice', display_name:'Alice', note:'私人备注', post_count:21, media_count:8,
  favorite_count:3, media_bytes:2576980377, last_post_at:'2026-11-16', last_success_at:'2026-11-17',
  schedule:'monthly', enabled:1, next_run:'2026-12-18'};
const historyTask = {id:'history1', user:'alice', status:'awaiting_confirmation', task_kind:'history',
  media_posts:1400, media_complete:1, created:1794992400};
const mixed = {id:'123', user:'alice', favorite:true, content:'Mixed media', media:[
  {kind:'image', url:'/api/v1/media/image-one'}, {kind:'video', url:'/api/v1/media/video-one'},
  {kind:'image', url:'/api/v1/media/image-two'}, {kind:'video', url:'/api/v1/media/video-two'}]};
const videoRows=[{post_id:'123',user:'alice',media_id:11,video_count:2,video_index:1,poster_url:'/api/v1/media/11/poster'},
  {post_id:'123',user:'alice',media_id:12,video_count:2,video_index:2},
  {post_id:'124',user:'alice',media_id:13}];
const makeNode = () => ({innerHTML:'', value:'', hidden:false, open:false, disabled:false,
  showModal(){this.open=true;}, close(){this.open=false;}, focus(){}, scrollIntoView(){},
  querySelector(){return null;}, querySelectorAll(){return [];}, contains(){return false;}});
const esc = value => String(value??'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

function setup({search='?user=alice', blogger=author, tasks=[], extraTasks={}, returnLabel='', failPath='', useFeed=false}={}){
  assert.ok(existsSync(scriptPath), '博主主页脚本尚未实现');
  const nodes=new Map(), calls=[], navigations=[], notifications=[], toasts=[], opened=[], replaced=[], feedCalls=[];
  const $=id=>{if(!nodes.has(id))nodes.set(id,makeNode());return nodes.get(id);};
  const location={search};
  const copy=value=>JSON.parse(JSON.stringify(value));
  let current=blogger&&copy(blogger), currentTasks=copy(tasks), backwards=0;
  const api=async (path, method='GET', body, signal, query)=>{
    const url=new URL(path,'http://test.invalid');
    if(query)query.forEach((value,key)=>url.searchParams.set(key,value));
    const {pathname, searchParams:p}=url;
    calls.push({pathname, method, body:body&&copy(body), params:Object.fromEntries(p)});
    if(failPath===pathname)throw Error('接口暂时不可用');
    if(pathname==='/bloggers'&&method==='GET')return {items:current?[copy(current)]:[]};
    if(pathname==='/bloggers/alice'&&method==='PATCH'){Object.assign(current,body);return {ok:true};}
    if(pathname==='/bloggers/alice/backfill'&&method==='POST')return {task:{id:'coverage1',user:'alice',task_kind:'profile_backfill',status:'queued'},duplicate:false};
    if(pathname==='/bloggers/alice'&&method==='DELETE'){current=null;return {cleanup_complete:false,failed_files:2};}
    if(pathname==='/subscriptions/alice'&&method==='PATCH'){Object.assign(current,body);return {ok:true};}
    if(pathname==='/subscriptions/alice'&&method==='DELETE'){current.schedule=null;return {ok:true};}
    if(pathname==='/posts')return {items:[copy(mixed)], total:1};
    if(pathname==='/media/videos')return {items:copy(p.has('cursor')?videoRows.slice(2):videoRows.slice(0,2)),
      total:3,next_cursor:p.has('cursor')?null:'next-video-page'};
    if(pathname==='/tasks'&&method==='GET'){
      const selected=currentTasks.filter(row=>p.get('filter')!=='confirmation'||row.status==='awaiting_confirmation');
      const offset=Number(p.get('offset')||0),limit=Number(p.get('limit')||50);
      return {items:copy(selected.slice(offset,offset+limit)),total:selected.length,counts:{
        confirmation:currentTasks.filter(row=>row.status==='awaiting_confirmation').length,
        active:currentTasks.filter(row=>['running','queued','retry'].includes(row.status)).length}};
    }
    if(pathname==='/tasks'&&method==='POST'){
      const task={id:'update1',task_kind:'incremental',user:'alice',status:'queued'};
      currentTasks.unshift(task);
      return {task:copy(task)};
    }
    const taskPath=/^\/tasks\/([^/]+)(?:\/(confirm|retry|cancel|delete))?$/.exec(pathname);
    if(taskPath){
      const task=currentTasks.find(row=>row.id===taskPath[1])||extraTasks[taskPath[1]];
      if(!task)throw Error('任务不存在');
      if(taskPath[2]==='confirm')Object.assign(task,{history_choice:body.choice,status:body.choice==='skip'?'cancelled':'queued'});
      if(taskPath[2]==='retry')task.status='queued';
      if(taskPath[2]==='cancel')task.status='cancelled';
      if(taskPath[2]==='delete')currentTasks=currentTasks.filter(row=>row.id!==task.id);
      return {task:copy(task)};
    }
    if(pathname==='/tags')return {items:[]};
    assert.fail(`意外的 API ${method} ${pathname}`);
  };
  const document={hidden:false, activeElement:null, addEventListener(){}, querySelectorAll(){return [];}};
  const context=vm.createContext({URL,URLSearchParams,AbortController,location,document,$,api,esc,
    icon:name=>`<svg data-icon-name="${esc(name)}"></svg>`, avatar:user=>`<span class="avatar">${esc(user)}</span>`,
    empty:(title,description)=>`<h2>${esc(title)}</h2><p>${esc(description)}</p>`,
    xLink:()=>'', date:value=>value?'11-18':'—', toast:value=>toasts.push(value), handleError:error=>{throw error;},
    state:{view:'archive',user:'alice',tab:'all',offset:0,order:'timeline',tag:''},settings:{default_schedule:'quarterly'},
    cadence:{monthly:'每月一次',weekly:'每七天一次',quarterly:'每季度一次',once:'仅一次'},
    statuses:{running:'正在下载',queued:'排队中',retry:'等待重试',failed:'失败',awaiting_confirmation:'待确认',succeeded:'已完成',cancelled:'已取消'},
    rows:new Map(),posts:new Map(),renderSequence:1,total:0,overview:async()=>{},confirm:()=>true,
    planMutationBusy:new Set(),showEdit:()=>{},route:async()=>{},
    navigate:(view,values={})=>{navigations.push([view,copy(values)]);location.search='?'+new URLSearchParams(values);},
    getReturnContext:()=>returnLabel?{label:returnLabel}:null,navigateBackFromProfile:()=>{backwards++;},
    window:{xarchiveQueue:{notifyQueued:data=>notifications.push(copy(data))}},
    history:{replaceState:(...args)=>replaced.push(args)},setTimeout:()=>1,clearTimeout:()=>{},
    feedSnapshot:0,feedSeed:'seed',feedLoadMode:'infinite',feedView:'stream',
    filters:()=>Object.fromEntries([...new URLSearchParams(location.search)].filter(([key])=>
      ['user','order','orientation','min_duration','max_duration','min_size','collection_id'].includes(key))),
    archiveView:()=>true,isBookmarkScope:()=>false,
    openMedia:(items,index)=>opened.push([copy(items),index]), closeMedia:()=>{},
  });
  if(useFeed){
    const feedPath=new URL('../xarchive/static/feed.js',import.meta.url);
    vm.runInContext(readFileSync(feedPath,'utf8'),context);
  }else{
    context.renderArchive=async (sequence,signal)=>{
      feedCalls.push(sequence);
      const query=context.applyProfilePostParams(new URLSearchParams('order=random&limit=30'));
      const data=await api('/posts','GET',undefined,signal,query);
      const post=context.filterProfilePostMedia(data.items[0]);
      context.posts.set(post.id,post);
      return post.media.map(media=>`<span>${media.url}</span>`).join('');
    };
    context.finishArchive=(sequence)=>feedCalls.push(`finish:${sequence}`);
  }
  vm.runInContext(readFileSync(scriptPath,'utf8'),context);
  const render=async()=>{
    context.state={...context.state,...context.getProfileRoute()};
    return context.renderBloggerProfile(context.renderSequence,new AbortController().signal);
  };
  const action=(name,data={})=>context.handleProfileAction({dataset:{action:`profile-${name}`,...data},disabled:false,closest:()=>null});
  return {context,$,render,action,calls,navigations,notifications,toasts,opened,replaced,feedCalls,get backwards(){return backwards;}};
}

test('已启用重复计划显示下次及最近成功日期，媒体大小有明确口径', async()=>{
  const app=setup();const html=await app.render();
  assert.match(html,/已启用.*下次 12-18.*最近成功 11-17/s);
  assert.match(html,/暂停/);assert.match(html,/2\.4 GB/);assert.match(html,/已索引媒体/);
  assert.match(html,/内容收录到.*11-16|11-16.*内容收录到/s);
  assert.ok(app.calls.some(call=>call.pathname==='/bloggers'&&call.params.user==='alice'&&call.params.limit==='1'));
  assert.ok(app.calls.some(call=>call.pathname==='/tasks'&&call.params.q==='@alice'&&call.params.limit==='10'));
});

test('人物资料区分历史收录与有凭据的覆盖，含回复显式传给服务端', async()=>{
  const app=setup({search:'?view=profile&user=alice&include_replies=1',
    blogger:{...author,bio:'<自介>',handle_aliases:['alice','old_alice'],coverage:{
      legacy_archived:{post_count:12,earliest_at:'2020-01-01',latest_at:'2022-01-31'},
      verified_segments:[{channel:'profile',earliest_at:'2026-10-01',latest_at:'2026-11-01'}],pending_segments:[{}]
    }}});
  const html=await app.render();
  assert.match(html,/&lt;自介&gt;.*@old_alice/s);
  assert.match(html,/旧收录.*已验证覆盖.*待验证/s);
  assert.match(html,/补采覆盖.*导出该博主/s);
  const query=app.calls.find(call=>call.pathname==='/posts').params;
  assert.equal(query.view,'profile');
  assert.equal(query.include_replies,'1');
  await app.action('backfill');
  assert.equal(app.calls.find(call=>call.pathname==='/bloggers/alice/backfill')?.method,'POST');
  assert.equal(app.notifications[0].task.id,'coverage1');
  await app.action('export');
  assert.deepEqual(app.navigations.at(-1),['exports',{scope:'author',user:'alice'}]);
});

test('博主评论回复入口与封号复查提示可直接操作', async()=>{
  const check=Math.floor(Date.now()/1000)+86400;
  const app=setup({blogger:{...author,include_replies:1,suspend_check_at:check}});
  const html=await app.render();
  assert.match(html,/抓取评论回复/);
  assert.match(html,/含博主评论回复/);
  assert.match(html,/已封号暂停 · 预计 \d{4}-\d{2}-\d{2} 复查（15 天周期）/);
  await app.context.afterRenderProfile();
  const checkbox=app.$('profile-include-replies');
  checkbox.checked=false;
  await checkbox.onchange();
  assert.deepEqual(app.calls.filter(call=>call.method==='PATCH').at(-1)?.body,
    {schedule:'monthly',enabled:true,include_replies:false});
  await app.action('replies');
  const backfill=app.calls.filter(call=>call.pathname==='/bloggers/alice/backfill').at(-1);
  assert.deepEqual(backfill.body,{channel:'replies'});
  assert.match(app.toasts.at(-1),/评论回复/);
});

test('覆盖账本显示秒、毫秒和 ISO 日期，并区分完成、部分完成及待补采',async()=>{
  const app=setup({blogger:{...author,coverage:{
    legacy_archived:{post_count:3,earliest_at:'2020-01-01T10:00:00Z',latest_at:'2022-01-31'},
    verified_segments:[
      {channel:'profile',state:'ok',earliest_at:1730000000,latest_at:1730160000000,stop_reason:'traversal_complete'},
      {channel:'timeline',state:'incomplete',earliest_at:'1730000000',latest_at:'2024-10-30',stop_reason:'<中断原因>'}
    ],pending_segments:[{channel:'legacy',state:'queued'}]
  }}});
  const html=await app.render();
  assert.match(html,/2020-01-01 至 2022-01-31/);
  assert.match(html,/已完成[^]*2024-10-27 至 2024-10-29/);
  assert.match(html,/部分完成[^]*2024-10-27 至 2024-10-30[^]*&lt;中断原因&gt;/);
  assert.match(html,/待补采[^]*未记录日期边界/);
});

test('下载记录复用队列状态模型，允许在成功记录上发起再检查',async()=>{
  const task={id:'history2',user:'alice',status:'succeeded',url:'https://x.com/alice/status/123'};
  const app=setup({search:'?user=alice&tab=downloads',tasks:[task]});
  app.context.window.xarchiveQueue.taskView=()=>({statusLabel:'共享状态',actions:{can_check_again:true},progressSummary:'共享进度',result:'共享结果'});
  const html=await app.render();
  assert.match(html,/共享状态.*共享进度.*共享结果/s);
  await app.action('task-detail',{id:task.id});
  assert.match(app.$('profile-task-detail').innerHTML,/再检查一次/);
  await app.action('task-check',{id:task.id});
  assert.deepEqual(app.calls.find(call=>call.pathname==='/tasks'&&call.method==='POST').body,{url:task.url,mode:'download'});
});

test('暂停计划的状态、改频后保持暂停、恢复动作分别正确', async()=>{
  const app=setup({blogger:{...author,enabled:0,subscribed:0}});
  const html=await app.render();assert.match(html,/已暂停.*最近成功 11-17/s);assert.doesNotMatch(html,/下次 12-18/);
  assert.match(html,/恢复/);app.$('profile-schedule').value='weekly';app.context.afterRenderProfile();
  await app.$('profile-schedule').onchange();
  assert.deepEqual(app.calls.find(call=>call.method==='PATCH')?.body,{schedule:'weekly',enabled:false});
  await app.action('toggle-plan');
  assert.deepEqual(app.calls.filter(call=>call.method==='PATCH').at(-1)?.body,{schedule:'weekly',enabled:true});
});

test('仅一次无下次、暂停或恢复，选重复周期才启用', async()=>{
  const app=setup({blogger:{...author,schedule:'once',enabled:0}});
  const html=await app.render();assert.match(html,/仅一次.*最近成功 11-17/s);
  assert.doesNotMatch(html,/下次 12-18|>恢复<|>暂停</);
  app.context.afterRenderProfile();app.$('profile-schedule').value='monthly';await app.$('profile-schedule').onchange();
  assert.deepEqual(app.calls.find(call=>call.method==='PATCH')?.body,{schedule:'monthly',enabled:true});
});

test('无计划按未订阅处理，开启订阅采用所选周期', async()=>{
  const app=setup({blogger:{...author,schedule:null,subscribed:1,enabled:1}});
  assert.match(await app.render(),/未订阅.*开启订阅/s);app.$('profile-schedule').value='weekly';
  await app.action('subscribe');
  assert.deepEqual(app.calls.find(call=>call.method==='POST')?.body,{url:'@alice',mode:'subscribe',schedule:'weekly'});
});

test('合法未入库保留名片和当前博主范围；接口失败不是未入库', async()=>{
  const app=setup({blogger:null});const html=await app.render();
  assert.match(html,/@alice/);assert.match(html,/立即抓取并订阅/);assert.match(html,/尚未入库|还没有收录/);
  assert.equal(app.navigations.length,0);
  await app.action('subscribe');assert.deepEqual(app.calls.find(call=>call.method==='POST')?.body,
    {url:'@alice',mode:'subscribe',schedule:'quarterly'});
  const failing=setup({failPath:'/bloggers'});const failedHtml=await failing.render();
  assert.match(failedHtml,/接口暂时不可用/);assert.doesNotMatch(failedHtml,/立即抓取并订阅/);
});

test('五个 Tab 的路由及干净查询兼容旧书签和旧博主链接', async()=>{
  const app=setup({search:'?user=Alice&tab=videos&q=key&order=oldest&tag=tag&offset=30'});
  const html=await app.render();
  for(const label of ['全部说说','图片','视频','书签','下载记录'])assert.match(html,new RegExp(`>${label}<`));
  assert.deepEqual(app.calls.find(call=>call.pathname==='/posts')?.params,
    {order:'oldest',limit:'30',user:'alice',include_bloggers:'false',kind:'video',favorite:'false',view:'profile'});
  for(const tab of ['images','videos','bookmarks','downloads','all']){
    await app.action('tab',{tab});const [view,params]=app.navigations.at(-1);
    assert.equal(view,'archive');assert.equal(params.user,'alice');assert.equal(params.tab,tab==='all'?undefined:tab);
    assert.equal(params.offset,undefined);
  }
  const bookmarked=setup({search:'?view=favorites&user=alice'});await bookmarked.render();
  assert.equal(bookmarked.context.getProfileRoute().tab,'bookmarks');
  assert.equal(bookmarked.calls.find(call=>call.pathname==='/posts').params.favorite,'true');
  const legacy=setup({search:'?view=blogger&user=alice'});assert.equal(legacy.context.getProfileRoute().order,'timeline');
  assert.equal(setup({search:'?user=alice&post=123'}).context.getProfileRoute(),null);
});

test('图片筛选限定媒体种类，不修改原帖总媒体数', async()=>{
  const app=setup({search:'?user=alice&tab=images'});const html=await app.render();
  assert.match(html,/\/api\/v1\/media\/image-one/);
  assert.doesNotMatch(html,/video-one/);
  const post=app.context.posts.get('123');assert.equal(post.rawMediaCount,4);
  assert.deepEqual(Array.from(post.media,item=>item.kind),['image','image']);assert.equal(mixed.media.length,4);
});

test('切换博主媒体标签保留适用筛选，下载记录不携带媒体筛选', async()=>{
  const app=setup({search:'?user=alice&tab=all&orientation=portrait&min_duration=4&min_size=5000000'});
  await app.render();
  await app.action('tab',{tab:'videos'});
  assert.equal(app.navigations.at(-1)[1].min_size,'5000000');
  assert.equal(app.navigations.at(-1)[1].orientation,'portrait');
  assert.equal(app.navigations.at(-1)[1].min_duration,'4');
  await app.action('tab',{tab:'images'});
  assert.equal(app.navigations.at(-1)[1].orientation,'portrait');
  assert.equal(app.navigations.at(-1)[1].min_duration,undefined);
  await app.action('tab',{tab:'bookmarks'});
  assert.equal(app.navigations.at(-1)[1].min_size,'5000000');
  await app.action('tab',{tab:'downloads'});
  assert.equal(app.navigations.at(-1)[1].min_size,undefined);
});

test('真实信息流和画廊的放大入口只把当前媒体类型交给看图器', async()=>{
  for(const layout of ['stream','gallery']){
    const app=setup({search:'?user=alice&tab=images',useFeed:true});
    app.context.feedView=layout;
    const html=await app.render();
    assert.match(html,new RegExp(layout==='gallery'?'wall-cover':'feed-tile feed-image'));
    assert.match(html,/image-one/);assert.doesNotMatch(html,/video-one|video-two/);
    app.context.openFeedMedia('123',layout==='stream'?1:0);
    const [media,position]=app.opened[0];
    assert.deepEqual(media.map(item=>item.url),['/api/v1/media/image-one','/api/v1/media/image-two']);
    assert.equal(position,layout==='stream'?1:0);
  }
});

test('博主视频以附件为单位请求游标并把相同筛选交给全屏连播',async()=>{
  const app=setup({search:'?user=alice&tab=videos&include_replies=1&orientation=portrait&min_duration=2&max_duration=20&min_size=800',useFeed:true});
  app.context.feedView='gallery';
  const html=await app.render();
  assert.match(html,/data-video-card="11"[^]*data-video-card="12"/);
  assert.doesNotMatch(html,/wall-card|image-one|video-one|data-video-card="13"/);
  assert.equal(app.calls.some(call=>call.pathname==='/posts'),false);
  const first=app.calls.find(call=>call.pathname==='/media/videos').params;
  for(const [key,value] of Object.entries({view:'profile',user:'alice',include_replies:'1',orientation:'portrait',min_duration:'2',max_duration:'20',min_size:'800'}))
    assert.equal(first[key],value,key);
  const mounted=[];
  const holder=id=>({dataset:{videoCard:id},replaceChildren(){}});
  const holders=[holder('11'),holder('12')];
  app.$('feed-items').querySelectorAll=selector=>selector.startsWith('[data-video-card]')?holders.filter(card=>!card.dataset.xVideoMediaId):[];
  app.$('feed-items').insertAdjacentHTML=(_position,markup)=>{assert.match(markup,/data-video-card="13"/);holders.push(holder('13'));};
  app.$('feed-status').classList={toggle(){}};
  app.context.archiveScroller=()=>({});
  app.context.window.XArchiveVideoPlayer={
    createPlayer:()=>({}),mountInline(card,item,options){card.dataset.xVideoMediaId=item.media_id;mounted.push({item,options});}
  };
  app.context.finishArchive(1);
  assert.equal(mounted[1].item.poster_url,undefined);
  const reelOptions=mounted[1].options.openOptions();
  assert.equal(reelOptions.filters.include_replies,'1');
  assert.equal(reelOptions.nextCursor,'next-video-page');
  await app.context.loadMorePosts();
  assert.deepEqual(app.calls.at(-1).params,{...first,cursor:'next-video-page'});
  assert.deepEqual(mounted.map(({item})=>item.media_id),['11','12','13']);
  const defaultView=setup({search:'?user=alice&tab=videos',useFeed:true});
  await defaultView.render();
  assert.equal(defaultView.calls.find(call=>call.pathname==='/media/videos').params.include_replies,'0');
});

test('返回文案跟随来源，直达回博主目录，未认识的动作交给主壳', async()=>{
  const app=setup({returnLabel:'计划'}),html=await app.render();
  assert.match(html, /class="profile-title"><h2>/);
  assert.match(html, /id="profile-tab-bar" class="x-tab-bar"><nav class="profile-tabs"/);
  assert.doesNotMatch(html, /profile-breadcrumb/);
  assert.equal(app.context.profileBackLabel(),'返回计划');
  await app.action('back');assert.equal(app.backwards,1);
  const direct=setup();await direct.render();assert.equal(direct.context.profileBackLabel(),'返回博主');
  await direct.action('back');assert.deepEqual(direct.navigations,[['bloggers',{}]]);
  assert.equal(await direct.context.handleProfileAction({dataset:{action:'favorite'}}),false);
});

test('立即更新原地入队，通知胶囊并只刷新状态条', async()=>{
  const app=setup();await app.render();await app.action('update');
  assert.deepEqual(app.calls.find(call=>call.method==='POST')?.body,{url:'@alice',mode:'update'});
  assert.equal(app.navigations.length,0);assert.equal(app.notifications[0].task.id,'update1');
  assert.deepEqual(app.feedCalls,[1]);assert.match(app.$('profile-status').innerHTML,/排队/);
});

test('待确认优先于运行与旧失败，选择范围跳到该博主的下载记录', async()=>{
  const app=setup({tasks:[{id:'active',user:'alice',status:'running'},historyTask,
    {id:'old',user:'alice',status:'failed',error:'旧错误'}]});
  const html=await app.render();assert.match(html,/有 1 项历史抓取待确认/);assert.doesNotMatch(html,/旧错误|正在下载/);
  await app.action('range');assert.deepEqual(app.navigations.at(-1),['archive',{user:'alice',tab:'downloads',task:'history1'}]);
});

test('未恢复的失败可直达记录，已经被同范围成功覆盖的失败不占名片', async()=>{
  const failure={id:'old',user:'alice',task_kind:'history',status:'failed',finished:10};
  const success={id:'good',user:'alice',task_kind:'history',status:'succeeded',finished:20};
  const covered=setup({tasks:[success,failure]});assert.doesNotMatch(await covered.render(),/历史补齐失败/);
  const uncovered=setup({tasks:[{...success,task_kind:'incremental'},failure]});
  assert.match(await uncovered.render(),/历史补齐失败/);
  await uncovered.action('task-history',{id:'old'});
  assert.deepEqual(uncovered.navigations.at(-1),['archive',{user:'alice',tab:'downloads',task:'old'}]);
});

test('下载记录内为同一博主完成三种历史范围确认，留在原地', async()=>{
  for(const choice of ['all','recent300','skip']){
    const app=setup({search:'?user=alice&tab=downloads&task=history1',tasks:[historyTask]});
    const html=await app.render();assert.match(html,/is-target/);
    assert.ok(app.calls.some(call=>call.pathname==='/tasks'&&call.params.q==='@alice'&&call.params.limit==='50'&&call.params.offset==='0'));
    assert.equal(app.feedCalls.length,0);await app.context.afterRenderProfile();
    assert.equal(app.$('profile-task-dialog').open,true);
    const content=app.$('profile-task-detail').innerHTML;
    assert.match(content,/全部分批下载.*最近 300 条含媒体帖子.*跳过历史抓取/s);
    await app.action('task-confirm',{id:'history1',choice});
    assert.deepEqual(app.calls.find(call=>call.pathname==='/tasks/history1/confirm')?.body,{choice});
    assert.equal(app.$('profile-task-dialog').open,false);assert.equal(app.navigations.length,0);
    assert.doesNotMatch(app.$('profile-status').innerHTML,/待确认/);
  }
});

test('下载记录拒绝跨博主 task 链接、列表夹带和伪造任务操作', async()=>{
  const foreign={...historyTask,id:'foreign',user:'bob'};
  const app=setup({search:'?user=alice&tab=downloads&task=foreign',tasks:[foreign],extraTasks:{foreign}});
  const html=await app.render();assert.doesNotMatch(html,/data-profile-task-row="foreign"|@bob/);
  await app.context.afterRenderProfile();assert.equal(app.$('profile-task-dialog').open,false);
  await app.action('task-confirm',{id:'foreign',choice:'all'});
  assert.equal(app.calls.some(call=>call.method==='POST'),false);
});

test('不在当前分页的同博主深链仍能打开任务详情', async()=>{
  const app=setup({search:'?user=alice&tab=downloads&task=history1',extraTasks:{history1:historyTask}});
  await app.render();await app.context.afterRenderProfile();
  assert.ok(app.calls.some(call=>call.pathname==='/tasks/history1'&&call.method==='GET'));
  assert.equal(app.$('profile-task-dialog').open,true);
  assert.match(app.$('profile-task-detail').innerHTML,/最近 300 条含媒体帖子/);
});

test('任务进度未知时为不定量；失败历史在列表显示、可重试并可删除结束记录', async()=>{
  const app=setup({search:'?user=alice&tab=downloads',tasks:[
    {id:'active',user:'alice',status:'running',task_kind:'incremental'},
    {id:'failed1',user:'alice',status:'failed',task_kind:'incremental',error:'上次请求失败'},
    {id:'done1',user:'alice',status:'succeeded',task_kind:'incremental'}]});
  const html=await app.render();assert.match(html,/<progress[^>]*>/);assert.doesNotMatch(html,/<progress[^>]*\svalue=/);
  assert.match(html,/上次请求失败/);
  await app.action('task-detail',{id:'failed1'});assert.match(app.$('profile-task-detail').innerHTML,/重试/);
  await app.action('task-retry',{id:'failed1'});
  await app.action('task-detail',{id:'active'});assert.match(app.$('profile-task-detail').innerHTML,/取消任务/);
  await app.action('task-cancel',{id:'active'});
  await app.action('task-detail',{id:'done1'});assert.match(app.$('profile-task-detail').innerHTML,/删除记录/);
  await app.action('task-delete',{id:'done1'});
  assert.deepEqual(app.calls.filter(call=>call.method==='POST').map(call=>call.pathname),
    ['/tasks/failed1/retry','/tasks/active/cancel','/tasks/done1/delete']);
});

test('删除博主默认不清理文件，不把未完成清理报成成功', async()=>{
  const app=setup();const html=await app.render();
  assert.match(html,/只读旧媒体.*保留/);assert.match(html,/<input[^>]*type="checkbox"[^>]*>/);
  assert.doesNotMatch(html,/<input[^>]*type="checkbox"[^>]*\bchecked\b/);
  await app.action('delete-blogger');assert.equal(app.$('profile-delete-dialog').open,true);
  await app.action('delete-confirm');
  assert.equal(app.calls.find(call=>call.method==='DELETE')?.params.delete_files,'false');
  assert.match(app.toasts.at(-1),/2 个本地文件清理失败/);
});

test('profile 源码和实际渲染没有内联 style 属性或 style 标签', async()=>{
  const app=setup({search:'?user=alice&tab=downloads',tasks:[historyTask]});
  const source=readFileSync(scriptPath,'utf8'),css=readFileSync(cssPath,'utf8');
  for(const value of [source,css,await app.render()])assert.doesNotMatch(value,/<style\b|\sstyle\s*=\s*["']/i);
});
