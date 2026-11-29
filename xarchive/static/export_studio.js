(function (host) {
  'use strict';

  const root = '/api/v1';
  const lastRunKey = 'xarchive_last_analysis_run';
  const clipLimit = 256 * 1024;
  const scopes = {current:'当前筛选', author:'指定博主', bookmarks:'书签', collection:'合集', selected:'已选帖子'};
  const formats = {markdown:'Markdown', jsonl:'JSONL', txt:'纯文本', zip:'ZIP'};
  const types = {openai_compatible:'OpenAI 兼容', local_webhook:'本地 Webhook'};
  const scopeKeys = ['q','user','favorite','tag','tags','tags_mode','collection_id','post','date_from','date_to','timezone','post_kinds','has_note','orientation','min_duration','max_duration','min_size','kind','view','include_replies'];
  const deepScopeKeys = ['post','has_note','orientation','min_duration','max_duration','min_size','kind','view'];
  const optionKeys = ['include_notes','include_tags','include_media_meta','include_replies','token_budget','reply_reserve','format'];
  const cleanDefaults = {include_notes:false, include_tags:false, include_media_meta:false, include_replies:false,
    token_budget:32000, reply_reserve:4000, format:'markdown'};
  const running = new Set(['pending','queued','running','processing','in_progress']);
  const finished = new Set(['done','complete','completed','succeeded','ready']);
  const labels = {pending:'等待中', queued:'排队中', running:'进行中', processing:'处理中', in_progress:'进行中',
    done:'已完成', complete:'已完成', completed:'已完成', succeeded:'成功', ready:'已就绪', partial:'部分完成',
    partial_completed:'部分完成', failed:'失败', cancelled:'已取消', canceled:'已取消', unknown_timeout:'超时，送达状态未知'};
  const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const pathId = value => encodeURIComponent(String(value));
  const asArray = value => Array.isArray(value) ? value : [];
  const picked = (value, keys) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k,value[k]]));
  const arrayOfIds = input => [...new Set((Array.isArray(input) ? input : String(input ?? '').split(/[\s,，]+/)).map(v => String(v).trim()).filter(Boolean))];
  const credentialURL = value => {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) ? url.origin + url.pathname : '';
    } catch { return ''; }
  };

  function contextOf(input = {}) {
    const scope = Object.hasOwn(scopes,input.scope) ? input.scope : 'current';
    const filters = picked(input.filters, scopeKeys);
    const postIds = input.post_ids ?? input.postIds ?? input.filters?.post_ids;
    if(scope==='current'){
      if(!filters.user&&input.user)filters.user=input.user;
      if(!filters.collection_id&&(input.collection_id||input.collectionId))filters.collection_id=input.collection_id||input.collectionId;
    }
    for (const key of ['favorite','has_note','include_replies']) if (typeof filters[key] === 'string') filters[key] = ['true','1'].includes(filters[key]);
    if(filters.view==='favorites'){filters.favorite=true;delete filters.view;}
    if(filters.view==='videos'){filters.kind='video';delete filters.view;}
    if(filters.view==='images'&&!filters.kind)filters.kind='image';
    if(filters.kind==='long'){filters.view='long_quote';delete filters.kind;}
    for (const key of ['min_duration','max_duration','min_size']) {
      if (typeof filters[key]==='string' && filters[key].trim() && Number.isFinite(Number(filters[key]))) filters[key]=Number(filters[key]);
    }
    for (const key of ['tags','post_kinds']) if (Array.isArray(filters[key])) filters[key] = Object.freeze([...filters[key]]);
    return Object.freeze({scope,filters:Object.freeze(filters),user:String(input.user ?? '').trim().replace(/^@/,''),
      collection_id:input.collection_id ?? input.collectionId ?? '',manualSelectionRequired:postIds!=null&&postIds!=='',
      post_ids:Object.freeze(arrayOfIds(postIds ?? filters.post))});
  }

  function payload(context, options) {
    const body = {...options};
    switch (context.scope) {
      case 'current':
        if (context.manualSelectionRequired) throw Error('按帖子编号导出时，请切换到「已选帖子」并核对编号。');
        return {...context.filters,...body};
      case 'author':
        if (!context.user) throw Error('请输入博主的 X 用户名。');
        return {...body,user:context.user};
      case 'bookmarks':
        return {...body,favorite:true};
      case 'collection':
        if (!context.collection_id) throw Error('请选择要导出的合集。');
        return {...body,collection_id:context.collection_id};
      case 'selected':
        if (!context.post_ids.length) throw Error('请先选择要导出的帖子。');
        if (context.post_ids.length > 1000 || context.post_ids.some(id=>id.length>25)) throw Error('请缩小已选范围，或改用当前筛选。');
        return {...body,post_ids:context.post_ids};
    }
  }

  function verifyDeepScope(data, summary) {
    // Older servers silently ignore these fields. Never use an unverified, potentially broader snapshot.
    const missing=deepScopeKeys.some(key=>{
      const value=data[key];
      if (value==null||value===''||value===false||key==='view'&&value==='all') return false;
      return summary?.[key]==null||String(summary[key])!==String(value);
    });
    if (missing) throw Error(data.post?'服务端未确认单帖筛选，请切换到「已选帖子」并核对编号。':'服务端未确认全部筛选条件，未启用下载或外发。');
  }

  function volumePlan(preview) {
    const plan = preview?.volume_plan ?? preview?.volumePlan;
    return asArray(Array.isArray(plan) ? plan : plan?.volumes);
  }

  function previewText(preview) {
    const body = preview.body_chars ?? preview.bodyChars ?? preview.chars?.body ?? preview.chars;
    const template = preview.template_chars ?? preview.templateChars ?? preview.chars?.template;
    const plan = volumePlan(preview);
    const summary = '匹配 ' + n(preview.matched) + ' 条 · 排除 ' + n(preview.excluded) + ' 条 · 正文 ' + n(body) +
      ' 字符 · 模板 ' + n(template) + ' 字符 · 约 ' + n(preview.tokens) + ' Token · ' +
      (n(preview.volume_count ?? preview.volumeCount) || plan.length) + ' 卷';
    const coverage = preview.coverage_warnings ?? preview.coverageWarnings ?? [];
    const warningRows = Array.isArray(coverage) ? coverage : Object.entries(coverage).map(([code,count])=>({code,count}));
    const warnings = warningRows.map(w => {
      const code = String(typeof w === 'string' ? w : w?.code ?? w?.kind ?? '');
      const label = /unknown|unclassif/i.test(code) ? '部分帖子类型未知，覆盖范围可能不完整'
        : /truncat/i.test(code) ? '部分归档正文已截断'
        : /excluded_repl/i.test(code) ? '部分回复已排除'
        : /excluded_repost/i.test(code) ? '部分纯转发已排除'
        : code === 'missing_date' ? '部分帖子缺少发布时间'
        : code === 'unavailable_quotes' ? '部分引用原帖未收录' : '';
      if (label && typeof w === 'object') return label + (w.count != null ? '（' + n(w.count) + ' 条）' : '') + '。';
      if (label && /^[a-z_\d-]+$/i.test(code)) return label + '。';
      return typeof w === 'string' ? w : String(w?.message ?? w?.detail ?? w?.label ?? code);
    }).filter(Boolean);
    const samples = asArray(preview.samples ?? preview.sample).slice(0,3).map(s => {
      if (typeof s === 'string') return s;
      const quote = s.quote_ref ?? s.quote;
      return [s.author ?? s.user, s.published_at ?? s.posted_at, s.text ?? s.content ?? s.body,
        quote?.text || quote?.content ? '引用 · ' + (quote.text ?? quote.content) : '',
        s.source_url ?? s.url, s.sample_truncated ? '仅展示样本片段，完整性以覆盖警告为准。' : ''].filter(Boolean).join('\n');
    });
    const volumes = plan.map((v,i) => {
      const bytes = v.bytes ?? v.estimated_bytes;
      const tokens = v.tokens ?? v.estimated_tokens;
      return {index:v.index ?? v.volume_index ?? i + 1, description:[
        v.post_count != null ? n(v.post_count) + ' 条' : '',
        bytes != null ? n(bytes) + ' 字节' : '',
        tokens != null ? '约 ' + n(tokens) + ' Token' : ''
      ].filter(Boolean).join(' · ')};
    });
    return {summary, warnings, samples, volumes, tokenizer:preview.tokenizer || ''};
  }

  const largeCopy = () => ({status:'too_large',message:'内容超过 256 KiB，请按卷复制或下载 ZIP。'});

  async function copyText(text, { navigator = host.navigator, document = host.document } = {}) {
    if (new TextEncoder().encode(text).byteLength > clipLimit) return largeCopy();
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return {status:'copied',message:'已复制。'};
      }
    } catch { /* Some browsers require the legacy selection path. */ }
    if (document?.body) {
      const previous = document.activeElement;
      const area = document.createElement('textarea');
      area.value = text;
      area.readOnly = true;
      area.setAttribute('aria-label','复制导出内容');
      area.style.position = 'fixed';
      area.style.insetInlineStart = '-10000px';
      document.body.append(area);
      try {
        area.select();
        if (document.execCommand('copy')) return {status:'copied',message:'已复制。'};
      } catch { /* Manual selection remains available when both methods fail. */ }
      finally { area.remove(); previous?.focus?.({preventScroll:true}); }
    }
    return {status:'manual',message:'浏览器未允许自动复制，请手动复制下方文本。',text};
  }

  function publicConnection(data, justWritten = '') {
    const safe = value => {
      const text = String(value ?? '');
      return justWritten ? text.replaceAll(justWritten,'') : text;
    };
    return Object.freeze({
      id:safe(data.id ?? data.connection_id),name:safe(data.name),type:Object.hasOwn(types,data.type) ? data.type : '',
      endpoint:safe(credentialURL(data.endpoint ?? data.endpoint_display)),model:safe(data.model),enabled:data.enabled === true,
      key_configured:data.key_configured === true,timeout_seconds:n(data.timeout_seconds) || 15,
      allowed_local_targets:Object.freeze(asArray(data.allowed_local_targets)
        .filter(v=>typeof v === 'string' && !/[?@#\\\s]/.test(v))
        .map(safe)),
      retention_days:n(data.retention_days) || 30, config_version:n(data.config_version)
    });
  }

  const runId = run => run?.run_id ?? run?.id;
  const statusOf = job => String(job?.status ?? job?.state ?? '').toLowerCase();
  function runView(data, id = runId(data)) {
    const run = data?.run ?? data;
    return Object.freeze({id:String(runId(run) ?? id ?? ''), status:statusOf(run), cancelRequested:run.cancel_requested === true,
      volumes:Object.freeze(asArray(run.volumes).map((v,i) => Object.freeze({
      index:v.index ?? v.volume_index ?? i + 1, status:statusOf(v),result:typeof v.result==='string'?v.result:''
    })))});
  }
  function sameRun(left, right) {
    return left?.id===right.id&&left.status===right.status&&left.cancelRequested===right.cancelRequested&&
      left.volumes.length===right.volumes.length&&left.volumes.every((v,i)=>{
        const other=right.volumes[i];
        return v.index===other.index&&v.status===other.status&&v.result===other.result;
      });
  }

  function createExportStudio({
    fetch = host.fetch?.bind(host), context:initialContext, document = host.document, navigator = host.navigator, storage,
    debounce = 250, polling = 850, pollLimit = 120, onChange = () => {}, onDownload, defaults = {}
  } = {}) {
    let context = contextOf(initialContext), options = {...cleanDefaults};
    if(context.scope==='current'&&context.filters.include_replies===true)options.include_replies=true;
    const templateVersion = defaults.template_version === 'v1' ? defaults.template_version : 'v1';
    if(Object.hasOwn(formats,defaults.format))options.format=defaults.format;
    if(Number.isInteger(defaults.token_budget)&&defaults.token_budget>=1024&&defaults.token_budget<=100000){
      options.token_budget=defaults.token_budget;
      options.reply_reserve=Math.min(options.reply_reserve,options.token_budget-1);
    }
    if(Number.isInteger(defaults.reply_reserve)&&defaults.reply_reserve>=0&&defaults.reply_reserve<options.token_budget)options.reply_reserve=defaults.reply_reserve;
    let generation = 0, controller, timer, preview, previewState = 'idle', previewError = '';
    let confirmHandle, confirmToken, prepareSequence = 0, connections = [], run = null, runVersion = 0, runTimer;
    let runBusy = false, runMessage = '', disposed = false, jobCache = new Map(), exportJob;
    const listeners = new Set([onChange]);
    const snapshot = () => preview?.snapshot_id ?? preview?.snapshotId;
    function getState() {
      return {context,options:{...options},preview,previewState,previewError,confirmation:confirmHandle,
        connections:connections.slice(),run,runBusy,runMessage,exportJob:exportJob&&{
          id:exportJob.id,status:exportJob.status,cancelling:!!exportJob.cancellation}};
    }
    function emit() {
      if (!disposed) for (const listener of listeners) listener(getState());
    }
    function discardConfirmation() {
      prepareSequence++;
      confirmHandle = confirmToken = undefined;
    }
    function invalidate() {
      generation++;
      controller?.abort();
      clearTimeout(timer);
      preview = undefined;
      previewError = '';
      previewState = 'idle';
      jobCache.clear();
      discardConfirmation();
    }
    function setContext(value, applyScope = true) {
      context = contextOf(value);
      options = {...options,include_notes:false,include_tags:false};
      if(applyScope)options.include_replies=context.scope==='current'&&context.filters.include_replies===true;
      invalidate();
      emit();
    }
    function setOptions(value) {
      const next = {...options,...picked(value,optionKeys)};
      for (const key of ['include_notes','include_tags','include_media_meta','include_replies']) next[key] = next[key] === true;
      if (!Object.hasOwn(formats,next.format)) next.format = 'markdown';
      if (optionKeys.every(key=>next[key] === options[key])) return;
      options = next;
      invalidate();
      emit();
    }
    async function request(path, {method = 'GET',data,signal,asText = false} = {}) {
      let response;
      try {
        response = await fetch(root + path,{method,credentials:'same-origin',mode:'same-origin',redirect:'error',cache:'no-store',signal,
          headers:data === undefined ? undefined : {'Content-Type':'application/json'},body:data === undefined ? undefined : JSON.stringify(data)});
      } catch (error) {
        if (signal?.aborted) throw error;
        throw Error('暂时无法连接归档服务。');
      }
      if (!response.ok) {
        const status = response.status;
        const description = status === 401 ? '请先登录归档。'
          : status === 403 ? '当前会话没有此操作权限。'
          : status === 404 || status === 405 || status === 501 ? '此功能尚未在服务端接通。'
          : status === 409 || status === 410 ? '预览已过期或内容已变化，请重新预览。'
          : status === 429 ? '请求过于频繁，请稍后再试。' : '操作未完成，请检查填写项或稍后重试。';
        throw Object.assign(Error(description),{status});
      }
      if (asText) {
        const kind = response.headers.get('content-type') || '';
        if (/zip|json|html/i.test(kind)) throw Error('此卷不是可复制的 Markdown，请改用下载。');
        if (n(response.headers.get('content-length')) > clipLimit) {
          response.body?.cancel().catch(()=>{});
          return null;
        }
        return response.text();
      }
      if (response.status === 204) return {};
      try { return await response.json(); }
      catch { throw Error('归档服务返回格式不正确。'); }
    }
    async function refresh() {
      invalidate();
      const revision = generation;
      const signal = (controller = new AbortController()).signal;
      previewState = 'loading';
      emit();
      try {
        const data = payload(context,options);
        if (!Number.isInteger(data.token_budget) || !Number.isInteger(data.reply_reserve) ||
          data.reply_reserve < 0 || data.token_budget <= data.reply_reserve) {
          throw Error('单卷 Token 预算必须大于非负的回复预留。');
        }
        const response = await request('/exports/preview',{method:'POST',data,signal});
        if (disposed || revision !== generation) return;
        const next = response.preview ?? response;
        verifyDeepScope(data,next.filter_summary);
        preview = next;
        previewState = 'ready';
        emit();
        return preview;
      } catch (error) {
        if (disposed || revision !== generation || signal.aborted) return;
        previewState = 'error';
        previewError = error.message;
        emit();
      }
    }
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(refresh,debounce);
    }
    function requirePreview() {
      const id = snapshot();
      if (previewState !== 'ready' || !id || n(preview.matched) < 1) throw Error('请先预览有匹配帖子的导出范围。');
      return id;
    }
    function stillCurrent(revision) {
      if (disposed || revision !== generation) throw Error('范围已更改，请重新预览后再操作。');
    }
    function issueKey() {
      return host.crypto?.randomUUID?.() ?? ('request-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    }
    const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
    async function createJob(format) {
      const id = requirePreview();
      if (!Object.hasOwn(formats,format)) throw Error('不支持此导出格式。');
      if (!jobCache.has(format)) {
        const revision = generation;
        const cache = jobCache;
        const key = issueKey();
        const unwrap = value => value.export ?? value.job ?? value;
        const task = (async () => {
          let job = unwrap(await request('/exports',{method:'POST',data:{
            snapshot_id:id,format,template_version:templateVersion,idempotency_key:key
          }}));
          const jobId = job.export_id ?? job.id;
          if (!jobId) throw Error('服务未返回导出编号。');
          const currentJob = {id:jobId,status:statusOf(job)};
          if(running.has(currentJob.status)&&!disposed){exportJob=currentJob;emit();}
          for (let i = 0; running.has(statusOf(job)) && i < pollLimit; i++) {
            stillCurrent(revision);
            await delay(polling);
            await currentJob.cancellation?.catch(()=>{});
            if(currentJob.status==='cancelled')throw Error('已取消导出任务。');
            stillCurrent(revision);
            job = unwrap(await request('/exports/' + pathId(jobId)));
            await currentJob.cancellation?.catch(()=>{});
            if(currentJob.status==='cancelled')throw Error('已取消导出任务。');
            currentJob.status=statusOf(job);
            if(exportJob===currentJob&&!running.has(currentJob.status)){exportJob=undefined;emit();}
          }
          stillCurrent(revision);
          if (!finished.has(statusOf(job))) throw Error(running.has(statusOf(job)) ? '导出仍在生成，请稍后重试。' : '导出没有完成，请重新预览后重试。');
          return {...job,id:jobId};
        })();
        cache.set(format,task);
        task.catch(()=>{ if (cache.get(format) === task) cache.delete(format); });
      }
      return jobCache.get(format);
    }
    async function cancelExport() {
      const job=exportJob;
      if(!job||!running.has(job.status)||job.cancellation)throw Error('没有可取消的导出任务。');
      job.cancellation=request('/exports/' + pathId(job.id) + '/cancel',{method:'POST'}).then(data=>{
        job.status=statusOf(data.export??data.job??data);
        if(job.status!=='cancelled')throw Error('未能确认导出取消。');
        return {message:'已取消导出任务。'};
      });
      emit();
      try{return await job.cancellation;}
      finally{
        job.cancellation=undefined;
        if(exportJob===job&&!running.has(job.status))exportJob=undefined;
        emit();
      }
    }
    function outputURL(id, volume) {
      return '/exports/' + pathId(id) + '/download' + (volume === 'all' ? '' : '?volume=' + pathId(volume));
    }
    async function copy({volume = 'all'} = {}) {
      requirePreview();
      const revision = generation;
      const plan = volumePlan(preview);
      if (volume === 'all' && options.format === 'markdown' && preview.can_copy_inline === false) return largeCopy();
      if (volume === 'all' && options.format === 'markdown' && plan.reduce((total,v)=>total + n(v.bytes ?? v.estimated_bytes),0) > clipLimit) return largeCopy();
      const job = await createJob('markdown');
      stillCurrent(revision);
      const inline = [job.copy_content,job.inline_copy,job.copy_text,job.inline_text,job.copy_inline].find(v=>typeof v === 'string');
      let text = inline;
      if (volume !== 'all' || text === undefined) {
        const volumes = asArray(job.manifest?.volumes ?? job.volumes);
        if (volume === 'all' && (job.can_copy_inline === false || volumes.length > 1)) return largeCopy();
        const index = volume === 'all' ? volumes[0]?.index ?? 1 : volume;
        text = await request(outputURL(job.id,index),{asText:true});
      }
      stillCurrent(revision);
      if (text === null) return largeCopy();
      if (!text) throw Error('该卷没有可复制正文。');
      return copyText(text,{document,navigator});
    }
    async function download(format = options.format, volume = 'all') {
      const revision = generation;
      const job = await createJob(format);
      stillCurrent(revision);
      const volumes = asArray(job.manifest?.volumes ?? job.volumes);
      const resolvedVolume = volume === 'all' && format !== 'zip' && volumes.length === 1 ? volumes[0].index ?? 1 : volume;
      const url = root + outputURL(job.id,resolvedVolume);
      if (onDownload) onDownload(url,job);
      else if (document) {
        const link = document.createElement('a');
        link.href = url;
        link.download = '';
        document.body.append(link);
        link.click();
        link.remove();
      }
      return url;
    }

    const connBase = '/analysis/connections';
    const runBase = '/analysis/runs';
    async function listConnections() {
      const data = await request(connBase);
      connections = asArray(Array.isArray(data) ? data : data.items ?? data.connections).map(c=>publicConnection(c));
      emit();
      return connections.slice();
    }
    async function saveConnection(input) {
      const id = input.id;
      const data = picked(input,['name','type','endpoint','model','enabled','timeout_seconds','retention_days','allowed_local_targets']);
      const key = typeof input.api_key === 'string' ? input.api_key : '';
      if (key !== '') data.api_key = key;
      if (input.clear_key === true) {
        delete data.api_key;
        data.clear_key = true;
      }
      discardConfirmation();
      emit();
      const result = await request(connBase + (id ? '/' + pathId(id) : ''),{method:id ? 'PATCH' : 'POST',data});
      const connection = publicConnection(result.connection ?? result,key);
      if (connection.id) connections = [...connections.filter(c=>c.id !== connection.id),connection];
      emit();
      return connection;
    }
    function clearConnectionKey(id) {
      if (!id) throw Error('请选择需要清除密钥的端口。');
      return saveConnection({id,clear_key:true});
    }
    async function deleteConnection(id) {
      if(!id)throw Error('请选择要删除的分析端口。');
      discardConfirmation();
      emit();
      await request(connBase + '/' + pathId(id),{method:'DELETE'});
      connections=connections.filter(connection=>connection.id!==id);
      emit();
    }
    async function testConnection(id) {
      const result = await request(connBase + '/' + pathId(id) + '/test',{method:'POST',data:{}});
      const ok = result.ok === true;
      return {ok,message:ok ? '合成测试已通过，未发送归档内容。' : '测试未通过，请检查连接配置。'};
    }
    async function prepare(connectionId) {
      const id = requirePreview();
      if (!connectionId) throw Error('请选择并启用一个分析端口。');
      discardConfirmation();
      emit();
      const sequence = prepareSequence;
      const revision = generation;
      const data = await request(runBase + '/prepare',{method:'POST',data:{
        snapshot_id:id,connection_id:connectionId,template_version:templateVersion
      }});
      stillCurrent(revision);
      if (sequence !== prepareSequence) throw Error('外发准备已改变，请重新核对。');
      const target = data.destination ?? data.target ?? data.connection ?? {};
      const name = String(target.name ?? data.destination_name ?? data.connection_name ?? data.target_name ?? '');
      const endpoint = credentialURL(target.endpoint ?? target.endpoint_display ?? target.url ?? data.masked_endpoint ??
        data.destination_endpoint ?? data.target_endpoint ?? data.endpoint_display ?? data.endpoint);
      const fields = data.included_fields ?? data.fields_included ?? data.fields;
      const volumeCount = n(data.volume_count ?? data.volumes_count ?? data.volumeCount ?? (Array.isArray(data.volumes) ? data.volumes.length : data.volumes));
      const fieldList = Array.isArray(fields) ? fields.map(String) : fields && typeof fields === 'object'
        ? Object.keys(fields).filter(key=>fields[key] === true) : [];
      if (!data.confirm_token || !name || !endpoint || !fieldList.length || !volumeCount) {
        throw Error('服务未返回完整的外发清单，不能发出。');
      }
      confirmToken = data.confirm_token;
      const type = target.type ?? data.destination_type ?? data.connection_type ?? data.target_type;
      confirmHandle = Object.freeze({snapshotId:id,connectionId,
        destination:Object.freeze({name,endpoint,type:Object.hasOwn(types,type) ? type : ''}),
        fields:Object.freeze(fieldList),
        volumeCount,expiresAt:data.expires_at ?? data.confirm_expires_at});
      emit();
      return confirmHandle;
    }
    function cancelConfirmation() { discardConfirmation(); emit(); }
    function lastRun() {
      try {
        const cached=JSON.parse((storage??host.localStorage)?.getItem(lastRunKey)??'null');
        return typeof cached?.run_id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(cached.run_id)?cached:null;
      } catch { return null; }
    }
    function rememberRun(value, isNew = false) {
      const previous=lastRun();
      if(!value.id||(!isNew&&previous?.run_id!==value.id))return;
      if(previous?.run_id===value.id&&previous.status===value.status&&previous.volume_count===value.volumes.length)return;
      try {
        (storage??host.localStorage)?.setItem(lastRunKey,JSON.stringify({run_id:value.id,status:value.status,volume_count:value.volumes.length}));
      } catch { /* Progress is still available in the current view. */ }
    }
    function forgetRun(id) {
      if(lastRun()?.run_id!==id)return;
      try { (storage??host.localStorage)?.removeItem(lastRunKey); } catch { /* Storage may be disabled. */ }
    }
    function scheduleRun() {
      clearTimeout(runTimer);
      if (!disposed && run?.id && running.has(run.status) && !runBusy) {
        runTimer = setTimeout(() => refreshRun().catch(() => {}),polling);
      }
    }
    async function refreshRun() {
      if (disposed || runBusy) return run;
      const id=run?.id||lastRun()?.run_id, restoring=!run?.id;
      if(!id)return run;
      const revision = ++runVersion;
      clearTimeout(runTimer);
      if(restoring){runBusy=true;runMessage='正在找回最近的分析任务…';emit();}
      try {
        const data = await request(runBase + '/' + pathId(id));
        if (disposed || revision !== runVersion) return run;
        const next=runView(data,id);
        if(!sameRun(run,next))run=next;
        rememberRun(run);
        runMessage = '';
      } catch (error) {
        if (disposed || revision !== runVersion) return run;
        if(error.status===404){
          forgetRun(id);
          run=null;
          runMessage='最近的分析任务已失效或不存在。';
          return run;
        }
        runMessage = '读取分析任务失败，可手动刷新或找回。';
        throw error;
      } finally {
        if(!disposed&&revision===runVersion){
          if(restoring)runBusy=false;
          emit();
          if(!runMessage)scheduleRun();
        }
      }
      return run;
    }
    async function mutateRun(fn, onError, isNew = false) {
      if (runBusy) throw Error('分析任务正在更新，请稍候。');
      runVersion++;
      runBusy = true;
      runMessage = '';
      clearTimeout(runTimer);
      emit();
      try {
        const next = runView(await fn(),isNew?undefined:run?.id);
        if (!next.id) throw Error('服务未返回分析任务编号。');
        rememberRun(next,isNew);
        if (!disposed) run = next;
        return next;
      } catch (error) {
        if (!disposed) runMessage = onError ?? error.message;
        throw Error(runMessage || error.message);
      } finally { runBusy = false; emit(); scheduleRun(); }
    }
    async function confirm(handle) {
      if (!confirmHandle || handle !== confirmHandle || !confirmToken || handle.snapshotId !== snapshot()) {
        throw Error('请先核对外发清单，再确认发送。');
      }
      const expires = typeof handle.expiresAt === 'number' ? handle.expiresAt * 1000 : Date.parse(handle.expiresAt);
      if (Number.isFinite(expires) && expires <= Date.now()) {
        cancelConfirmation();
        throw Error('外发清单已过期，请重新核对。');
      }
      if (runBusy || running.has(run?.status)) throw Error('请先等待或取消当前分析任务。');
      const token = confirmToken;
      discardConfirmation();
      return mutateRun(()=>request(runBase,{method:'POST',data:{
        snapshot_id:handle.snapshotId,connection_id:handle.connectionId,confirm_token:token,idempotency_key:issueKey()
      }}),'无法确认请求结果，请在分析任务中核对，勿直接重复外发。',true);
    }
    function cancelRun() {
      if (!run?.id || run.cancelRequested || !running.has(run.status)) throw Error('没有可取消的运行。');
      return mutateRun(()=>request(runBase + '/' + pathId(run.id) + '/cancel',{method:'POST',data:{}}));
    }
    function retryRun() {
      if (!run?.id || run.cancelRequested || running.has(run.status) || !run.volumes.some(v=>v.status === 'failed')) {
        throw Error('没有可重试的失败卷。');
      }
      // The server selects failed volumes transactionally and leaves successful/unknown volumes untouched.
      return mutateRun(()=>request(runBase + '/' + pathId(run.id) + '/retry',{method:'POST'}));
    }
    function subscribe(listener) { listeners.add(listener); listener(getState()); return () => listeners.delete(listener); }
    function destroy() {
      disposed = true;
      invalidate();
      runVersion++;
      clearTimeout(runTimer);
      listeners.clear();
    }
    return {getState,setContext,setOptions,refresh,schedule,copy,download,cancelExport,listConnections,
      saveConnection,clearConnectionKey,deleteConnection,testConnection,prepare,confirm,cancelConfirmation,refreshRun,cancelRun,retryRun,subscribe,destroy};
  }

  function make(document, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function control(document,label,handler) {
    const node = make(document,'button','x-control',label);
    node.type = 'button';
    node.addEventListener('click',handler);
    return node;
  }

  function fillSelect(select, choices, selected) {
    const document = select.ownerDocument;
    select.replaceChildren(...choices.map(([value,label])=>{
      const option = make(document,'option','',label);
      option.value = value;
      return option;
    }));
    select.value = choices.some(([value])=>String(value) === String(selected)) ? selected : choices[0]?.[0] ?? '';
  }

  function mountConnections(container, studio) {
    const document = container.ownerDocument;
    container.classList.add('x-connections');
    container.innerHTML = '<div class="x-actions"><h3>分析端口</h3><button type="button" data-load>刷新列表</button><button type="button" data-add>新增端口</button></div>' +
      '<p class="x-status" role="status" data-feedback></p><ul class="x-flat-list" data-list></ul>' +
      '<form class="x-export-form" hidden autocomplete="off"><h3 data-heading></h3>' +
      '<label class="x-field">名称<input name="name" required maxlength="100"></label>' +
      '<label class="x-field">类型<select name="type"></select></label>' +
      '<label class="x-field">端口 URL<input type="url" name="endpoint" required></label>' +
      '<label class="x-field" data-model>模型<input name="model" maxlength="200"></label>' +
      '<label class="x-field" data-allowlist hidden>允许的本地目标（每行一个，含端口和路径）' +
      '<textarea name="allowed_local_targets" rows="2" placeholder="localhost:9000/analyze"></textarea></label>' +
      '<label class="x-field">API 密钥<input type="password" name="api_key" autocomplete="new-password" placeholder="留空保留已配置密钥"></label>' +
      '<label class="x-check"><input type="checkbox" name="enabled">启用此分析端口</label>' +
      '<div class="x-actions"><button class="x-primary" type="submit">保存端口</button><button data-close type="button">取消</button></div></form>' +
      '<div class="x-confirm" data-clear hidden><p data-clear-message></p><div class="x-actions"><button type="button" data-clear-confirm>确认</button><button type="button" data-clear-cancel>返回</button></div></div>';
    const $ = selector => container.querySelector(selector);
    const form = $('form'), field = name => form.elements.namedItem(name);
    const feedback = $('[data-feedback]');
    let editing = '', change, disposed = false, busy = false;
    const reload = () => studio.listConnections();
    async function action(fn, { refresh = false } = {}) {
      if (busy) return;
      busy = true;
      feedback.textContent = '正在处理…';
      try {
        const message = await fn();
        if (refresh) await reload();
        if (!disposed) feedback.textContent = message || '已更新。';
      } catch (error) { if (!disposed) feedback.textContent = error.message; }
      finally { busy = false; }
    }
    function showType() {
      const webhook = field('type').value === 'local_webhook';
      $('[data-allowlist]').hidden = !webhook;
      field('allowed_local_targets').required = webhook;
      $('[data-model]').hidden = webhook;
      field('model').required = !webhook;
    }
    field('type').addEventListener('change',showType);
    function edit(row = {}) {
      editing = row.id || '';
      form.reset();
      $('[data-heading]').textContent = editing ? '编辑端口' : '新增端口';
      for (const name of ['name','endpoint','model']) field(name).value = row[name] || '';
      fillSelect(field('type'),Object.entries(types),row.type);
      field('allowed_local_targets').value = asArray(row.allowed_local_targets).join('\n');
      showType();
      field('api_key').value = '';
      field('enabled').checked = row.enabled === true;
      form.hidden = false;
      field('name').focus();
    }
    $('[data-load]').onclick = () => action(async()=>{ await reload(); return '已刷新端口列表。'; });
    $('[data-add]').onclick = () => edit();
    $('[data-close]').onclick = () => { field('api_key').value = ''; form.hidden = true; };
    function showConnectionChange(row,remove=false){
      change={id:row.id,remove};
      $('[data-clear-message]').textContent=remove?`删除「${row.name}」及保存的密钥？已发送的内容不会撤回。`:'清空后需要重新配置才能使用密钥。';
      $('[data-clear-confirm]').textContent=remove?'确认删除端口':'确认清空密钥';
      $('[data-clear]').hidden=false;$('[data-clear-confirm]').focus();
    }
    $('[data-clear-cancel]').onclick = () => { change = undefined; $('[data-clear]').hidden = true; };
    $('[data-clear-confirm]').onclick = () => {
      if(busy||!change)return;
      const {id,remove}=change;
      change=undefined;
      $('[data-clear]').hidden = true;
      action(async()=>{
        if(remove){await studio.deleteConnection(id);if(editing===id){field('api_key').value='';form.hidden=true;}return '已删除分析端口。';}
        await studio.clearConnectionKey(id);return '已清空密钥。';
      }, {refresh:true});
    };
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if (busy) return;
      const input = {id:editing,enabled:field('enabled').checked};
      for (const name of ['type','name','endpoint','model','api_key']) input[name] = field(name).value;
      if (input.type === 'local_webhook') input.allowed_local_targets = field('allowed_local_targets').value
        .split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
      field('api_key').value = '';
      action(async()=>{await studio.saveConnection(input); form.hidden = true; return '端口已保存。';},{refresh:true});
    });
    const unsubscribe = studio.subscribe(({connections:rows})=>{
      $('[data-list]').replaceChildren(...rows.map(row=>{
        const li = make(document,'li','x-line-item');
        const subtitle = [types[row.type],row.enabled ? '已启用' : '未启用',row.key_configured ? '密钥已配置' : '未配置密钥'].filter(Boolean).join(' · ');
        const info = make(document,'div');
        info.append(make(document,'strong','',row.name),make(document,'p','x-muted',subtitle));
        const actions = make(document,'div','x-actions');
        actions.append(control(document,'编辑',()=>edit(row)),
          control(document,'测试连接',()=>action(async()=>(await studio.testConnection(row.id)).message)));
        const more=make(document,'details');
        more.append(make(document,'summary','x-control','更多'));
        if(row.key_configured)more.append(control(document,'清空密钥',()=>showConnectionChange(row)));
        more.append(control(document,'删除端口',()=>showConnectionChange(row,true)));
        actions.append(more);
        li.append(info,actions);
        return li;
      }));
    });
    return {load:()=>action(async()=>{await reload(); return studio.getState().connections.length ? '' : '尚未配置分析端口。';}),
      destroy(){disposed = true; field('api_key').value = ''; unsubscribe();}};
  }

  function mount(container, options = {}) {
    const document = container.ownerDocument;
    const studio = createExportStudio({...options,document});
    let source = studio.getState().context, outputBusy = false, renderedPreview, selectedPort = '', active = true;
    container.classList.add('x-export-studio');
    container.innerHTML = '<header class="x-section"><h2>AI 导出台</h2><p class="x-muted">用当前归档生成带出处的材料。私人备注和标签默认不包含。</p></header>' +
      '<form class="x-section x-export-form" data-form><div class="x-field-grid">' +
      '<label class="x-field">材料范围<select name="scope"></select></label>' +
      '<label class="x-field" data-author hidden>博主 X 用户名<input name="user" placeholder="@用户名"></label>' +
      '<label class="x-field" data-collection hidden>合集编号<input name="collection_id"></label>' +
      '<label class="x-field" data-selected hidden>已选帖子 ID<textarea name="post_ids" rows="2"></textarea></label>' +
      '<label class="x-field">下载格式<select name="format"></select></label>' +
      '<label class="x-field">单卷 Token 预算<input name="token_budget" type="number" min="1024" max="100000" step="1" required></label>' +
      '<label class="x-field">回复预留 Token<input name="reply_reserve" type="number" min="0" max="99999" step="1" required></label></div>' +
      '<p class="x-status" data-scope-summary></p>' +
      '<div class="x-actions"><label class="x-check"><input type="checkbox" name="include_replies">包含回复</label>' +
      '<label class="x-check"><input type="checkbox" name="include_notes">包含私人备注</label>' +
      '<label class="x-check"><input type="checkbox" name="include_tags">包含私人标签</label>' +
      '<label class="x-check"><input type="checkbox" name="include_media_meta">包含媒体索引</label></div></form>' +
      '<section class="x-section x-export-results" aria-label="预览和输出"><h3>导出预览</h3><p data-preview-state class="x-status" role="status"></p>' +
      '<div data-preview></div><div class="x-actions">' +
      '<button type="button" data-copy>复制 Markdown</button><button type="button" class="x-primary" data-download>下载所选格式</button>' +
      '<label class="x-field x-inline-field" data-volume-field hidden>分卷<select data-volume></select></label>' +
      '<button type="button" data-copy-volume hidden>复制此卷</button><button type="button" data-download-volume hidden>下载此卷</button></div>' +
      '<button type="button" data-cancel-export hidden>取消生成</button>' +
      '<p class="x-status" role="status" data-output></p><textarea data-manual hidden readonly aria-label="手动复制的导出内容"></textarea></section>' +
      '<section class="x-section x-export-analysis" aria-label="分析任务"><details><summary>发送到 AI 分析端口</summary>' +
      '<p class="x-muted">先核对目的地及字段，确认后才会发送。</p><div class="x-actions">' +
      '<label class="x-field x-inline-field">已启用的端口<select data-port></select></label><button type="button" data-prepare>核对外发清单</button>' +
      '<button type="button" data-restore-run>找回最近分析任务</button></div>' +
      '<div class="x-confirm" data-confirm hidden></div><div data-run></div></details></section>' +
      '<details class="x-section" data-connection-panel><summary>管理分析端口</summary><div data-connections></div></details>';
    const $ = selector => container.querySelector(selector);
    const form = $('[data-form]'), field = name => form.elements.namedItem(name);
    const feedback = $('[data-output]'), manual = $('[data-manual]');
    const conn = mountConnections($('[data-connections]'),studio);
    const scope = field('scope');
    function setFields() {
      const prefs = studio.getState().options;
      fillSelect(scope,Object.entries(scopes),source.scope);
      fillSelect(field('format'),Object.entries(formats),prefs.format);
      field('user').value = source.user;
      field('collection_id').value = source.collection_id;
      field('post_ids').value = source.post_ids.join(', ');
      for (const key of optionKeys) {
        if (field(key).type === 'checkbox') field(key).checked = prefs[key];
        else if (key !== 'format') field(key).value = prefs[key];
      }
      showScope();
    }
    function showScope() {
      for (const k of ['author','collection','selected']) $('[data-' + k + ']').hidden = scope.value !== k;
      const filters=source.filters,kindLabels={video:'仅视频',image:'图片',text:'纯文字',long:'长文与引用'};
      const summary=[filters.user&&'@'+String(filters.user).replace(/^@/,''),filters.favorite&&'只限书签',filters.collection_id&&'指定合集',
        kindLabels[filters.kind],filters.q&&'关键词 '+filters.q,(filters.tag||filters.tags)&&'标签 '+(filters.tags||filters.tag),
        filters.date_from&&'起始 '+filters.date_from,filters.date_to&&'截止 '+filters.date_to,filters.post&&'指定帖子'];
      $('[data-scope-summary]').textContent=scope.value==='current'?(summary.filter(Boolean).join(' · ')||'未指定筛选条件，按导出规则检查全部归档。'):'';
    }
    function setContext(ctx) {
      studio.setContext(ctx);
      source = studio.getState().context;
      setFields();
      studio.schedule();
    }
    function formContext() {
      const value=scope.value;
      return {scope:value,filters:source.filters,user:value==='author'?field('user').value:undefined,
        collection_id:value==='collection'?field('collection_id').value:undefined,post_ids:value==='selected'?field('post_ids').value:undefined};
    }
    form.addEventListener('input',event=>{
      const key = event.target.name;
      if (!key || key === 'scope') return;
      if (optionKeys.includes(key)) {
        const input = event.target;
        studio.setOptions({[key]:input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value});
        studio.schedule();
      } else {
        studio.setContext(formContext(),false);
        for (const k of ['include_notes','include_tags']) field(k).checked = false;
        studio.schedule();
      }
    });
    scope.addEventListener('change',()=>{
      showScope();
      studio.setContext(formContext());
      field('include_replies').checked=studio.getState().options.include_replies;
      for (const key of ['include_notes','include_tags']) field(key).checked = false;
      studio.schedule();
    });
    form.addEventListener('submit',event=>event.preventDefault());
    let loadedPorts = false;
    const runDetails = $('.x-export-analysis details');
    function loadPorts() {
      if (!loadedPorts) {
        loadedPorts = true;
        studio.listConnections().catch(error=>{loadedPorts = false; feedback.textContent = error.message;});
      }
    }
    runDetails.addEventListener('toggle',()=>{ if (runDetails.open) loadPorts(); });
    $('[data-connection-panel]').addEventListener('toggle',event=>{ if (event.currentTarget.open) conn.load(); });
    const port = $('[data-port]');
    port.addEventListener('change',()=>{selectedPort = port.value; studio.cancelConfirmation();});
    function outputState(state) {
      const noOutput = state.previewState !== 'ready' || n(state.preview?.matched) <= 0 || outputBusy;
      for (const selector of ['[data-copy]','[data-download]','[data-copy-volume]','[data-download-volume]']) $(selector).disabled = noOutput;
      const cancel=$('[data-cancel-export]');
      cancel.hidden=!running.has(state.exportJob?.status);
      cancel.disabled=!!state.exportJob?.cancelling;
      $('[data-prepare]').disabled = noOutput || !port.value || state.runBusy || running.has(state.run?.status);
    }
    async function act(task) {
      if (!active || outputBusy) return;
      outputBusy = true;
      outputState(studio.getState());
      manual.hidden = true; manual.value = '';
      feedback.textContent = '正在处理…';
      try {
        const result = await task();
        if (!active) return;
        feedback.textContent = result?.message || (typeof result === 'string' ? '已发起下载。' : '');
        if (result?.status === 'manual') { manual.value = result.text; manual.hidden = false; manual.focus(); manual.select(); }
      } catch (error) { if(active)feedback.textContent = error.message; }
      finally { outputBusy = false; if(active)outputState(studio.getState()); }
    }
    const volume = $('[data-volume]');
    $('[data-copy]').onclick = ()=>act(()=>studio.copy());
    $('[data-download]').onclick = ()=>act(()=>studio.download());
    $('[data-copy-volume]').onclick = ()=>act(()=>studio.copy({volume:volume.value}));
    $('[data-download-volume]').onclick = ()=>act(()=>studio.download(studio.getState().options.format,volume.value));
    $('[data-cancel-export]').onclick=async()=>{
      feedback.textContent='正在取消导出…';
      try{feedback.textContent=(await studio.cancelExport()).message;}catch(error){feedback.textContent=error.message;}
    };
    $('[data-prepare]').onclick = ()=>act(()=>studio.prepare(port.value));
    $('[data-restore-run]').onclick = async()=>{
      try {
        if(!await studio.refreshRun()&&active&&!studio.getState().runMessage) $('[data-run]').textContent='没有可找回的分析任务。';
      } catch { /* The run status already shows the read failure. */ }
    };
    let renderedConfirm, renderedRun, renderedRunBusy, renderedRunMessage;
    const unsubscribe = studio.subscribe(state=>{
      const preview = state.preview, view = preview && previewText(preview);
      $('[data-preview-state]').textContent = state.previewState === 'loading' ? '正在预览…' : state.previewError ||
        (view && !n(preview.matched) ? '没有匹配的帖子，请调整范围。' : '');
      if (preview !== renderedPreview) {
        renderedPreview = preview;
        feedback.textContent = '';
        manual.hidden = true; manual.value = '';
        const box = $('[data-preview]');
        box.replaceChildren();
        if (view) {
          box.append(make(document,'p','x-export-summary',view.summary));
          if (view.tokenizer) box.append(make(document,'p','x-muted','Token 为估算 · ' + view.tokenizer));
          if (view.warnings.length) {
            const warnings = make(document,'ul','x-export-warnings');
            warnings.setAttribute('aria-label','覆盖警告');
            warnings.append(...view.warnings.map(text=>make(document,'li','',text)));
            box.append(warnings);
          }
          if (view.volumes.length) {
            const details = make(document,'details','x-export-volumes');
            const ul = make(document,'ul','x-flat-list');
            ul.append(...view.volumes.map(v=>make(document,'li','','第 ' + v.index + ' 卷' + (v.description ? ' · ' + v.description : ''))));
            details.append(make(document,'summary','','分卷规划'),ul);
            box.append(details);
          }
          view.samples.forEach((text,i)=>{
            const sample = make(document,'details','x-export-sample');
            sample.append(make(document,'summary','','样本 ' + (i + 1)),make(document,'pre','x-export-text',text));
            if (i === 0) sample.open = true;
            box.append(sample);
          });
        }
        const volumes = view?.volumes ?? [];
        $('[data-download]').textContent = state.options.format === 'zip' ? '下载 ZIP'
          : volumes.length > 1 ? '下载全部分卷（ZIP）' : '下载 ' + formats[state.options.format];
        fillSelect(volume,volumes.map(v=>[v.index,'第 ' + v.index + ' 卷']),volume.value);
        for (const key of ['[data-volume-field]','[data-copy-volume]','[data-download-volume]']) $(key).hidden = !volumes.length;
      }
      const choices = [['','请选择端口'],...state.connections.filter(c=>c.enabled).map(c=>[c.id,c.name])];
      if (choices.map(([id,label])=>id+'\0'+label).join('\n') !== port.dataset.optionsKey) {
        port.dataset.optionsKey = choices.map(([id,label])=>id+'\0'+label).join('\n');
        fillSelect(port,choices,selectedPort);
      }
      outputState(state);
      $('[data-restore-run]').hidden=!!state.run;
      $('[data-restore-run]').disabled=state.runBusy;
      const confirmation = state.confirmation, confirmBox = $('[data-confirm]');
      if (confirmation !== renderedConfirm) {
        renderedConfirm = confirmation;
        confirmBox.hidden = !confirmation;
        confirmBox.replaceChildren();
        if (confirmation) {
          const {destination,fields,volumeCount} = confirmation;
          const heading = make(document,'h3','','请核对实际外发范围');
          const target = make(document,'p','',destination.name + ' · ' + (types[destination.type] || '') + ' · ' + destination.endpoint);
          const summary = make(document,'p','',volumeCount + ' 卷 · 字段：' + (fields.join('、') || '服务端未列出字段'));
          const approve = control(document,'确认发送',()=>act(()=>studio.confirm(confirmation)));
          approve.classList.add('x-primary');
          confirmBox.append(heading,target,summary,approve,control(document,'暂不发送',()=>studio.cancelConfirmation()));
        }
      }
      const run = state.run, runBox = $('[data-run]');
      if (run !== renderedRun || state.runBusy !== renderedRunBusy || state.runMessage !== renderedRunMessage) {
        renderedRun = run; renderedRunBusy = state.runBusy; renderedRunMessage = state.runMessage;
        runBox.replaceChildren();
        if (state.runMessage) {
          const message=make(document,'p','x-status',state.runMessage);
          message.setAttribute('role','status');
          runBox.append(message);
        }
        if (run) {
          runBox.append(make(document,'h3','','分析进度 · ' + (labels[run.status] || '状态未识别')));
          const list = make(document,'ul','x-flat-list');
          for (const row of run.volumes) {
            const li=make(document,'li');
            li.append(make(document,'p','','第 ' + row.index + ' 卷 · ' + (labels[row.status] || '状态未识别')));
            if(row.result){
              const text=make(document,'pre','x-export-text',row.result);
              text.tabIndex=0;
              li.append(text,control(document,'复制第 ' + row.index + ' 卷结果',()=>act(()=>
                copyText(row.result,{document,navigator:options.navigator??host.navigator}))));
            }
            list.append(li);
          }
          runBox.append(list);
          const refresh = control(document,'刷新进度',()=>act(()=>studio.refreshRun()));
          refresh.disabled = state.runBusy;
          runBox.append(refresh);
          if (run.cancelRequested && running.has(run.status)) {
            runBox.append(make(document,'p','x-muted','已请求取消，正在提交的卷仍可能送达。'));
          } else if (running.has(run.status)) {
            const cancel = control(document,'取消剩余卷',()=>act(()=>studio.cancelRun()));
            cancel.disabled = state.runBusy;
            runBox.append(cancel);
          } else if (!run.cancelRequested && run.volumes.some(v=>v.status==='failed')) {
            const retry = control(document,'只重试失败卷',()=>act(()=>studio.retryRun()));
            retry.disabled = state.runBusy;
            runBox.append(retry);
          }
          if (run.volumes.some(v=>v.status==='unknown_timeout')) runBox.append(make(document,'p','x-muted','未知超时卷不会重发，请先到目标端核对。'));
        }
      }
    });
    setFields();
    studio.refreshRun().catch(()=>{});
    if(studio.getState().runBusy)runDetails.open=true;
    studio.schedule();
    return {...studio,setContext,destroy(){active=false;unsubscribe(); conn.destroy(); studio.destroy(); container.replaceChildren();}};
  }

  const api = {createExportStudio, mount, mountConnections, previewText, copyText};
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window === 'object') window.XArchiveExportStudio = api;
})(globalThis);
