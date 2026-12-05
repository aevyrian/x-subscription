import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../xarchive/static/management.js', import.meta.url),'utf8');
const endpoint = '/maintenance/library-health';
const done = {status:'completed',job_id:'test-id',report:{
  references_checked:9, files_checked:20, duration_ms:290, truncated:true, samples_omitted:true,
  roots:{downloads:{coverage:'partial',reasons:['entry_limit'],counts:{missing:2,zero:1,orphan:null,invalid:2}},
    legacy:{coverage:'skipped',reasons:['legacy_unverified'],counts:{missing:null,zero:null,orphan:null,invalid:null}}},
  issues:[{source:'downloads',kind:'invalid',media_id:6},{source:'downloads',kind:'zero',path:'alice/<img>.mp4'}],
}};
const deferred = () => {let resolve,reject;const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail;});return {promise,resolve,reject};};

function harness(api){
  let dialog, nextTimer=1, anchor, clipboard, blob;
  const calls=[],timers=new Map();
  const context=vm.createContext({
    AbortController,URLSearchParams,Blob,URL:{
      createObjectURL(value){blob=value;return 'blob:local';},
      revokeObjectURL(){},
    },
    navigator:{clipboard:{async writeText(value){clipboard=value;}}},
    document:{addEventListener(){},body:{append(){}},execCommand(method){return method==='copy';},
      createElement(kind){
      if(kind==='textarea')return {setAttribute(){},select(){clipboard=this.value;},remove(){}};
      if(kind==='a')return (anchor={click(){this.clicked=true;},remove(){}});
      const events={};dialog={open:false,innerHTML:'',append(){},querySelector(){return this.content??={innerHTML:'',dataset:{}};},
        setAttribute(){},addEventListener(name,fn){events[name]=fn;},showModal(){this.open=true;},
        close(){this.open=false;events.close?.();},cancel(){events.cancel?.();this.close();},remove(){},
      };return dialog;
    }},
    $:()=>null,state:{view:'settings',section:'storage'},routeController:new AbortController(),
    window:{},location:{search:''},esc:value=>String(value??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])),
    api:(path,method,body,signal)=>{calls.push({path,method,body,signal});return api(path,method);},
    setTimeout:fn=>{const id=nextTimer++;timers.set(id,fn);return id;},clearTimeout:id=>timers.delete(id),
  });
  vm.runInContext(source,context);
  return {context,calls,timers,get dialog(){return dialog;},get clipboard(){return clipboard;},get blob(){return blob;},get anchor(){return anchor;},
    run:code=>vm.runInContext(code,context),
    async poll(){const [id,fn]=[...timers][0];timers.delete(id);await fn();},
  };
}

test('打开一键发起、关窗停止、重开同一个任务、换页取消',async()=>{
  let result={status:'running',job_id:'same'};
  const m=harness(async()=>m.calls.length===1?{status:'idle'}:result);
  await m.run('openLibraryHealth()');
  assert.equal(m.calls[0].path,endpoint);
  assert.deepEqual(m.calls.map(call=>call.method),['GET','POST']);
  assert.match(m.dialog.content.innerHTML,/正在/);
  assert.equal(m.timers.size,1);
  m.dialog.cancel();
  assert.equal(m.timers.size,0);
  assert.ok(m.calls[0].signal.aborted);
  await m.run('openLibraryHealth()');
  assert.equal(m.calls[2].method,'GET');
  assert.equal(m.timers.size,1);
  result=done;
  await m.poll();
  assert.equal(m.calls[3].method,'GET');
  assert.equal(m.timers.size,0);
  assert.match(m.dialog.content.innerHTML,/已检查/);
  m.context.routeController.abort();
  assert.equal(m.dialog.open,false);
  assert.ok(m.calls[2].signal.aborted);
});

test('迟到的已关闭对话响应不能覆盖新窗口，错误可重试',async()=>{
  const old=deferred();
  let n=0;const m=harness(()=>++n===1?old.promise:n===2?Promise.reject(new Error('not displayed')):Promise.resolve(done));
  const initial=m.run('openLibraryHealth()');
  m.dialog.close();
  await m.run('openLibraryHealth()');
  assert.match(m.dialog.content.innerHTML,/未完成/);
  assert.doesNotMatch(m.dialog.content.innerHTML,/not displayed/);
  await m.run("runLibraryHealthAction('retry')");
  assert.match(m.dialog.content.innerHTML,/已检查/);
  old.resolve({status:'running',job_id:'old'});
  await initial;
  assert.equal(m.timers.size,0);
  assert.match(m.dialog.content.innerHTML,/已检查/);
});

test('四项摘要、部分范围和已跳过提示，报告只可本地复制和导出',async()=>{
  const m=harness(async()=>done);
  await m.run('openLibraryHealth()');
  const html=m.dialog.content.innerHTML;
  assert.equal((html.match(/<dt>/g)||[]).length,4);
  assert.match(html,/旧归档.*跳过/s);
  assert.match(html,/部分.*样例/s);
  assert.match(html,/&lt;img&gt;/);
  assert.doesNotMatch(html,/<img>|<a\s|href=/);
  for(const button of html.matchAll(/<button[^>]*>([^<]+)<\/button>/g))
    assert.ok(['重新巡检','复制报告','下载 JSON'].includes(button[1]),button[1]);
  await m.run("runLibraryHealthAction('copy')");
  assert.deepEqual(JSON.parse(m.clipboard),done.report);
  m.context.navigator.clipboard=undefined;
  await m.run("runLibraryHealthAction('copy')");
  assert.deepEqual(JSON.parse(m.clipboard),done.report);
  await m.run("runLibraryHealthAction('export')");
  assert.equal(m.anchor.download,'xarchive-library-health.json');
  assert.ok(m.anchor.clicked);
  assert.deepEqual(JSON.parse(await m.blob.text()),done.report);
  assert.equal(m.calls.length,1);
});

test('设置搜索沿用存储维护入口，网络待定时重复点击不重发',async()=>{
  const flag=deferred(),m=harness(()=>flag.promise);
  assert.match(m.run("managementToolPanel('maintenance','巡检','只读')"),/data-action="management-library-health"/);
  assert.match(m.run("managementSettingsMatches('只读巡检')[0].field"),/management-maintenance/);
  const first=m.run('openLibraryHealth()');
  await m.run('openLibraryHealth()');
  await m.run("runLibraryHealthAction('start')");
  assert.equal(m.calls.length,1);
  flag.resolve(done);
  await first;
});
