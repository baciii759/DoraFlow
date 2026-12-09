const $ = selector => document.querySelector(selector);
const root = $('#flow-studio');
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const iconPaths = {
  workflow:'<path d="M5.5 6h13"/><circle cx="12" cy="14" r="6.8"/><path d="M5.8 12.4q6.2-1.2 12.4 0"/><circle cx="12" cy="16.2" r="1.2" fill="currentColor" stroke="none"/><path d="M12 17.4V20.8"/>',
  history:'<path d="M3 11a9 9 0 1 1 2.7 7M3 4v7h7M12 7v5l3 2"/>',
  settings:'<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="currentColor" stroke="none"/><circle cx="16" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="10" cy="18" r="2" fill="currentColor" stroke="none"/>',
  plus:'<path d="M12 5v14M5 12h14"/>', x:'<path d="m6 6 12 12M6 18 18 6"/>',
  folder:'<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3Z"/>',
  check:'<path d="m5 12 4 4L19 6"/>', minus:'<path d="M5 12h14"/>',
  pause:'<path d="M8 5v14M16 5v14"/>', play:'<path d="m8 5 11 7-11 7Z"/>',
  chevron:'<path d="m6 9 6 6 6-6"/>', terminal:'<path d="m4 6 5 5-5 5M12 17h8"/>',
  file:'<path d="M14 3H5v18h14V8ZM14 3v5h5M8 13h8M8 17h6"/>',
  alert:'<path d="M12 3 2 21h20ZM12 9v5"/><path d="M12 18h.01"/>',
  retry:'<path d="M3 11a9 9 0 1 1 3 7M3 4v7h7"/>',
  archive:'<path d="M4 8v13h16V8M3 3h18v5H3ZM9 12h6"/>',
  link:'<path d="m9 15 6-6M7 14l-2 2a3 3 0 0 0 4 4l4-4M11 8l4-4a3 3 0 0 1 4 4l-2 2"/>',
  stop:'<rect x="5" y="5" width="14" height="14" rx="2"/>',
  search:'<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  image:'<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19"/>',
};
function icon(name) { return `<span class="fs-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name] || iconPaths.file}</svg></span>`; }
function hydrateIcons() { for (const el of root.querySelectorAll('[data-icon]:not([data-icon-ready])')) { el.innerHTML = icon(el.dataset.icon); el.dataset.iconReady = 'true'; } }
const runLabels = { draft:'待开始', queued:'排队中', running:'正在执行', awaiting_input:'等待处理', paused:'已暂停', failed:'执行失败', interrupted:'执行中断', completed:'已完成', canceled:'已取消' };
const stepLabels = { pending:'待开始', running:'进行中', succeeded:'已完成', skipped:'已跳过', awaiting_input:'等待处理', paused:'已暂停', failed:'执行失败', interrupted:'执行中断', canceled:'已取消' };
const groupNames = ['需求准备','开发与评审','发布准备','环境验证','交付收尾'];
const groupIds = [ ['create','clarify','branch'], ['develop','test-config','selftest','local-review','push','remote-review'], ['mr','ci','changelog'], ['test-verify','test-writeback','prod-config','prod-verify','prod-writeback'], ['tapd','mergeback'] ];
const stepDescriptions = {
  create:'根据需求描述创建并核对 TAPD 需求。', clarify:'读取需求，明确功能边界、依赖和验收标准。', branch:'核对工作目录与代码基线，准备需求开发分支。', develop:'按已确认的验收标准完成开发。', 'test-config':'按需求调整测试环境配置，并核对实际状态。', selftest:'执行与改动相关的检查、测试和构建。', 'local-review':'检查代码与交互，完成修复和复测。', push:'核对本次变更，提交并推送开发分支。', 'remote-review':'读取远端评审意见，修复后重新检查。', mr:'创建或更新到发布分支的合并请求。', ci:'检查最终提交的 CI，必要时修复；检查与审批通过后完成合并。', changelog:'准备完整的蓝绿变更内容，确认后填写。', 'test-verify':'验证测试环境的目标功能与边界场景。', 'test-writeback':'将测试环境验证结论独立记录到蓝绿工具。', 'prod-config':'核对并调整正式环境配置。', 'prod-verify':'验证正式环境的目标功能，并保留观察结果。', 'prod-writeback':'将正式环境验证结论记录到蓝绿工具。', tapd:'更新需求状态，关联实际交付证据。', mergeback:'按仓库策略通过合并请求将 release 合回主干。',
};
const eventLabels = { agent:'回复', tool:'工具', command:'命令', stderr:'输出', usage:'用量', system:'流程', 'run.updated':'状态', 'attachment.added':'附件', error:'错误' };
const state = {
  token:'', capabilities:null, defaults:{}, template:null, runs:[], run:null,
  selectedRunId:'', selectedStepId:'', view:'flow', expanded:new Set(),
  logScope:'all', visibleLogs:200, caches:new Map(), busy:new Set(),
  contentKey:'', checkpointDrafts:new Map(), openEvents:new Set(),
  selectVersion:0, connected:false, ready:false, followCurrent:true, selecting:false,
};
let source, refreshTimer, toastTimer, refreshPending=false, inputDeferred=false;
const artifactCache = new Map();
function textDate(value, includeTime=false) { const d = new Date(value); if (!value || Number.isNaN(d.getTime())) return '—'; return new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', ...(includeTime ? {hour:'2-digit',minute:'2-digit',hour12:false} : {})}).format(d); }
function clock(value) { const d=new Date(value); return !value||Number.isNaN(d.getTime())?'—':new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(d); }
function basename(path) { return String(path || '').replace(/[\\/]+$/,'').split(/[\\/]/).pop() || '本机目录'; }
function safeUrl(value) { try { const url=new URL(String(value)); return ['http:','https:'].includes(url.protocol)?url.href:''; } catch { return ''; } }
function formatBytes(bytes) { const n=Number(bytes)||0; return n>=1024*1024?`${(n/(1024*1024)).toFixed(2)} MB`:n>=1024?`${Math.round(n/1024)} KB`:`${n} B`; }
function attachmentUrl(runId, id, download=false) { return `/api/runs/${encodeURIComponent(String(runId))}/attachments/${encodeURIComponent(String(id))}${download?'?download=1':''}`; }
function inlineText(value) {
  return escape(value).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_,label,url) => { const href=safeUrl(url.replace(/&amp;/g,'&')); return href?`<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`:label; }).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
}
function markdown(value) {
  const lines=String(value || '').split('\n'), blocks=[]; let fence=false,code=[],list=[];
  const flushList=()=>{if(list.length){blocks.push(`<ul>${list.map(v=>`<li>${inlineText(v)}</li>`).join('')}</ul>`);list=[];}};
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(/^\s*```/.test(line)){flushList();if(fence){blocks.push(`<pre class="fs-code">${escape(code.join('\n'))}</pre>`);code=[];}fence=!fence;continue;}
    if(fence){code.push(line);continue;}
    if(/^\s*\|/.test(line) && i+1<lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i+1])){
      flushList();const rows=[line];i++;while(i+1<lines.length&&/^\s*\|/.test(lines[i+1]))rows.push(lines[++i]);
      const cells=row=>row.trim().replace(/^\||\|$/g,'').split('|').map(x=>x.trim());
      blocks.push(`<div class="fs-markdown-table"><table><thead><tr>${cells(rows[0]).map(c=>`<th>${inlineText(c)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1).map(row=>`<tr>${cells(row).map(c=>`<td>${inlineText(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);continue;
    }
    const item=line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)/);if(item){list.push(item[1]);continue;}flushList();
    if(!line.trim())continue;const heading=line.match(/^#{1,6}\s+(.+)/);blocks.push(heading?`<h3>${inlineText(heading[1])}</h3>`:`<p>${inlineText(line)}</p>`);
  }
  flushList();if(code.length)blocks.push(`<pre class="fs-code">${escape(code.join('\n'))}</pre>`);return blocks.join('');
}
async function api(path, options={}) {
  const headers={...options.headers}; if(options.body!==undefined){headers['Content-Type']='application/json';headers['X-Flow-Token']=state.token;}
  let response;try{response=await fetch(path,{...options,headers,body:options.body===undefined?undefined:JSON.stringify(options.body),credentials:'same-origin'});}catch{throw new Error('无法连接本机服务，请确认服务仍在运行。');}
  let data;try{data=await response.json();}catch{throw new Error('服务返回了无法读取的响应。');}
  if(!response.ok){const error=new Error(data.error || `请求失败（${response.status}）`);error.status=response.status;throw error;}return data;
}
function toast(message, error=false) { const el=$('#toast');el.textContent=message;el.dataset.error=String(error);el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>{el.hidden=true;},6000); }
function setConnection(connected) { state.connected=connected;const el=$('#connection-state');el.textContent=connected?'已连接':'正在恢复连接';el.dataset.connected=String(connected); }
function cacheFor(id) { if(!state.caches.has(id))state.caches.set(id,{items:new Map(),cursor:0,loaded:false,loading:null,hasMore:false});return state.caches.get(id); }
function sortedEvents(id) { const cache=state.caches.get(id);return cache?Array.from(cache.items.values()).sort((a,b)=>Number(a.seq)-Number(b.seq)):[]; }
function visibleEvents(id) { return sortedEvents(id).filter(e=>e.type!=='run.updated' && (e.message || e.detail)); }
function appendEvents(id,events) { const cache=cacheFor(id);for(const event of events){if(Number.isFinite(Number(event.seq)))cache.items.set(Number(event.seq),event);} }
async function catchUpLogs(id) {
  const cache=cacheFor(id);if(cache.loading)return cache.loading;
  cache.loading=(async()=>{
    try{let pages=0;for(;;){const batch=await api(`/api/runs/${encodeURIComponent(id)}/events?after=${cache.cursor}&limit=1000`);if(!Array.isArray(batch))throw new Error('日志响应格式不正确。');appendEvents(id,batch);if(batch.length)cache.cursor=Math.max(cache.cursor,...batch.map(x=>Number(x.seq)||0));cache.hasMore=batch.length===1000;pages++;if(!cache.hasMore||pages>=20)break;}cache.loaded=true;}
    catch(error){if(id===state.selectedRunId)toast(error.message,true);}
    finally{cache.loading=null;if(id===state.selectedRunId)renderContent();}
  })();return cache.loading;
}
function groupsFor(run) {
  const steps=run?.steps||[];
  return groupNames.map((name,i)=>({name,steps:steps.filter(s=>groupIds[i].includes(s.id))})).filter(g=>g.steps.length);
}
function stepById(id) { return state.run?.steps?.find(s=>s.id===id); }
function currentStep() { return stepById(state.run?.currentStepId) || state.run?.steps?.find(s=>!['succeeded','skipped'].includes(s.status)) || state.run?.steps?.at(-1); }
function latestResult(step) { return step?.result || step?.attempts?.at(-1)?.result || null; }
function runIdFromLocation(value=location.href) {
  const url=new URL(value);
  const match=url.pathname.match(/^\/requirements\/([^/]+)\/?$/);
  if(match){try{return decodeURIComponent(match[1]);}catch{return '';}}
  return url.searchParams.get('run')||'';
}
function rememberSelection() {
  const url=new URL(location.href);url.pathname=state.selectedRunId?`/requirements/${encodeURIComponent(state.selectedRunId)}`:'/requirements';url.searchParams.delete('run');history.replaceState(null,'',url);
  try{localStorage.setItem('flow.selectedRun',state.selectedRunId);localStorage.setItem('flow.view',state.view);}catch{}
}
function replaceIfChanged(el,markup) { if(el.innerHTML!==markup)el.innerHTML=markup; }
function statusIcon(step) { const css={succeeded:'done',awaiting_input:'waiting'}[step.status]||step.status;const mark={succeeded:'check',skipped:'minus',running:'play',awaiting_input:'pause',paused:'pause',failed:'x',interrupted:'alert',canceled:'minus'}[step.status];return `<span class="fs-step-icon is-${escape(css)}">${mark?icon(mark):''}</span>`; }
function renderNav() {
  if(!state.run){$('#fs-groups').innerHTML='<p class="fs-nav-empty">创建需求后，流程将显示在这里。</p>';return;}
  const markup=groupsFor(state.run).map((group,index)=>{
    const settled=group.steps.filter(s=>['succeeded','skipped'].includes(s.status)).length,open=state.expanded.has(group.name);
    return `<section class="fs-group"><button type="button" class="fs-group-heading" data-group="${escape(group.name)}" aria-expanded="${open}" aria-controls="group-${index}">${icon('chevron')}<span>${group.name}</span><span class="fs-group-count">${settled}/${group.steps.length}</span></button><div id="group-${index}" ${open?'':'hidden'}>${group.steps.map(step=>`<button type="button" class="fs-step" data-step="${escape(step.id)}" ${step.id===state.selectedStepId?'aria-current="step"':''} aria-label="${escape(step.name)}，${stepLabels[step.status]||step.status}">${statusIcon(step)}<span class="fs-step-text">${escape(step.name)}</span>${step.status==='skipped'?'<span class="fs-step-status">跳过</span>':step.optional?'<span class="fs-step-status">按需</span>':''}</button>`).join('')}</div></section>`;
  }).join('');replaceIfChanged($('#fs-groups'),markup);
}
function controls() {
  const run=state.run;if(!run)return '';
  const busy=state.busy.has(run.id)||state.selecting,disabled=busy?'disabled':'';
  const action=(name,label,primary=false,ico='')=>`<button type="button" class="fs-button ${primary?'fs-primary':'fs-quiet'}" data-control="${name}" data-run-id="${escape(run.id)}" ${disabled}>${ico?icon(ico):''}${label}</button>`;
  if(run.archived)return action('unarchive','恢复到需求列表',true,'archive');
  let html='';
  if(run.status==='draft')html+=action('start','开始流程',true,'play');
  if(['running','queued'].includes(run.status))html+=action('pause',run.status==='queued'?'暂停排队':'暂停流程',false,'pause')+action('cancel','取消',false,'stop');
  if(['paused','interrupted'].includes(run.status))html+=action('resume','继续流程',true,'play');
  if(run.status==='failed')html+=action('retry','重试当前步骤',true,'retry');
  if(run.status==='awaiting_input')html+='<button type="button" class="fs-button fs-primary" data-action="back-current">处理当前步骤</button>';
  if(run.status==='canceled')html+='<button type="button" class="fs-button" data-action="duplicate">重新创建</button>';
  if(!['running','queued'].includes(run.status))html+=action('archive','归档',false,'archive');
  return html;
}
function renderHeader() {
  const run=state.run;$('#content-tabs').hidden=!run;$('#progress-line').hidden=!run;$('#fs-progress').hidden=!run;
  replaceIfChanged($('#run-actions'),controls());
  $('#history-count').textContent=String(state.runs.filter(r=>!r.archived).length);
  if(!run){$('#fs-title').textContent='让每个需求有序推进';$('#run-eyebrow').textContent='个人工作区';$('#run-meta').innerHTML='<span>创建需求，或从历史记录中继续。</span>';$('#sidebar-context').textContent='从需求到验证，保持有序。';return;}
  $('#fs-title').textContent=run.title;
  $('#run-eyebrow').textContent=`${run.workspaceMode==='bootstrap'?'正在定位项目':basename(run.workspacePath)} · ${textDate(run.createdAt,true)} 创建`;
  $('#sidebar-context').textContent=run.archived?'正在查看归档需求':'查看步骤与执行结果';
  const status=runLabels[run.status]||run.status;
  const attCount=Array.isArray(run.attachments)?run.attachments.length:0;
  $('#run-meta').innerHTML=`<span class="fs-state" data-state="${escape(run.status)}"><span class="fs-dot"></span>${escape(status)}</span>${run.archived?'<span>已归档</span>':''}${attCount?`<button type="button" class="fs-meta-pill" data-action="show-attachments">${icon('image')}${attCount} 个需求附件</button>`:''}${run.tapdUrl&&safeUrl(run.tapdUrl)?`<a href="${escape(safeUrl(run.tapdUrl))}" target="_blank" rel="noopener noreferrer">查看 TAPD ${icon('link')}</a>`:''}<span>${run.steps?.length||0} 个步骤</span>`;
  const groups=groupsFor(run),settled=run.steps.filter(s=>['succeeded','skipped'].includes(s.status)).length;
  $('#fs-progress-caption').textContent=run.status==='completed'?'全部步骤已完成':groups.find(g=>g.steps.some(s=>s.id===run.currentStepId))?.name||'准备开始';
  $('#fs-progress-label').textContent=`已处理 ${settled} / ${run.steps.length} 步`;
  $('#fs-progress').setAttribute('aria-valuemax',String(run.steps.length));$('#fs-progress').setAttribute('aria-valuenow',String(settled));$('#fs-progress').setAttribute('aria-valuetext',`${settled} 步已完成或跳过，共 ${run.steps.length} 步`);
  $('#fs-progress').style.gridTemplateColumns=groups.map(g=>`${g.steps.length}fr`).join(' ');
  $('#fs-progress').innerHTML=groups.map(g=>'<div class="fs-track-segment"><div class="fs-track-fill"></div></div>').join('');
  for(const [i,fill] of Array.from($('#fs-progress').querySelectorAll('.fs-track-fill')).entries())fill.style.width=`${groups[i].steps.filter(s=>['succeeded','skipped'].includes(s.status)).length/groups[i].steps.length*100}%`;
  $('#footer-context').textContent=`${run.sessionId?'会话已记录':'独立需求记录'} · ${textDate(run.updatedAt,true)} 更新`;
}
function eventRows(events, detailed=false) {
  return events.map(event=>{
    const detail=event.detail===undefined||event.detail===null?'':typeof event.detail==='string'?event.detail:JSON.stringify(event.detail,null,2);
    const label=eventLabels[event.type]|| (event.level==='error'?'错误':'记录');
    const content=`<div class="fs-logrow ${event.level==='error'?'is-error':''}"><time>${clock(event.time||event.createdAt)}</time><span class="fs-logtag">${escape(label)}</span><p>${escape(event.message || event.rawType || event.type)}</p></div>`;
    return detailed&&detail?`<details class="fs-event-detail" data-event-seq="${event.seq}" ${state.openEvents.has(event.seq)?'open':''}><summary>${content}</summary><pre class="fs-code">${escape(detail)}</pre></details>`:content;
  }).join('');
}
function contextMarkup(run) {
  const attachments=Array.isArray(run.attachments)?run.attachments:[];
  const attRow=attachments.length?`<dt>需求附件</dt><dd><div class="fs-ctx-atts">${attachments.map(a=>`<button type="button" class="fs-ctx-att" data-attachment="${escape(a.id)}" title="${escape(a.name)}（${formatBytes(a.size)}）"><img src="${attachmentUrl(run.id,a.id)}" alt="${escape(a.name)}" loading="lazy"><span>${escape(a.name)}</span></button>`).join('')}</div></dd>`:'';
  return `<details class="fs-context"><summary>工作上下文</summary><dl><dt>代码目录</dt><dd>${run.workspaceMode==='bootstrap'?'正在根据需求关联信息定位。':`<code>${escape(run.workspacePath)}</code>`}</dd>${run.sessionId?`<dt>会话</dt><dd><code>${escape(run.sessionId)}</code></dd>`:''}${run.description?`<dt>需求描述</dt><dd>${escape(run.description)}</dd>`:''}${attRow}${run.testUrl?`<dt>测试环境</dt><dd>${escape(run.testUrl)}</dd>`:''}${run.prodUrl?`<dt>正式环境</dt><dd>${escape(run.prodUrl)}</dd>`:''}</dl></details>`;
}
function checkpointKey(run) { const cp=run.checkpoint;return cp?`${run.id}:${cp.stepId}:${cp.digest||''}`:''; }
function checkpointMarkup(run) {
  const cp=run.checkpoint,approval=cp.kind==='approval',draft=state.checkpointDrafts.get(checkpointKey(run))||'';
  const preview=typeof cp.preview==='string'?cp.preview:cp.preview?JSON.stringify(cp.preview,null,2):'';
  return `<section class="fs-checkpoint" aria-label="${approval?'待确认内容':'待补充信息'}"><div class="fs-checkpoint-label">${icon(approval?'check':'alert')}<span>${approval?'需要你的确认':'需要补充信息'}</span></div>${cp.message?`<p class="fs-checkpoint-message">${escape(cp.message)}</p>`:''}${preview?`<div class="fs-checkpoint-preview fs-markdown">${markdown(preview)}</div>`:''}${Array.isArray(cp.questions)&&cp.questions.length?`<ul class="fs-questions">${cp.questions.map(question=>`<li>${escape(typeof question==='string'?question:question.prompt||question.question||JSON.stringify(question))}</li>`).join('')}</ul>`:''}<form id="checkpoint-form" data-run-id="${escape(run.id)}" data-key="${escape(checkpointKey(run))}" data-digest="${escape(cp.digest||'')}" data-kind="${approval?'approval':'input'}"><label class="fs-formfield" for="checkpoint-answer">${approval?'修改说明或补充意见':'补充信息'}${approval?' <span class="fs-optional">选填</span>':''}<textarea class="fs-input" rows="3" id="checkpoint-answer" name="answer" ${approval?'':'required'} maxlength="30000" placeholder="${approval?'如需修改，填写说明后选择「提交修改意见」。':'填写本步骤需要的信息，随后继续执行。'}">${escape(draft)}</textarea></label><div class="fs-sheet-actions">${approval?'<button type="button" class="fs-button" data-action="checkpoint-revise">提交修改意见</button>':''}<button type="submit" class="fs-button fs-primary" ${state.busy.has(run.id)?'disabled':''}>${approval?'确认以上内容并继续':'补充并继续'}</button></div></form></section>`;
}
function stepDetailMarkup(run, step) {
  if(!step)return '<div class="fs-empty"><h2>流程尚未准备完成</h2></div>';
  const result=latestResult(step),group=groupsFor(run).find(g=>g.steps.some(s=>s.id===step.id));
  let html=`<div class="fs-sectionmeta"><span>${escape(group?.name||'工作流')} / 第 ${run.steps.findIndex(s=>s.id===step.id)+1} 步</span><span>${stepLabels[step.status]||escape(step.status)}${step.optional?' · 按需':''}</span></div><h2>${escape(step.name)}</h2><p class="fs-detail-intro">${escape(step.description||stepDescriptions[step.id]||'')}</p>`;
  const cp=run.checkpoint;
  if(cp&&cp.stepId===step.id&&run.status==='awaiting_input')html+=checkpointMarkup(run);
  else if(result){
    html+=`<div class="fs-result-summary"><h3>${escape(result.summary || step.summary || stepLabels[step.status])}</h3>${result.details?`<div class="fs-markdown">${markdown(result.details)}</div>`:''}</div>`;
  }else{
    const message={pending:'前序步骤完成后开始。',running:'正在处理本步骤，执行记录会持续更新。',skipped:'本次需求范围未启用此步骤，已保留跳过记录。',paused:'本步骤已暂停，进度与日志已保留。',interrupted:'上次执行中断，恢复后会先核对已有结果。',canceled:'本次执行已取消，已有记录仍可查看。',awaiting_input:'等待补充本步骤所需的信息。',failed:'本步骤执行失败，请查看日志与错误信息。'}[step.status]||'本步骤的执行结果会保留在这里。';
    html+=`<div class="fs-test-block"><div class="fs-test-title">${icon(step.status==='running'?'play':step.status==='failed'?'alert':step.status==='skipped'?'minus':'clock')}<span>${escape(stepLabels[step.status]||step.status)}</span></div><p>${message}</p></div>`;
  }
  const attempt=step.attempts?.at(-1),error=attempt?.error||step.error;
  if(error)html+=`<div class="fs-inline-error" role="alert">${escape(typeof error==='string'?error:JSON.stringify(error))}</div>`;
  if(result?.evidence?.length)html+=`<div class="fs-evidence"><h3>验证依据</h3>${result.evidence.map(item=>{const url=safeUrl(item.value);return `<dl><dt>${escape(item.label)}</dt><dd>${url?`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(item.value)} ${icon('link')}</a>`:escape(item.value)}</dd></dl>`;}).join('')}</div>`;
  if(step.attempts?.length)html+=`<details class="fs-context"><summary>执行记录 · ${step.attempts.length} 次</summary>${step.attempts.map((a,i)=>`<div class="fs-attempt"><strong>第 ${a.number||i+1} 次执行</strong><span>${textDate(a.startedAt,true)}${a.endedAt?' — '+textDate(a.endedAt,true):''}</span><span>${stepLabels[a.status]||runLabels[a.status]||escape(a.status||'已记录')}</span></div>`).join('')}</details>`;
  if(step.id!==run.currentStepId)html+='<div class="fs-actionbar"><span class="fs-actionhint">正在查看此步骤的独立记录。</span><button class="fs-button" type="button" data-action="back-current">返回当前步骤</button></div>';
  html+=contextMarkup(run);return html;
}
function renderContent(force=false) {
  const run=state.run,panel=$('#fs-panel');
  for(const tab of root.querySelectorAll('[data-tab]'))tab.setAttribute('aria-selected',String(tab.dataset.tab===state.view));
  panel.setAttribute('aria-labelledby','fs-tab-'+state.view);
  if(!run){panel.innerHTML=`<div class="fs-empty"><div class="fs-empty-mark" aria-hidden="true"><img class="dora-bell-img" src="/doraemon-bell.svg" alt=""></div><h2>开始一个需求</h2><p>提供 TAPD 链接或一段描述，后续交给工作流继续。</p><button type="button" class="fs-button fs-primary" data-action="new">新建需求</button><button type="button" class="fs-button fs-quiet" data-action="history">查看需求管理</button></div>`;$('#recent-section').hidden=true;return;}
  const events=visibleEvents(run.id),artifacts=run.artifacts||[],attachments=Array.isArray(run.attachments)?run.attachments:[],step=stepById(state.selectedStepId)||currentStep();
  $('#log-count').textContent=String(events.length);$('#artifact-count').textContent=String(attachments.length+artifacts.length);
  const active=document.activeElement,typing=active&&panel.contains(active)&&active.matches('textarea,input');
  if(typing&&!force){inputDeferred=true;return;}inputDeferred=false;
  let html='';
  if(state.view==='flow')html=stepDetailMarkup(run,step);
  if(state.view==='logs'){
    const list=state.logScope==='step'?events.filter(e=>e.stepId===state.selectedStepId||e.step===state.selectedStepId):events;
    const slice=list.slice(-state.visibleLogs),cache=cacheFor(run.id);
    html=`<div class="fs-log-tools"><h2>执行日志</h2><div class="fs-segment" role="group" aria-label="日志范围"><button type="button" data-log-scope="all" aria-pressed="${state.logScope==='all'}">全部步骤</button><button type="button" data-log-scope="step" aria-pressed="${state.logScope==='step'}">当前步骤</button></div></div><p class="fs-detail-intro">${state.logScope==='step'?'当前选择：'+escape(step?.name||''):'本次需求的执行记录。'}${cache.loading?' 正在补齐历史日志…':''}</p>${cache.hasMore?'<button type="button" class="fs-button fs-load-more" data-action="load-logs">继续加载历史日志</button>':''}${list.length>slice.length?`<button type="button" class="fs-textbutton fs-load-more" data-action="older-logs">显示较早记录（还有 ${list.length-slice.length} 条）</button>`:''}<div class="fs-loglist">${slice.length?eventRows(slice,true):'<p class="fs-log-empty">暂无执行日志，开始流程后将在这里记录。</p>'}</div>`;
  }
  if(state.view==='artifacts'){
    const attSection=attachments.length?`<div class="fs-att-section"><div class="fs-sectionmeta"><span>需求附件（已持久化 · 可追溯）</span><span>${attachments.length} 张图片</span></div><div class="fs-att-grid">${attachments.map(a=>`<button type="button" class="fs-att-card" data-attachment="${escape(a.id)}"><div class="fs-att-preview"><img src="${attachmentUrl(run.id,a.id)}" alt="${escape(a.name)}" loading="lazy"></div><div class="fs-att-info"><strong>${escape(a.name)}</strong><small>${formatBytes(a.size)} · ${textDate(a.uploadedAt,true)}</small><small class="fs-att-hash">SHA-256 ${escape(String(a.sha256||'').slice(0,12))}</small></div></button>`).join('')}</div></div>`:'';
    const artSection=`<div class="fs-sectionmeta"><span>执行产出</span><span>${artifacts.length} 份文件</span></div>${artifacts.length?artifacts.map(a=>`<button type="button" class="fs-artifact" data-artifact="${escape(a.id)}">${icon('file')}<span><strong>${escape(a.name)}</strong><small>${escape(stepById(a.stepId)?.name||'执行产出')} · ${textDate(a.createdAt,true)}</small></span>${icon('chevron')}</button>`).join(''):(!attachments.length?'<div class="fs-test-block"><p>还没有需求附件或产出文件。上传图片或完成相关步骤后会显示在这里。</p></div>':'<p class="fs-log-empty">暂无步骤产出文件。</p>')}`;
    html=`<h2>附件与产出</h2><p class="fs-detail-intro">需求上传的图片附件与步骤执行产出集中保留，支持预览、校验指纹追溯与原图下载。</p>${attSection}${artSection}`;
  }
  replaceIfChanged(panel,html);
  $('#recent-section').hidden=state.view!=='flow';$('#recent-logs').innerHTML=events.length?eventRows(events.slice(-3)):'<p class="fs-log-empty">开始流程后，最近记录会显示在这里。</p>';
  scheduleLens();
}
function render() { renderNav();renderHeader();renderContent();hydrateIcons();scheduleLens(); }
async function selectRun(id,{preserveStep=false}={}) {
  const version=++state.selectVersion;state.selectedRunId=id;state.contentKey='';state.openEvents.clear();state.visibleLogs=200;state.selecting=true;renderHeader();
  try{
    const run=await api(`/api/runs/${encodeURIComponent(id)}`);if(version!==state.selectVersion)return;
    state.run=run;state.selecting=false;state.followCurrent=!preserveStep;
    const remembered=state.selectedStepId;
    if(!preserveStep||!run.steps?.some(s=>s.id===remembered))state.selectedStepId=currentStep()?.id||run.steps?.[0]?.id||'';
    state.expanded=new Set(groupsFor(run).filter(g=>g.steps.some(s=>s.id===state.selectedStepId)).map(g=>g.name));
    if(!state.expanded.size&&groupsFor(run)[0])state.expanded.add(groupsFor(run)[0].name);
    rememberSelection();render();catchUpLogs(id);
  }catch(error){if(version!==state.selectVersion)return;state.selecting=false;toast(error.message,true);if(error.status===404){state.run=null;state.selectedRunId='';location.replace('/requirements');return;}else{state.selectedRunId=state.run?.id||'';renderHeader();}}
}
async function refreshSelected() {
  const id=state.selectedRunId;if(!id)return;
  try{const run=await api(`/api/runs/${encodeURIComponent(id)}`);if(id!==state.selectedRunId)return;state.run=run;if(state.followCurrent||!stepById(state.selectedStepId)){state.selectedStepId=currentStep()?.id||'';const group=groupsFor(run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);}render();}
  catch(error){toast(error.message,true);}
}
async function refreshRunList() { try{const list=await api('/api/runs');state.runs=Array.isArray(list)?list:[];$('#history-count').textContent=String(state.runs.filter(r=>!r.archived).length);}catch(error){toast(error.message,true);} }
function scheduleRefresh() {
  refreshPending=true;if(refreshTimer)return;refreshTimer=setTimeout(async()=>{refreshTimer=null;if(!refreshPending)return;refreshPending=false;await Promise.allSettled([refreshSelected(),refreshRunList()]);},220);
}
function connectEvents() {
  source?.close();source=new EventSource('/api/events');
  source.addEventListener('open',()=>setConnection(true));
  source.addEventListener('error',()=>setConnection(false));
  source.addEventListener('workflow',event=>{
    try{const data=JSON.parse(event.data);if(data.runId&&Number.isFinite(Number(data.seq)))appendEvents(data.runId,[data]);if(data.runId===state.selectedRunId){if(data.type!=='run.updated')renderContent();}scheduleRefresh();}catch{toast('收到无法读取的执行事件，正在重新同步。',true);scheduleRefresh();}
  });
  source.addEventListener('ready',async()=>{setConnection(true);try{await loadCapabilities();}catch(error){toast(error.message,true);}refreshRunList();refreshSelected();if(state.selectedRunId)catchUpLogs(state.selectedRunId);});
}
async function control(action,extra={},runId=state.run?.id) {
  const id=runId;if(!id||state.busy.has(id))return;state.busy.add(id);renderHeader();
  try{const run=await api(`/api/runs/${encodeURIComponent(id)}/control`,{method:'POST',body:{action,...extra}});if(state.selectedRunId===id){state.run=run;if(['start','resume','retry','answer','approve'].includes(action)){state.followCurrent=true;state.selectedStepId=currentStep()?.id||state.selectedStepId;const group=groupsFor(run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);}}if(action==='archive')toast('需求已归档，可在历史记录中恢复。');if(action==='unarchive')toast('已恢复到需求列表。');await refreshRunList();}
  catch(error){toast(error.message,true);}
  finally{state.busy.delete(id);render();}
}
function openDialog(id) { const dialog=$('#'+id);if(!dialog.open)dialog.showModal(); }
function renderTools() {
  const cap=state.capabilities;if(!cap){$('#tools-content').innerHTML='<p class="fs-detail-intro">尚未取得执行环境信息。</p>';return;}
  const mcp=Array.isArray(cap.mcp)?cap.mcp:[],skills=Array.isArray(cap.skills)?cap.skills:[];
  const provider=cap.provider||(cap.mode==='api'?'API Key':'Agent CLI');
  $('#tools-content').innerHTML=`<div class="fs-tool-overview"><div><strong>${escape(provider)}</strong><span>${escape(cap.version||'待配置')}</span></div><span class="fs-tool-status ${cap.authenticated?'is-ready':''}">${cap.authenticated?'已就绪':'待配置'}</span></div>${cap.warnings?.length?`<div class="fs-tools-notes">${cap.warnings.map(v=>`<p>${escape(v)}</p>`).join('')}</div>`:''}<h3 class="fs-tools-heading">MCP 插件 <span>${mcp.length}</span></h3><p class="fs-field-hint">独立可插拔工具，未配置也不影响使用 Agent CLI / API Key 驱动工作流。</p><div class="fs-tool-list">${mcp.length?mcp.map(m=>`<div><span>${escape(m.name)}</span><span class="fs-tag">${m.source==='platform'?'独立配置 · ':''}${m.enabled?'已启用':'未启用'}</span></div>`).join(''):'<p class="fs-muted">暂无 MCP 插件。</p>'}</div><details class="fs-tools-skills"><summary>Skill 插件 <span>${skills.length}</span></summary><div class="fs-tool-list">${skills.length?skills.map(s=>`<details><summary>${escape(s.name||s.id)}${s.source==='platform'?'（独立配置）':''}</summary>${s.description?`<p>${escape(s.description)}</p>`:''}${s.path?`<code>${escape(s.path)}</code>`:''}</details>`).join(''):'<p class="fs-muted">暂无 Skill 插件。</p>'}</div></details>`;
}
async function loadCapabilities(force=false) { const data=await api('/api/bootstrap'+(force?'?refresh=1':''));state.token=data.token;state.capabilities=data.capabilities;state.defaults=data.defaults||{};state.template=data.template;state.runs=Array.isArray(data.runs)?data.runs:[];renderTools();renderHeader(); }
async function openArtifact(id) {
  const runId=state.run?.id;if(!runId)return;const key=`${runId}:${id}`;
  $('#artifact-title').textContent='正在读取文件';$('#artifact-meta').textContent='';$('#artifact-content').textContent='';openDialog('artifact-dialog');
  try{let data=artifactCache.get(key);if(!data){data=await api(`/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(id)}`);artifactCache.set(key,data);}if(state.selectedRunId!==runId)return;
    const meta=data.metadata||state.run.artifacts.find(a=>a.id===id)||{};$('#artifact-title').textContent=meta.name||'产出文件';$('#artifact-meta').textContent=`${stepById(meta.stepId)?.name||'执行产出'} · ${textDate(meta.createdAt,true)}`;
    const content=String(data.content??'');$('#artifact-content').innerHTML=meta.mediaType==='text/markdown'?`<div class="fs-markdown">${markdown(content)}</div>`:`<pre class="fs-code">${escape(content)}</pre>`;
  }catch(error){$('#artifact-content').innerHTML=`<p class="fs-inline-error">${escape(error.message)}</p>`;}
}
function openAttachment(id) {
  const run=state.run,att=run?.attachments?.find(item=>item.id===id);
  if(!run||!att)return;
  $('#artifact-title').textContent=att.name||'需求附件';
  $('#artifact-meta').textContent=`${att.source==='intake'?'新建需求上传':att.source||'需求附件'} · ${formatBytes(att.size)} · ${textDate(att.uploadedAt,true)}`;
  $('#artifact-content').innerHTML=`<div class="fs-att-modal-stage"><img src="${attachmentUrl(run.id,att.id)}" alt="${escape(att.name)}"></div><dl class="fs-att-trace"><div><dt>附件 ID</dt><dd><code>${escape(att.id)}</code></dd></div><div><dt>文件类型</dt><dd>${escape(att.mediaType)}</dd></div><div><dt>上传时间</dt><dd>${escape(textDate(att.uploadedAt,true))}</dd></div><div><dt>SHA-256</dt><dd><code>${escape(att.sha256||'—')}</code></dd></div></dl><div class="fs-sheet-actions"><a class="fs-button fs-primary" href="${attachmentUrl(run.id,att.id,true)}" download="${escape(att.name||'attachment')}">下载原图</a></div>`;
  openDialog('artifact-dialog');
}
root.addEventListener('click',async event=>{
  const button=event.target.closest('button');if(!button||button.disabled)return;
  if(button.dataset.close){$('#'+button.dataset.close).close();return;}
  if(button.dataset.group){const name=button.dataset.group;state.expanded.has(name)?state.expanded.delete(name):state.expanded.add(name);renderNav();return;}
  if(button.dataset.step){state.selectedStepId=button.dataset.step;state.followCurrent=state.selectedStepId===state.run?.currentStepId;state.visibleLogs=200;renderNav();renderContent(true);return;}
  if(button.dataset.tab){state.view=button.dataset.tab;state.visibleLogs=200;rememberSelection();renderContent(true);return;}
  if(button.dataset.logScope){state.logScope=button.dataset.logScope;state.visibleLogs=200;renderContent(true);return;}
  if(button.dataset.control){await control(button.dataset.control,{},button.dataset.runId);return;}
  if(button.dataset.artifact){await openArtifact(button.dataset.artifact);return;}
  if(button.dataset.attachment){openAttachment(button.dataset.attachment);return;}
  switch(button.dataset.action){
    case 'show-attachments':state.view='artifacts';rememberSelection();renderContent(true);break;
    case 'new':location.assign('/');break;
    case 'duplicate':try{sessionStorage.setItem('flow.intakeDraft',state.run?.input||state.run?.tapdUrl||state.run?.description||'');}catch{}location.assign('/');break;
    case 'history':location.assign('/requirements');break;
    case 'capabilities':renderTools();openDialog('tools-dialog');break;
    case 'refresh-capabilities':button.disabled=true;try{await loadCapabilities(true);toast('工具状态已更新。');}catch(error){toast(error.message,true);}finally{button.disabled=false;}break;
    case 'all-logs':state.view='logs';state.logScope='all';rememberSelection();renderContent(true);break;
    case 'back-current':state.view='flow';state.followCurrent=true;state.selectedStepId=currentStep()?.id||state.selectedStepId;{const group=groupsFor(state.run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);}rememberSelection();render();break;
    case 'toggle-steps':{const open=$('.fs-sidebar').classList.toggle('is-open');button.setAttribute('aria-expanded',String(open));button.textContent=open?'收起步骤':'查看步骤';break;}
    case 'older-logs':state.visibleLogs+=200;renderContent(true);break;
    case 'load-logs':catchUpLogs(state.selectedRunId);break;
    case 'checkpoint-revise':{const form=button.closest('#checkpoint-form'),runId=form?.dataset.runId,text=form?.elements.answer.value.trim();if(!runId)return;if(!text){toast('请填写需要修改的内容。');form.elements.answer.focus();return;}await control('answer',{text,digest:form.dataset.digest},runId);break;}
  }
});
root.addEventListener('submit',async event=>{
  if(event.target.id!=='checkpoint-form')return;event.preventDefault();const form=event.target,runId=form.dataset.runId,text=form.elements.answer.value.trim();if(!runId||(form.dataset.kind!=='approval'&&!text))return;
  await control(form.dataset.kind==='approval'?'approve':'answer',{text,digest:form.dataset.digest},runId);
});
root.addEventListener('input',event=>{if(event.target.id==='checkpoint-answer'){const form=event.target.closest('form');state.checkpointDrafts.set(form.dataset.key,event.target.value);}});
root.addEventListener('focusout',event=>{if(inputDeferred&&event.target.closest('#fs-panel'))setTimeout(()=>{if(!$('#fs-panel').contains(document.activeElement))renderContent();},0);});
root.addEventListener('toggle',event=>{const el=event.target;if(el.matches('details[data-event-seq]')){const seq=Number(el.dataset.eventSeq);el.open?state.openEvents.add(seq):state.openEvents.delete(seq);}},true);
root.addEventListener('keydown',event=>{
  if(event.target.matches('[data-tab]')&&['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();const tabs=Array.from(root.querySelectorAll('[data-tab]'));let index=tabs.indexOf(event.target);index=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;tabs[index].click();tabs[index].focus();}
});
for(const dialog of root.querySelectorAll('dialog'))dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();}});
window.addEventListener('popstate',()=>{const id=runIdFromLocation();if(id&&id!==state.selectedRunId)selectRun(id);});
window.addEventListener('pagehide',()=>source?.close());
window.addEventListener('pageshow',event=>{if(event.persisted&&state.ready)connectEvents();});

// One quiet, interruptible spring for the segmented selection indicator.
const lens=$('.fs-liquid-selector'),tabs=$('#content-tabs'),reduced=matchMedia('(prefers-reduced-motion: reduce)');
const lensState={x:4,y:4,w:80,h:33,tx:4,ty:4,tw:80,th:33,vx:0,vy:0,vw:0,vh:0,ready:false};
let lensFrame=0,lensMeasure=0,lensTime=0;
function paintLens(){const stretch=reduced.matches?0:Math.min(Math.abs(lensState.vx)/6500,.018);lens.style.transform=`translate3d(${lensState.x}px,${lensState.y}px,0) scale(${lensState.w/lensState.tw*(1+stretch)},${lensState.h/lensState.th/(1+stretch*.5)})`;}
function animateLens(time){const dt=lensTime?Math.min((time-lensTime)/1000,.025):1/60;lensTime=time;let moving=false;for(const [key,velocity,target] of [['x','vx','tx'],['y','vy','ty'],['w','vw','tw'],['h','vh','th']]){lensState[velocity]+=(490*(lensState[target]-lensState[key])-44.5*lensState[velocity])*dt;lensState[key]+=lensState[velocity]*dt;if(Math.abs(lensState[target]-lensState[key])<.02&&Math.abs(lensState[velocity])<.05){lensState[key]=lensState[target];lensState[velocity]=0;}else moving=true;}paintLens();lensFrame=moving?requestAnimationFrame(animateLens):0;}
function measureLens(){lensMeasure=0;const active=tabs.querySelector('[aria-selected="true"]');if(tabs.hidden||!active)return;const a=active.getBoundingClientRect(),b=tabs.getBoundingClientRect();if(a.width<1)return;Object.assign(lensState,{tx:a.left-b.left-tabs.clientLeft,ty:a.top-b.top-tabs.clientTop,tw:a.width,th:a.height});lens.style.width=`${a.width}px`;lens.style.height=`${a.height}px`;if(!lensState.ready||reduced.matches){Object.assign(lensState,{x:lensState.tx,y:lensState.ty,w:a.width,h:a.height,vx:0,vy:0,vw:0,vh:0,ready:true});paintLens();}else if(!lensFrame){lensTime=0;lensFrame=requestAnimationFrame(animateLens);}}
function scheduleLens(){if(!lensMeasure)lensMeasure=requestAnimationFrame(measureLens);}
new ResizeObserver(scheduleLens).observe(tabs);
reduced.addEventListener('change',scheduleLens);

hydrateIcons();
try{
  const data=await api('/api/bootstrap');state.token=data.token;state.capabilities=data.capabilities;state.defaults=data.defaults||{};state.template=data.template;state.runs=Array.isArray(data.runs)?data.runs:[];state.ready=true;
  let savedId='';try{savedId=localStorage.getItem('flow.selectedRun')||'';const view=localStorage.getItem('flow.view');if(['flow','logs','artifacts'].includes(view))state.view=view;}catch{}
  const selected=runIdFromLocation()||savedId||state.runs[0]?.id;
  if(selected)await selectRun(selected);else render();connectEvents();
}catch(error){setConnection(false);toast(error.message,true);$('#fs-panel').innerHTML=`<div class="fs-empty"><div class="fs-empty-mark">${icon('alert')}</div><h2>暂时无法连接</h2><p>${escape(error.message)}</p><button class="fs-button fs-primary" type="button" data-action="reload">重新连接</button></div>`;root.addEventListener('click',event=>{if(event.target.closest('[data-action="reload"]'))location.reload();});}
