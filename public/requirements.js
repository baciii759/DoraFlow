const STATUS = Object.freeze({draft:'待开始',queued:'排队中',running:'正在执行',awaiting_input:'等待处理',paused:'已暂停',failed:'执行失败',interrupted:'执行中断',completed:'已完成',canceled:'已取消'});
export const FILTERS = Object.freeze(['all','active','attention','completed','archived']);
const activeStates = new Set(['queued','running']);
const attentionStates = new Set(['awaiting_input','paused','failed','interrupted']);
export function matchesFilter(run, filter) {
  if (filter === 'archived') return run.archived === true;
  if (run.archived) return false;
  if (filter === 'active') return activeStates.has(run.status);
  if (filter === 'attention') return attentionStates.has(run.status);
  if (filter === 'completed') return run.status === 'completed';
  return true;
}
export function progress(run) {
  const steps = Array.isArray(run.steps) ? run.steps : [];
  return { total: steps.length, settled: steps.filter(step => ['succeeded','skipped'].includes(step.status)).length };
}
export function workflowHref(id) { return `/requirements/${encodeURIComponent(String(id))}`; }

export class RequirementsModel {
  constructor({fetcher = (...args) => globalThis.fetch(...args), onChange = () => {}} = {}) {
    this.fetcher=fetcher;this.onChange=onChange;this.runs=[];this.query='';this.filter='all';this.error='';this.loading=true;this.token='';this.version=0;this.pending=new Set();this.abort=null;this.sessionPromise=null;this.sessionVersion=0;
  }
  async request(url, options={}) {
    let response;
    try { response=await this.fetcher(url,{credentials:'same-origin',...options}); }
    catch(error) { if(error.name==='AbortError')throw error;throw new Error('无法连接本机服务，请确认服务仍在运行。'); }
    let data;
    try {data=await response.json();}catch{throw new Error('服务返回了无法读取的响应。');}
    if(!response.ok){const error=new Error(data.error||`请求失败（${response.status}）`);error.status=response.status;throw error;}
    return data;
  }
  async session(force=false) {
    if(this.token&&!force)return this.token;
    if(this.sessionPromise&&!force)return this.sessionPromise;
    const version=++this.sessionVersion;
    const pending=this.request('/api/session').then(data=>{if(typeof data.token!=='string'||!data.token)throw new Error('页面会话不可用，请刷新后重试。');if(version===this.sessionVersion)this.token=data.token;return data.token;}).finally(()=>{if(this.sessionPromise===pending)this.sessionPromise=null;});
    this.sessionPromise=pending;return pending;
  }
  async load(query=this.query) {
    this.query=String(query).trim();const requestedQuery=this.query,version=++this.version;
    this.abort?.abort();this.abort=new AbortController();this.loading=true;this.error='';this.onChange();
    try {
      const runs=await this.request(`/api/runs?archived=1&query=${encodeURIComponent(requestedQuery)}`,{signal:this.abort.signal});
      if(version!==this.version||requestedQuery!==this.query)return;
      if(!Array.isArray(runs))throw new Error('需求列表响应格式不正确。');
      this.runs=runs;
    } catch(error) {if(error.name!=='AbortError'&&version===this.version)this.error=error.message;}
    finally {if(version===this.version){this.loading=false;this.onChange();}}
  }
  setFilter(filter) {this.filter=FILTERS.includes(filter)?filter:'all';this.onChange();}
  visibleRuns() {return this.runs.filter(run=>matchesFilter(run,this.filter));}
  async control(id,action) {
    if(!['archive','unarchive'].includes(action))throw new Error('不支持这个操作。');
    const runId=String(id);
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId))throw new Error('需求记录无效。');
    if(this.pending.has(runId))return false;
    this.pending.add(runId);this.onChange();
    try {
      let token=await this.session();
      const send=()=>this.request(`/api/runs/${encodeURIComponent(runId)}/control`,{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Token':token},body:JSON.stringify({action})});
      let result;
      try {result=await send();}catch(error){if(error.status!==403)throw error;token=await this.session(true);result=await send();}
      await this.load(this.query);return result;
    } finally {this.pending.delete(runId);this.onChange();}
  }
}

export function createHistoryLiveUpdates({eventTarget,createSource,refreshSession,refreshList,onConnection=()=>{},onError=()=>{},onPause=()=>{}}) {
  let source=null,timer=null;
  const sync=()=>{void Promise.resolve().then(refreshSession).catch(onError);void Promise.resolve().then(refreshList).catch(onError);};
  function disconnect(){clearTimeout(timer);timer=null;source?.close();source=null;}
  function connect(){
    disconnect();onConnection(false);
    const current=createSource();source=current;
    current.addEventListener('ready',()=>{if(source!==current)return;onConnection(true);sync();});
    current.addEventListener('workflow',event=>{
      if(source!==current)return;
      try{const data=JSON.parse(event.data);if(!['run.updated','step.completed','input.required','approval.required'].includes(data.type))return;}catch{return;}
      clearTimeout(timer);timer=setTimeout(()=>{timer=null;if(source===current)void Promise.resolve().then(refreshList).catch(onError);},160);
    });
    current.addEventListener('error',()=>{if(source===current)onConnection(false);});
  }
  const pause=()=>{disconnect();onPause();};
  const resume=event=>{if(event.persisted){connect();sync();}};
  eventTarget.addEventListener('beforeunload',pause);
  eventTarget.addEventListener('pagehide',pause);
  eventTarget.addEventListener('pageshow',resume);
  return {connect,close:pause,dispose(){pause();eventTarget.removeEventListener('beforeunload',pause);eventTarget.removeEventListener('pagehide',pause);eventTarget.removeEventListener('pageshow',resume);}};
}

function mount() {
  const $=selector=>document.querySelector(selector);
  const list=$('#requirements-list'),search=$('#requirements-search'),filters=document.querySelectorAll('[data-filter]');
  const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icons={archive:'<path d="M4 8v13h16V8M3 3h18v5H3ZM9 12h6"/>',restore:'<path d="M4 7v14h16V7M3 3h18v4H3ZM12 17V10m-3 3 3-3 3 3"/>'};
  const icon=name=>`<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
  const date=value=>{const parsed=new Date(value);return !value||Number.isNaN(parsed.getTime())?'—':new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(parsed);};
  const formatBytes=bytes=>{const n=Number(bytes)||0;return n>=1024*1024?`${(n/(1024*1024)).toFixed(2)} MB`:n>=1024?`${Math.round(n/1024)} KB`:`${n} B`;};
  const attachmentUrl=(runId,attId,download=false)=>`/api/runs/${encodeURIComponent(String(runId))}/attachments/${encodeURIComponent(String(attId))}${download?'?download=1':''}`;
  const origin=run=>{if(run.tapdUrl){try{const u=new URL(run.tapdUrl);const id=u.pathname.match(/\d{19}/)?.[0];return id?`TAPD #${id.slice(-9)}`:'TAPD 需求';}catch{}}return '需求描述';};
  let toastTimer,searchTimer;
  const lightbox=$('#attachment-lightbox');
  function closeLightbox(){if(lightbox)lightbox.hidden=true;}
  function openLightbox(runId,attId){
    const run=model.runs.find(r=>r.id===runId);
    const att=run?.attachments?.find(a=>a.id===attId);
    if(!run||!att||!lightbox)return;
    $('#lightbox-title').textContent=att.name||'需求附件';
    $('#lightbox-meta').textContent=`${run.title||'未命名需求'} · ${formatBytes(att.size)} · ${date(att.uploadedAt)}`;
    const img=$('#lightbox-image');img.src=attachmentUrl(run.id,att.id);img.alt=att.name||'需求附件';
    $('#lightbox-trace').innerHTML=`<div><dt>附件 ID</dt><dd><code>${escape(att.id)}</code></dd></div><div><dt>上传来源</dt><dd>${att.source==='intake'?'新建需求上传':escape(att.source||'需求附件')}</dd></div><div><dt>上传时间</dt><dd>${escape(date(att.uploadedAt))}</dd></div><div><dt>SHA-256</dt><dd><code>${escape(att.sha256||'—')}</code></dd></div>`;
    $('#lightbox-run').href=workflowHref(run.id);
    const dl=$('#lightbox-download');dl.href=attachmentUrl(run.id,att.id,true);dl.download=att.name||'attachment';
    lightbox.hidden=false;
  }
  const model=new RequirementsModel({onChange:render});
  const query=new URL(location.href).searchParams;
  model.query=query.get('q')||'';model.filter=FILTERS.includes(query.get('status'))?query.get('status'):'all';search.value=model.query;
  function updateAddress(){const u=new URL(location.href);if(model.query)u.searchParams.set('q',model.query);else u.searchParams.delete('q');if(model.filter!=='all')u.searchParams.set('status',model.filter);else u.searchParams.delete('status');history.replaceState(null,'',u);}
  function toast(message,error=false){const el=$('#toast');el.textContent=message;el.dataset.error=String(error);el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>{el.hidden=true;},5000);}
  function render(){
    const focused=document.activeElement;
    const focusedControl=list.contains(focused)?focused.closest('[data-control]'):null;
    const focusTarget=focusedControl?{id:focusedControl.dataset.runId,action:focusedControl.dataset.control}:list.contains(focused)&&focused.matches('a.rm-title')?{href:focused.getAttribute('href')}:null;
    $('#requirements-results').setAttribute('aria-busy',String(model.loading));
    $('#page-error').hidden=!model.error;$('#page-error-message').textContent=model.error;
    filters.forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.filter===model.filter)));
    const runs=model.visibleRuns();
    if(!runs.length){
      const initial=model.loading&&!model.runs.length;
      const titles={active:'当前没有进行中的需求',attention:'当前没有待处理的需求',completed:'还没有已完成的需求',archived:'还没有已归档的需求'};
      const title=initial?'正在读取需求记录':model.error?'暂时无法读取需求':model.query?'没有找到匹配的需求':titles[model.filter]||'还没有需求';
      const detail=initial?'稍后即可查看工作流进度。':model.error?'记录仍保存在本机，重新连接后可继续查看。':model.query?'试试其他标题或 TAPD 编号。':model.filter==='all'?'在主页提交一个 TAPD 链接或需求描述，DoraFlow 会继续处理。':'这个状态下的需求会显示在这里。';
      list.innerHTML=`<li class="rm-empty"><h2>${title}</h2><p>${detail}</p>${!initial&&!model.query&&model.filter==='all'?'<a class="rm-button rm-primary" href="/">开始一个需求</a>':''}</li>`;
    }else list.innerHTML=runs.map(run=>{
      const current=run.steps?.find(step=>step.id===run.currentStepId),counts=progress(run),busy=model.pending.has(run.id),locked=!run.archived&&activeStates.has(run.status),action=run.archived?'unarchive':'archive',label=run.archived?'恢复':'归档';
      const currentName=current?.id==='clarify'?'需求澄清':(current?.name||(run.status==='completed'?'流程已完成':'准备开始'));
      const attachments=Array.isArray(run.attachments)?run.attachments:[];
      const thumbs=attachments.length?`<div class="rm-att-strip" aria-label="需求图片附件">${attachments.slice(0,4).map(att=>`<button type="button" class="rm-att-thumb" data-preview-run="${escape(run.id)}" data-preview-att="${escape(att.id)}" title="${escape(att.name)}（${formatBytes(att.size)}）"><img src="${attachmentUrl(run.id,att.id)}" alt="${escape(att.name)}" loading="lazy"></button>`).join('')}${attachments.length>4?`<a class="rm-att-more" href="${workflowHref(run.id)}">+${attachments.length-4}</a>`:''}</div>`:'';
      return `<li class="rm-row"><div class="rm-name"><a class="rm-title" href="${workflowHref(run.id)}">${escape(run.title||'正在整理需求')}</a><p class="rm-item-meta"><span>${origin(run)}</span>${attachments.length?`<span class="rm-meta-att">图片附件 ${attachments.length}</span>`:''}${run.archived?'<span>已归档</span>':''}</p>${thumbs}</div><div class="rm-step">${escape(currentName)}<span class="rm-progress">${counts.settled} / ${counts.total} 步</span></div><span class="rm-status" data-status="${escape(run.status)}" data-archived="${run.archived===true}">${escape(STATUS[run.status]||'状态待核对')}</span><time class="rm-updated" datetime="${escape(run.updatedAt||run.createdAt||'')}">${date(run.updatedAt||run.createdAt)}</time><div class="rm-action"><button type="button" class="rm-iconbutton" data-control="${action}" data-run-id="${escape(run.id)}" aria-label="${label}需求：${escape(run.title||'未命名需求')}" title="${locked?'先暂停运行，再归档':label}" ${busy||locked?'disabled':''}>${icon(run.archived?'restore':'archive')}</button></div></li>`;
    }).join('');
    $('#requirements-summary').textContent=model.loading&&!model.runs.length?'':`${model.query?'匹配到':'共'} ${runs.length} 个需求${model.loading?' · 正在更新':''}`;
    if(focusTarget){const candidates=focusTarget.href?list.querySelectorAll('a.rm-title'):list.querySelectorAll('[data-control]');const next=Array.from(candidates).find(el=>focusTarget.href?el.getAttribute('href')===focusTarget.href:el.dataset.runId===focusTarget.id&&el.dataset.control===focusTarget.action&&!el.disabled);(next||document.querySelector(`[data-filter="${model.filter}"]`))?.focus({preventScroll:true});}
  }
  function connected(value){const el=$('#connection-state');el.dataset.connected=String(value);el.textContent=value?'已连接':'正在恢复连接';}
  search.addEventListener('input',()=>{model.query=search.value.trim();model.version++;updateAddress();clearTimeout(searchTimer);searchTimer=setTimeout(()=>model.load(model.query),180);});
  for(const button of filters)button.addEventListener('click',()=>{model.setFilter(button.dataset.filter);updateAddress();});
  $('#retry-button').addEventListener('click',()=>model.load(model.query));
  list.addEventListener('click',async event=>{
    const preview=event.target.closest('[data-preview-att]');
    if(preview){openLightbox(preview.dataset.previewRun,preview.dataset.previewAtt);return;}
    const button=event.target.closest('[data-control]');if(!button)return;const {runId,control}=button.dataset;try{const result=await model.control(runId,control);if(result)toast(control==='archive'?'需求已归档，记录仍会保留。':'需求已恢复到列表。');}catch(error){toast(error.message,true);}
  });
  $('#lightbox-close')?.addEventListener('click',closeLightbox);
  lightbox?.addEventListener('click',event=>{if(event.target===lightbox)closeLightbox();});
  window.addEventListener('keydown',event=>{if(event.key==='Escape'&&lightbox&&!lightbox.hidden)closeLightbox();});
  window.addEventListener('popstate',()=>{const next=new URL(location.href).searchParams;search.value=next.get('q')||'';model.setFilter(next.get('status')||'all');void model.load(search.value);});
  void model.load();
  const live=createHistoryLiveUpdates({eventTarget:window,createSource:()=>new EventSource('/api/events'),refreshSession:()=>model.session(true),refreshList:()=>model.load(model.query),onConnection:connected,onError:error=>toast(error.message,true),onPause:()=>{model.abort?.abort();clearTimeout(searchTimer);}});
  live.connect();
}

if(typeof document!=='undefined')mount();
