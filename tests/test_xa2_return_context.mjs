import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const files = ['feed.js','profile.js','app.js'].map(name =>
  readFileSync(new URL('../xarchive/static/'+name,import.meta.url),'utf8'));
const seedURL = '/?order=oldest&q=fixture&kind=image&orientation=portrait&tags=one%2Ctwo&tags_mode=all&collection_id=7&has_note=true&date_from=2026-01-01&date_to=2026-02-01&min_size=40';
const post = (id,user='author') => ({id:String(id),user,content:'fixture '+id,kind:'original',tags:'',media:[],url:'https://x.com/'+user+'/status/'+id});
const deferred = () => {let resolve;const promise=new Promise(r=>{resolve=r;});return {resolve,promise};};
const eventSurface = () => {
  const listeners=new Map();
  return {
    addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,new Set());listeners.get(type).add(fn);},
    removeEventListener(type,fn){listeners.get(type)?.delete(fn);},
    emit(type,fields={}){return Array.from(listeners.get(type)||[],fn=>fn({target:this,isTrusted:true,...fields})).at(-1);},
    listenerCount(type){return listeners.get(type)?.size??0;},
  };
};

function fixture(url=seedURL,{externalScroller=false}={}){
  const nodes=new Map(), calls=[], writes=[], observers=[], values=new Map();
  const entries=[{url,state:null}];let index=0, rows=[], mounted=false, offset=0, scale=100, header=70, modal;
  const location=new URL(url,'http://fixture.invalid');
  const window={...eventSurface(),innerHeight:480,dispatchEvent(){},
    get scrollY(){return externalScroller?offset:0;},scrollTo(x,y){setScroll(y);}};
  const max=()=>Math.max(0,rows.length*scale+200-window.innerHeight);
  const setScroll=y=>{offset=Math.max(0,Math.min(max(),y));writes.push(offset);};
  const addRows=html=>{
    for(const match of html.matchAll(/<article [^>]*data-post-id="([^"]+)"(?: data-media-row="([^"]+)")?/g)){
      const slot=rows.length;
      rows.push({dataset:{postId:match[1],mediaRow:match[2]},getBoundingClientRect(){
        const top=header+slot*scale-offset;return {top,bottom:top+scale};
      }});
    }
  };
  function node(id){
    if(!nodes.has(id)){
      let markup='',open=false;
      const n={...eventSurface(),id,hidden:false,dataset:{},classList:{toggle(){},contains(){return false;}},
        contains:target=>id==='main-content'&&target.inMain===true,
        append(child){child.parentElement=this;},before(child){child.parentElement=this.parentElement;},insertBefore(child){this.append(child);},
        setAttribute(){},removeAttribute(){},querySelector(){return null;},
        querySelectorAll:s=>id==='feed-items'&&['[data-post-id]','[data-media-row]'].includes(s)?rows:[],
        getBoundingClientRect:()=>id==='view-header'?{top:0,bottom:header}:id==='main-content'?{top:0,bottom:480}:{top:0,bottom:0},
        insertAdjacentHTML(_,html){if(id==='feed-items')addRows(html);},focus(){document.activeElement=this;},
        showModal(){open=true;},get open(){return open;},
        close(){if(open){open=false;this.emit('close');}},get innerHTML(){return markup;},
        set innerHTML(html){markup=html;if(id==='content'){rows=[];mounted=html.includes('id="feed-items"');addRows(html);}},
      };
      if(id==='main-content'&&!externalScroller)Object.defineProperties(n,{scrollTop:{get:()=>offset},
        scrollHeight:{get:()=>max()+480},clientHeight:{value:480},scrollTo:{value:(x,y)=>setScroll(y)}});
      if(id==='html'&&externalScroller)Object.defineProperties(n,{scrollHeight:{get:()=>max()+480},clientHeight:{value:480}});
      nodes.set(id,n);
    }
    return nodes.get(id);
  }
  const document={...eventSurface(),documentElement:node('html'),scrollingElement:node('html'),body:node('body'),
    getElementById:id=>id==='feed-items'&&!mounted?null:node(id),querySelectorAll:()=>[],querySelector:()=>null};
  const history={get state(){return entries[index].state;},pushState(state,_,url=location.pathname+location.search){
    entries.splice(++index,Infinity,{state,url});location.href=new URL(url,location);
  },replaceState(state,_,url=location.pathname+location.search){entries[index]={state,url};location.href=new URL(url,location);},
  go(delta){if(!entries[index+delta])throw Error('out of site');index+=delta;location.href=new URL(entries[index].url,location);return window.emit('popstate',{state:this.state});},
  back(){return this.go(-1);},forward(){return this.go(1);}};
  const source={main:120,author:95,snapshot:320};
  const fetch=async (url,options)=>{
    if(url==='/api/v1/auth')return new Promise(()=>{});
    const u=new URL(url,'http://fixture.invalid'),p=u.searchParams;
    calls.push({path:u.pathname,p,signal:options.signal,method:options.method,body:options.body&&JSON.parse(options.body)});
    if(u.pathname.endsWith('/posts')){
      if(source.hold&&source.hold.match(p)){
        const hold=source.hold;source.hold=null;
        const data=await hold.promise;
        return data instanceof Response?data:Response.json(data);
      }
      if(p.get('post'))return Response.json({items:[{...post(p.get('post')),media:[{kind:'image',url:'/api/v1/media/44'}]}],total:1});
      const author=Boolean(p.get('user')),start=Number(p.get('offset')),count=author?source.author:source.main;
      const items=Array.from({length:count},(_,i)=>({...post(i+(author?501:1)),media:[{kind:'image',url:'/api/v1/media/'+(i+1)}]}))
        .filter(x=>x.id!==source.deleted);
      return Response.json({items:items.slice(start,start+30),total:items.length,snapshot:source.snapshot});
    }
    if(u.pathname.endsWith('/media/videos')){
      const tokens=[null,'opaque-page-b','opaque-last'],part=tokens.indexOf(p.get('cursor')),start=part*20;
      assert.ok(part>=0);
      const items=Array.from({length:20},(_,i)=>({media_id:start+i+1,post_id:Math.floor((start+i)/2)+700,user:'author',text:'video fixture'}));
      if(part)items.unshift({media_id:start,post_id:Math.floor((start-1)/2)+700,user:'author'});
      return Response.json({items,total:60,next_cursor:tokens[part+1]||null});
    }
    if(u.pathname.endsWith('/bloggers'))return Response.json({items:[{user:'author',display_name:'Fixture'}], total:1});
    if(u.pathname.endsWith('/tasks')){
      if(options.method==='POST')return Response.json({task:{id:'fresh-task'}});
      return Response.json({items:[],total:0});
    }
    if(u.pathname.endsWith('/stats'))return Response.json({});
    return Response.json({});
  };
  const ctx=vm.createContext({window,document,history,location,fetch,URL,URLSearchParams,AbortController,
    matchMedia:()=>({matches:false}),setTimeout:()=>0,clearTimeout(){},setInterval(){},
    IntersectionObserver:class {
      constructor(callback){this.fire=()=>callback([{isIntersecting:true}]);observers.push(this);}
      observe(){this.active=true;}
      disconnect(){this.active=false;}
    },
    localStorage:{getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)},
    openMedia(items,index,options){modal={items,index,options};node('media-dialog').showModal();},
    closeMedia(){node('media-dialog').close();modal=null;},
  });
  for(const js of files)vm.runInContext(js,ctx);
  const run=s=>vm.runInContext(s,ctx);
  const action=async(name,dataset={})=>{
    await run('action')({dataset:{action:name,...dataset},setAttribute(){}});
    await new Promise(resolve=>setImmediate(resolve));
  };
  return {run,action,history,location,calls,writes,entries,source,observers,node,setScroll,max,
    scrollEvents:externalScroller?document:node('main-content'),
    get modal(){return modal;},get scroll(){return offset;},get ids(){return rows.map(x=>x.dataset.postId);},
    layout(height,heading){scale=height;header=heading;},postCalls:()=>calls.filter(x=>x.path.endsWith('/posts'))};
}

test('filtered pages, nested profile and post, in-app return and browser forward/back',async()=>{
  const f=fixture();
  await f.run('route()');
  await f.run('loadMorePosts()');await f.run('loadMorePosts()');
  f.setScroll(6215);
  await f.action('feed-author',{user:'author'});
  assert.equal(f.scroll,0);
  await f.run("navigate('archive',{user:'author',tags:'one,two',tags_mode:'all',include_replies:1,q:'author fixture',order:'oldest'})");
  await f.run('loadMorePosts()');f.setScroll(3567);
  await f.run("navigate('archive',{post:'538'})");
  assert.equal(f.scroll,0);
  await f.action('return-post');
  assert.equal(f.scroll,3567);assert.equal(f.ids.length,60);
  assert.equal(f.location.searchParams.get('include_replies'),'1');
  await f.action('profile-back');
  assert.equal(f.scroll,6215);assert.equal(f.ids.length,90);
  assert.equal(f.location.pathname+f.location.search,seedURL);
  await f.history.forward(); assert.equal(f.location.searchParams.get('user'),'author');assert.equal(f.scroll,0);
  await f.history.forward(); assert.equal(f.scroll,3567);assert.equal(f.ids.length,60);
  await f.history.forward(); assert.equal(f.location.searchParams.get('post'),'538');
  await f.history.back(); assert.equal(f.scroll,3567);
  const p=f.postCalls().at(-1).p;
  assert.equal(p.get('tags'),'one,two');assert.equal(p.get('offset'),'30');
  assert.ok(f.entries.every(e=>Object.keys(e.state||{}).every(k=>k==='xaEntry')));
});

test('missing anchor/short listing clamps, and desktop/mobile scrollers preserve post offset',async()=>{
  for(const externalScroller of [false,true]){
    const f=fixture(seedURL,{externalScroller});
    await f.run('route()');await f.run('loadMorePosts()');await f.run('loadMorePosts()');
    f.setScroll(6215);
    await f.run("navigate('archive',{post:'63'})");
    f.layout(75,110);
    await f.history.back();
    assert.equal(f.scroll,62*75+15);
    await f.history.forward();f.source.main=35;f.source.deleted='63';
    const start=f.postCalls().length;
    await f.history.back();
    assert.equal(f.scroll,f.max());assert.equal(f.ids.length,35);
    assert.deepEqual(f.postCalls().slice(start).map(({p})=>p.get('offset')),['0','30']);
  }
});

test('intentional same-filter reset aborts in-flight replay and late data cannot move or replace current DOM',async()=>{
  const f=fixture();
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(3812);
  await f.run("navigate('archive',{post:'43'})");
  const hold=deferred();
  f.source.hold={...hold,match:p=>p.get('offset')==='30'};
  const back=f.history.back();
  await new Promise(resolve=>setImmediate(resolve));
  const old=f.postCalls().at(-1);
  assert.equal(old.p.get('offset'),'30');
  await f.run('navigate(state.view,feedRouteValues())');
  assert.equal(old.signal.aborted,true);
  assert.equal(f.scroll,0);assert.equal(f.ids.length,30);
  const writes=f.writes.length;
  hold.resolve({items:[post(9999)],total:120});
  await back;
  assert.equal(f.writes.length,writes);assert.equal(f.ids.length,30);assert.ok(!f.ids.includes('9999'));
});

test('ordinary media close keeps the live list; modal to detail and history restore it without trapping deep links',async()=>{
  const f=fixture();
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(3439);
  const before=f.postCalls().length;
  const historyLength=f.entries.length;
  await f.action('detail',{id:'38'});
  assert.equal(f.modal.items[f.modal.index].postId,'38');
  f.run('closeMedia()');
  assert.equal(f.modal,null);assert.equal(f.postCalls().length,before);
  assert.equal(f.entries.length,historyLength);assert.equal(f.scroll,3439);assert.equal(f.ids.length,60);
  await f.action('detail',{id:'38'});await f.modal.options.onOpenPost('38');
  f.node('post-actions-dialog').showModal();
  await f.history.back();assert.equal(f.modal,null);assert.equal(f.scroll,3439);assert.equal(f.ids.length,60);
  assert.equal(f.node('post-actions-dialog').open,false);
  await f.history.forward();assert.equal(f.location.searchParams.get('post'),'38');assert.equal(f.modal,null);
  const deep=fixture('/?post=38');
  await deep.run('route()');await deep.action('return-post');
  assert.equal(deep.location.searchParams.has('post'),false);assert.equal(deep.scroll,0);
});

test('same URL entries own different positions and old observer callbacks cannot consume extra pages',async()=>{
  const f=fixture('/?q=fixture&order=timeline');
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(5300);
  const old=f.observers.at(-1);
  await f.run("navigate('archive',{q:'fixture',order:'timeline'})");
  f.setScroll(1792);
  assert.equal(f.entries[0].url,f.entries[1].url);
  assert.notEqual(f.entries[0].state.xaEntry,f.entries[1].state.xaEntry);
  const before=f.postCalls().length;
  await f.history.back();
  await old.fire();
  assert.deepEqual(f.postCalls().slice(before).map(x=>x.p.get('offset')),['0','30']);
  assert.equal(f.scroll,5300);assert.equal(f.ids.length,60);
  assert.ok(f.observers.every(observer=>!observer.active));
  f.setScroll(5315);f.run('updateFeedTop()');assert.equal(f.observers.at(-1).active,true);
  await f.history.forward();
  assert.equal(f.scroll,1792);assert.equal(f.ids.length,30);
});

test('video entries replay opaque cursor depth and anchor the exact attachment of a shared post',async()=>{
  const f=fixture('/?view=videos&q=fixture&order=random&orientation=portrait&min_duration=3&max_duration=60');
  await f.run('route()');await f.run('loadMorePosts()');
  f.setScroll(2717);
  await f.run("navigate('archive',{post:'713'})");
  const start=f.calls.length;
  f.layout(80,90);
  await f.history.back();
  assert.equal(f.scroll,27*80+17);
  assert.equal(f.ids.length,40);
  assert.equal(f.ids[26],f.ids[27]);
  const requests=f.calls.slice(start);
  assert.deepEqual(requests.map(x=>x.p.get('cursor')),[null,'opaque-page-b']);
  assert.ok(requests.every(x=>x.p.get('min_duration')==='3'&&x.p.get('max_duration')==='60'));
  assert.equal(requests[0].p.get('seed'),requests[1].p.get('seed'));
  assert.ok(requests.every(x=>!x.p.has('offset')));
});

test('manual refresh and auth replacement cannot reuse saved seed, snapshot, or earlier account history',async()=>{
  const f=fixture('/?order=random');
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(4325);
  const seed=f.postCalls()[0].p.get('seed');
  await f.run('refreshCurrent()');
  assert.equal(f.scroll,0);assert.equal(f.ids.length,30);
  assert.notEqual(f.postCalls().at(-1).p.get('seed'),seed);
  assert.equal(f.postCalls().at(-1).p.get('snapshot'),'0');
  await f.history.back();assert.equal(f.scroll,4325);
  assert.ok(f.postCalls().slice(-2).every(x=>x.p.get('seed')===seed&&x.p.get('snapshot')==='320'));
  await f.run("navigate('archive',{post:'44'})");
  f.run('showAuth(false)');
  assert.equal(f.run('returnEntries.size'),0);
  await f.run('enter()');
  await f.history.back();
  assert.equal(f.scroll,0);assert.equal(f.ids.length,30);
  assert.equal(f.postCalls().at(-1).p.get('snapshot'),'0');
});

test('paged offset and mode survive history; aborted or failed replay never loops',async()=>{
  const paged=fixture('/?q=fixture&order=timeline&offset=60');
  await paged.run('route()');paged.setScroll(1040);
  await paged.run("navigate('archive',{post:'73'})");
  await paged.history.back();
  assert.equal(paged.postCalls().at(-1).p.get('offset'),'60');
  assert.equal(paged.ids[0],'61');assert.equal(paged.scroll,1040);
  paged.source.main=21;
  await paged.history.forward();await paged.history.back();
  assert.equal(paged.location.searchParams.get('offset'),null);
  assert.equal(paged.run('feedPage.infinite'),false);
  const f=fixture();
  await f.run('route()');await f.run('loadMorePosts()');await f.run('loadMorePosts()');f.setScroll(4300);
  await f.run("navigate('archive',{post:'44'})");
  const failed=deferred();
  failed.resolve(Response.json({error:'fixture'}, {status:503}));
  f.source.hold={...failed,match:p=>p.get('offset')==='30'};
  const before=f.postCalls().length;
  await f.history.back();
  assert.deepEqual(f.postCalls().slice(before).map(x=>x.p.get('offset')),['0','30']);
  assert.equal(f.scroll,f.max());assert.equal(f.run('feedPage.error'),true);
  assert.equal(f.node('feed-load-more').hidden,false);
  await f.action('feed-more');
  assert.equal(f.ids.length,60);
});

test('XA-1 duplicate archived route can return to the list; only explicit recheck submits a task',async()=>{
  const f=fixture();
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(4315);
  f.run("showDuplicateIntake({duplicate:true,outcome:{kind:'archived',post_id:'45'}})");
  await f.node('intake-notice-open').onclick();
  assert.equal(f.location.searchParams.get('post'),'45');
  assert.match(f.node('content').innerHTML,/data-action="recheck-post"/);
  assert.equal(f.calls.filter(x=>x.method==='POST').length,0);
  await f.action('recheck-post',{id:'45'});
  assert.deepEqual(f.calls.filter(x=>x.method==='POST').map(x=>x.body),[
    {mode:'download',on_duplicate:'recheck',url:'https://x.com/author/status/45'}
  ]);
  await f.action('return-post');assert.equal(f.scroll,4315);assert.equal(f.ids.length,60);
  await f.history.forward();
  assert.equal(f.location.searchParams.get('post'),'45');
  assert.equal(f.calls.filter(x=>x.method==='POST').length,1);
});

test('a canceled first-page replay cannot show old data or act on its late 401',async()=>{
  const f=fixture();
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(3300);
  await f.run("navigate('archive',{post:'38'})");
  const hold=deferred();
  f.source.hold={...hold,match:p=>p.get('q')==='fixture'};
  const returning=f.history.back();
  const old=f.postCalls().at(-1);
  assert.equal(old.p.get('offset'),'0');
  await f.run("navigate('archive',{q:'replacement',kind:'text',order:'oldest'})");
  assert.equal(old.signal.aborted,true);
  hold.resolve(Response.json({error:'late fixture authorization'},{status:401}));
  await returning;
  assert.equal(f.run('authScreenActive'),false);
  assert.equal(f.location.searchParams.get('q'),'replacement');
  assert.equal(f.scroll,0);assert.equal(f.ids.length,30);
});

async function holdSecondPage(externalScroller){
  const f=fixture(seedURL,{externalScroller});
  await f.run('route()');await f.run('loadMorePosts()');f.setScroll(3812);
  await f.run("navigate('archive',{post:'43'})");
  const hold=deferred(),listeners=()=>['scroll','focusin'].map(type=>f.scrollEvents.listenerCount(type));
  const initialListeners=listeners();
  f.source.hold={...hold,match:p=>p.get('offset')==='30'};
  const returning=f.history.back();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.postCalls().at(-1).p.get('offset'),'30');
  assert.equal(f.ids.length,30);assert.equal(f.location.pathname+f.location.search,seedURL);
  return {f,listeners,initialListeners,finish:async()=>{
    hold.resolve({items:Array.from({length:30},(_,i)=>post(31+i)),total:120,snapshot:320});
    await returning;
  }};
}

for(const externalScroller of [false,true]){
  const surface=externalScroller?'document/window':'nested main';
  for(const movement of ['scroll event','back to start','not yet dispatched']){
    test(`${surface}: ${movement} during a slow history append gives scroll control to the user`,async()=>{
      const {f,finish,listeners,initialListeners}=await holdSecondPage(externalScroller);
      f.setScroll(287);
      if(movement!=='not yet dispatched')f.scrollEvents.emit('scroll');
      if(movement==='back to start'){f.setScroll(0);f.scrollEvents.emit('scroll');}
      const current=f.scroll,writes=f.writes.length;
      await finish();
      assert.equal(f.location.pathname+f.location.search,seedURL);assert.equal(f.ids.length,60);
      assert.equal(f.scroll,current);assert.equal(f.writes.length,writes);
      assert.deepEqual(listeners(),initialListeners);
      if(movement==='scroll event'){
        assert.equal(f.node('feed-load-more').hidden,false);
        await f.action('feed-more');assert.equal(f.ids.length,90);assert.equal(f.scroll,current);
      }
    });
  }
  test(`${surface}: delayed reset, focus and no-op scrolling do not suppress the original anchor`,async()=>{
    const {f,finish,listeners,initialListeners}=await holdSecondPage(externalScroller);
    f.scrollEvents.emit('scroll'); // browser delivers the earlier route reset late
    f.setScroll(-200);f.scrollEvents.emit('scroll'); // clamped at the top
    f.run('scrollArchive(190)');f.scrollEvents.emit('scroll'); // owned and delayed
    f.setScroll(223);f.scrollEvents.emit('focusin',{target:f.node('fixture-focus')});f.scrollEvents.emit('scroll');
    f.run('scrollArchive(0)');f.scrollEvents.emit('scroll');
    // Unfocused documents may change activeElement and scroll without firing focusin.
    f.setScroll(180);
    f.run("document.activeElement={inMain:true,getBoundingClientRect:()=>({top:385,bottom:425})}");
    f.scrollEvents.emit('scroll');
    f.run('scrollArchive(0)');f.scrollEvents.emit('scroll');
    await finish();
    assert.equal(f.location.pathname+f.location.search,seedURL);assert.equal(f.ids.length,60);
    assert.equal(f.scroll,3812);assert.deepEqual(listeners(),initialListeners);
  });
  test(`${surface}: an active navigation synchronously disposes the in-flight scroll guard`,async()=>{
    const {f,finish,listeners,initialListeners}=await holdSecondPage(externalScroller);
    assert.ok(listeners()[0]>initialListeners[0]);
    const changing=f.run("navigate('archive',{q:'replacement'})");
    assert.deepEqual(listeners(),initialListeners);
    await changing;
    await finish();
    assert.equal(f.location.searchParams.get('q'),'replacement');assert.equal(f.ids.length,30);assert.equal(f.scroll,0);
    assert.deepEqual(listeners(),initialListeners);
  });
}
