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
  skip:'<path d="M5 5l8 7-8 7V5Z"/><path d="M18 5v14"/>',
};
function icon(name) { return `<span class="fs-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name] || iconPaths.file}</svg></span>`; }
function hydrateIcons() { for (const el of root.querySelectorAll('[data-icon]:not([data-icon-ready])')) { el.innerHTML = icon(el.dataset.icon); el.dataset.iconReady = 'true'; } }
const runLabels = { draft:'待开始', queued:'排队中', running:'正在执行', awaiting_input:'等待处理', paused:'已暂停', failed:'执行失败', interrupted:'执行中断', completed:'已完成', canceled:'已取消' };
const stepLabels = { pending:'待开始', running:'进行中', succeeded:'已完成', skipped:'已跳过', awaiting_input:'等待处理', paused:'已暂停', failed:'执行失败', interrupted:'执行中断', canceled:'已取消' };
const groupNames = ['需求准备','开发与评审','发布准备','环境验证','交付收尾'];
const groupIds = [ ['plan','create','clarify','branch'], ['develop','test-config','local-review','push'], ['mr','remote-review','ci','changelog'], ['test-writeback','prod-config','prod-writeback'], ['tapd','mergeback'] ];
const stepDescriptions = {
  plan:'在创建需求前确认本次工作流要执行的步骤，系统会自动记住你的选择习惯。', create:'根据需求描述创建并核对 TAPD 需求。', clarify:'梳理需求背景、功能边界、依赖与验收标准；存在不明确处时提出问题清单，与用户确认后再继续。', branch:'核对工作目录与代码基线，准备需求开发分支。', develop:'按已确认的验收标准完成开发。', 'test-config':'按需求调整测试环境配置，并核对实际状态。', 'local-review':'使用 agy-review 检查代码与交互，完成修复和复测。', push:'核对本次变更，提交并推送开发分支。', mr:'创建或更新到发布分支的合并请求。', 'remote-review':'读取远端评审意见，修复后重新检查。', ci:'同步最终提交的 CI 状态、失败原因与检查链接，结果同步后暂停，由你决定后续操作。', changelog:'准备完整的蓝绿变更内容，确认后填写。', 'test-writeback':'在测试环境验证后点击按钮确认情况，自动更新蓝绿工具对应数据。', 'prod-config':'核对并调整正式环境配置。', 'prod-writeback':'在正式环境验证后点击按钮确认情况，自动更新蓝绿工具对应数据。', tapd:'更新需求状态，关联实际交付证据。', mergeback:'按仓库策略通过合并请求将 release 合回主干。',
};
const eventLabels = { agent:'回复', tool:'工具', command:'命令', stderr:'输出', usage:'用量', system:'流程', 'development.returned':'流程', 'run.updated':'状态', 'attachment.added':'附件', error:'错误' };
const LOG_TYPE_FILTERS = ['all', '记录', '流程', '回复', '命令'];
const state = {
  token:'', capabilities:null, defaults:{}, template:null, runs:[], run:null,
  selectedRunId:'', selectedStepId:'', view:'flow', expanded:new Set(),
  logScope:'step', logType:'all', visibleLogs:200, caches:new Map(), busy:new Set(),
  contentKey:'', checkpointDrafts:new Map(), planDrafts:new Map(), reworkDrafts:new Map(), openEvents:new Set(),
  selectVersion:0, connected:false, ready:false, followCurrent:true, selecting:false,
};
let source, refreshTimer, toastTimer, refreshPending=false, inputDeferred=false;
const artifactCache = new Map();
function textDate(value, includeTime=false) { const d = new Date(value); if (!value || Number.isNaN(d.getTime())) return '—'; return new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', ...(includeTime ? {hour:'2-digit',minute:'2-digit',hour12:false} : {})}).format(d); }
function clock(value) { const d=new Date(value); return !value||Number.isNaN(d.getTime())?'—':new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(d); }
function basename(path) { return String(path || '').replace(/[\\/]+$/,'').split(/[\\/]/).pop() || '本机目录'; }
function safeUrl(value) { try { const url=new URL(String(value)); return ['http:','https:'].includes(url.protocol)?url.href:''; } catch { return ''; } }
function stepDisplayName(step) { return step?.id==='clarify'?'需求澄清':step?.id==='ci'?'CI 检查结果':(step?.name||''); }
function eventCategoryLabel(event) { return eventLabels[event.type] || (event.level==='error'?'错误':'记录'); }
function linkifyText(value) {
  const raw=String(value??'');
  const direct=safeUrl(raw.trim());
  if(direct)return `<a href="${escape(direct)}" target="_blank" rel="noopener noreferrer">${escape(direct)} ${icon('link')}</a>`;
  return escape(raw).replace(/https?:\/\/[^\s<>"'）】》〉，,；;]+/gi,match=>{
    const href=safeUrl(match.replace(/&amp;/g,'&'));
    return href?`<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${match} ${icon('link')}</a>`:match;
  });
}
function streamStatusMarkup(run) {
  if(!run)return '';
  if(run.status==='running')return '<span class="fs-stream-pill is-live"><span class="fs-stream-dot"></span><span>模型输出中</span><span class="fs-typing-dots" aria-hidden="true"><span></span><span></span><span></span></span></span>';
  if(run.status==='queued')return '<span class="fs-stream-pill is-queued"><span class="fs-stream-dot"></span><span>排队等待输出</span></span>';
  if(run.status==='awaiting_input')return '<span class="fs-stream-pill is-waiting"><span class="fs-stream-dot"></span><span>等待用户回复</span></span>';
  return '';
}
function formatBytes(bytes) { const n=Number(bytes)||0; return n>=1024*1024?`${(n/(1024*1024)).toFixed(2)} MB`:n>=1024?`${Math.round(n/1024)} KB`:`${n} B`; }
function formatTokens(count) {
  const n=Math.max(0,Math.round(Number(count)||0));
  if(n>=1_000_000)return `${(n/1_000_000).toFixed(2)}M`;
  if(n>=10_000)return `${(n/1_000).toFixed(1)}K`;
  return n.toLocaleString('en-US');
}
function summarizeTokens(list) {
  const totals={input:0,cached:0,output:0,reasoning:0,total:0,turns:0};
  for(const event of list||[]){
    if(event?.type!=='usage'||!event.detail||typeof event.detail!=='object')continue;
    const d=event.detail;
    const input=Number(d.input_tokens ?? d.prompt_tokens ?? 0)||0;
    const cached=Number(d.cached_input_tokens ?? d.prompt_tokens_details?.cached_tokens ?? 0)||0;
    const output=Number(d.output_tokens ?? d.completion_tokens ?? 0)||0;
    const reasoning=Number(d.reasoning_output_tokens ?? d.completion_tokens_details?.reasoning_tokens ?? 0)||0;
    const total=Number(d.total_tokens ?? (input+output))||0;
    totals.input+=input;totals.cached+=cached;totals.output+=output;totals.reasoning+=reasoning;totals.total+=total;totals.turns+=1;
  }
  return totals;
}
function tokenStatsMarkup(list, scopeLabel) {
  const stats=summarizeTokens(list);
  const cacheRate=stats.input>0?Math.round((stats.cached/stats.input)*100):0;
  const cells=[
    { label:'总 Token', value:stats.turns?formatTokens(stats.total):'—', exact:stats.total },
    { label:'输入', value:stats.turns?formatTokens(stats.input):'—', exact:stats.input },
    { label:'缓存命中', value:stats.turns?(stats.cached?`${formatTokens(stats.cached)} (${cacheRate}%)`:'0'):'—', exact:stats.cached },
    { label:'输出', value:stats.turns?formatTokens(stats.output):'—', exact:stats.output },
    ...(stats.reasoning>0?[{ label:'推理', value:formatTokens(stats.reasoning), exact:stats.reasoning }]:[]),
  ];
  return `<div class="fs-token-stats" aria-label="Token 统计"><div class="fs-token-head"><span class="fs-token-title">Token 用量（${escape(scopeLabel)}）</span><span class="fs-token-turns">${stats.turns?`共 ${stats.turns} 轮调用`:'等待本轮完成统计'}</span></div><div class="fs-token-grid">${cells.map(c=>`<div class="fs-token-cell" title="${c.exact.toLocaleString('en-US')} tokens"><span>${escape(c.label)}</span><strong>${escape(c.value)}</strong></div>`).join('')}</div></div>`;
}
function attachmentUrl(runId, id, download=false) { return `/api/runs/${encodeURIComponent(String(runId))}/attachments/${encodeURIComponent(String(id))}${download?'?download=1':''}`; }
function isImageAttachment(attachment) { return /^image\/(png|jpeg|gif|webp)$/.test(attachment?.mediaType||''); }
function attachmentPreview(runId, attachment) { return isImageAttachment(attachment)?`<img src="${attachmentUrl(runId,attachment.id)}" alt="${escape(attachment.name)}" loading="lazy">`:`<span class="fs-file-preview">${icon('file')}</span>`; }
function inlineText(value) {
  return escape(value).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_,label,url) => { const href=safeUrl(url.replace(/&amp;/g,'&')); return href?`<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`:label; }).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
}
function markdown(value) {
  const lines=String(value || '').split('\n'), blocks=[]; let fence=false,code=[],list=[],listTag='';
  const flushList=()=>{if(list.length){const tag=listTag||'ul';blocks.push(`<${tag}>${list.map(v=>`<li>${inlineText(v)}</li>`).join('')}</${tag}>`);list=[];listTag='';}};
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(/^\s*```/.test(line)){flushList();if(fence){blocks.push(`<pre class="fs-code">${escape(code.join('\n'))}</pre>`);code=[];}fence=!fence;continue;}
    if(fence){code.push(line);continue;}
    if(/^\s*\|/.test(line) && i+1<lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i+1])){
      flushList();const rows=[line];i++;while(i+1<lines.length&&/^\s*\|/.test(lines[i+1]))rows.push(lines[++i]);
      const cells=row=>row.trim().replace(/^\||\|$/g,'').split('|').map(x=>x.trim());
      blocks.push(`<div class="fs-markdown-table"><table><thead><tr>${cells(rows[0]).map(c=>`<th>${inlineText(c)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1).map(row=>`<tr>${cells(row).map(c=>`<td>${inlineText(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);continue;
    }
    const ordered=line.match(/^\s*\d+[.)]\s+(.+)/);
    const unordered=line.match(/^\s*[-*]\s+(.+)/);
    if(ordered||unordered){
      const nextTag=ordered?'ol':'ul';
      if(listTag&&listTag!==nextTag)flushList();
      listTag=nextTag;list.push((ordered||unordered)[1]);continue;
    }
    flushList();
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
  return groupNames.map((name,i)=>({name,steps:groupIds[i].map(id=>steps.find(s=>s.id===id)).filter(Boolean)})).filter(g=>g.steps.length);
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
function stepIdFromLocation(value=location.href) {
  try { return new URL(value).searchParams.get('step')||''; } catch { return ''; }
}
function rememberSelection() {
  const url=new URL(location.href);
  url.pathname=state.selectedRunId?`/requirements/${encodeURIComponent(state.selectedRunId)}`:'/requirements';
  url.searchParams.delete('run');
  if(state.selectedRunId&&state.selectedStepId)url.searchParams.set('step',state.selectedStepId);
  else url.searchParams.delete('step');
  history.replaceState(null,'',url);
  try{localStorage.setItem('flow.selectedRun',state.selectedRunId);localStorage.setItem('flow.view',state.view);}catch{}
}
function replaceIfChanged(el,markup) { if(el.innerHTML!==markup)el.innerHTML=markup; }
function statusIcon(step) { const css={succeeded:'done',awaiting_input:'waiting'}[step.status]||step.status;const mark={succeeded:'check',skipped:'minus',running:'play',awaiting_input:'pause',paused:'pause',failed:'x',interrupted:'alert',canceled:'minus'}[step.status];return `<span class="fs-step-icon is-${escape(css)}">${mark?icon(mark):''}</span>`; }
function renderNav() {
  if(!state.run){$('#fs-groups').innerHTML='<p class="fs-nav-empty">创建需求后，流程将显示在这里。</p>';return;}
  const markup=groupsFor(state.run).map((group,index)=>{
    const settled=group.steps.filter(s=>['succeeded','skipped'].includes(s.status)).length,open=state.expanded.has(group.name);
    return `<section class="fs-group"><button type="button" class="fs-group-heading" data-group="${escape(group.name)}" aria-expanded="${open}" aria-controls="group-${index}">${icon('chevron')}<span>${group.name}</span><span class="fs-group-count">${settled}/${group.steps.length}</span></button><div id="group-${index}" ${open?'':'hidden'}>${group.steps.map(step=>{const label=stepDisplayName(step);return `<button type="button" class="fs-step" data-step="${escape(step.id)}" ${step.id===state.selectedStepId?'aria-current="step"':''} aria-label="${escape(label)}，${stepLabels[step.status]||step.status}">${statusIcon(step)}<span class="fs-step-text">${escape(label)}</span>${step.status==='skipped'?'<span class="fs-step-status">跳过</span>':step.optional?'<span class="fs-step-status">按需</span>':''}</button>`;}).join('')}</div></section>`;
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
  if(run.status==='canceled')html+='<button type="button" class="fs-button" data-action="duplicate">重新创建</button>';
  if(!['running','queued'].includes(run.status))html+=action('archive','归档',false,'archive');
  return html;
}
function currentMrUrl(run) {
  return safeUrl(run?.outputs?.mergeRequestUrl)||safeUrl(run?.steps?.find(step=>step.id==='mr'&&step.status==='succeeded')?.result?.outputs?.mergeRequestUrl);
}
function currentMrStatus(run) {
  const url=currentMrUrl(run);
  return url&&safeUrl(run?.mrStatus?.url)===url?run.mrStatus:null;
}
function mrStateLabel(value) {
  return {opened:'MR 未合并',reopened:'MR 已重新打开',merged:'MR 已合并',closed:'MR 已关闭'}[value]||'MR 状态待同步';
}
function mrShortStateLabel(value) {
  return {opened:'未合并',reopened:'已重新打开',merged:'已合并',closed:'已关闭'}[value]||'';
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
  const mrHref=currentMrUrl(run),mrStatus=currentMrStatus(run);
  const mrBadgeState=mrStatus?.state&&mrStatus?.checkedAt?mrShortStateLabel(mrStatus.state):'';
  const attCount=Array.isArray(run.attachments)?run.attachments.length:0;
  const groups=groupsFor(run),visibleSteps=groups.flatMap(g=>g.steps),totalSteps=visibleSteps.length||run.steps?.length||0;
  const settled=(visibleSteps.length?visibleSteps:run.steps||[]).filter(s=>['succeeded','skipped'].includes(s.status)).length;
  $('#run-meta').innerHTML=`<span class="fs-state" data-state="${escape(run.status)}"><span class="fs-dot"></span>${escape(status)}</span>${run.archived?'<span>已归档</span>':''}${attCount?`<button type="button" class="fs-meta-pill" data-action="show-attachments">${icon('image')}${attCount} 个需求附件</button>`:''}${run.tapdUrl&&safeUrl(run.tapdUrl)?`<a href="${escape(safeUrl(run.tapdUrl))}" target="_blank" rel="noopener noreferrer">查看 TAPD ${icon('link')}</a>`:''}${mrHref?`<a class="fs-meta-pill" href="${escape(mrHref)}" target="_blank" rel="noopener noreferrer">查看 MR${mrBadgeState?`<span class="fs-mr-state" data-mr-state="${escape(mrStatus.state)}">· ${escape(mrBadgeState)}${mrStatus.error?' · 待更新':''}</span>`:''} ${icon('link')}</a>`:''}<span>${totalSteps} 个步骤</span>`;
  $('#fs-progress-caption').textContent=run.status==='completed'?'全部步骤已完成':groups.find(g=>g.steps.some(s=>s.id===run.currentStepId))?.name||'准备开始';
  $('#fs-progress-label').textContent=`已处理 ${settled} / ${totalSteps} 步`;
  $('#fs-progress').setAttribute('aria-valuemax',String(totalSteps));$('#fs-progress').setAttribute('aria-valuenow',String(settled));$('#fs-progress').setAttribute('aria-valuetext',`${settled} 步已完成或跳过，共 ${totalSteps} 步`);
  $('#fs-progress').style.gridTemplateColumns=groups.map(g=>`${g.steps.length}fr`).join(' ');
  $('#fs-progress').innerHTML=groups.map(g=>'<div class="fs-track-segment"><div class="fs-track-fill"></div></div>').join('');
  for(const [i,fill] of Array.from($('#fs-progress').querySelectorAll('.fs-track-fill')).entries())fill.style.width=`${groups[i].steps.filter(s=>['succeeded','skipped'].includes(s.status)).length/groups[i].steps.length*100}%`;
  const footerEl=$('#footer-context');if(footerEl)footerEl.textContent=`${run.sessionId?'会话已记录':'独立需求记录'} · ${textDate(run.updatedAt,true)} 更新`;
}
function eventRows(events, detailed=false) {
  return events.map(event=>{
    const detail=event.detail===undefined||event.detail===null?'':typeof event.detail==='string'?event.detail:JSON.stringify(event.detail,null,2);
    const label=eventCategoryLabel(event);
    const content=`<div class="fs-logrow ${event.level==='error'?'is-error':''}"><time>${clock(event.time||event.createdAt)}</time><span class="fs-logtag">${escape(label)}</span><p>${escape(event.message || event.rawType || event.type)}</p></div>`;
    return detailed&&detail?`<details class="fs-event-detail" data-event-seq="${event.seq}" ${state.openEvents.has(event.seq)?'open':''}><summary>${content}</summary><pre class="fs-code">${escape(detail)}</pre></details>`:content;
  }).join('');
}
function contextMarkup(run) {
  const attachments=Array.isArray(run.attachments)?run.attachments:[];
  const tapdHref=run.tapdUrl&&safeUrl(run.tapdUrl)?safeUrl(run.tapdUrl):'';
  const tapdRow=tapdHref?`<dt>TAPD 链接</dt><dd><a href="${escape(tapdHref)}" target="_blank" rel="noopener noreferrer">${escape(tapdHref)} ${icon('link')}</a></dd>`:'';
  const attRow=attachments.length?`<dt>需求附件</dt><dd><div class="fs-ctx-atts">${attachments.map(a=>`<button type="button" class="fs-ctx-att" data-attachment="${escape(a.id)}" title="${escape(a.name)}（${formatBytes(a.size)}）">${attachmentPreview(run.id,a)}<span>${escape(a.name)}</span></button>`).join('')}</div></dd>`:'';
  return `<details class="fs-context"><summary>工作上下文</summary><dl><dt>代码目录</dt><dd>${run.workspaceMode==='bootstrap'?'正在根据需求关联信息定位。':`<code>${escape(run.workspacePath)}</code>`}</dd>${tapdRow}${run.sessionId?`<dt>会话</dt><dd><code>${escape(run.sessionId)}</code></dd>`:''}${run.description?`<dt>需求描述</dt><dd class="fs-markdown">${markdown(run.description)}</dd>`:''}${attRow}${run.testUrl?`<dt>测试环境</dt><dd>${linkifyText(run.testUrl)}</dd>`:''}${run.prodUrl?`<dt>正式环境</dt><dd>${linkifyText(run.prodUrl)}</dd>`:''}</dl></details>`;
}
function intakeStepId(run) {
  const create=run?.steps?.find(s=>s.id==='create');
  if(create&&create.status!=='skipped')return 'create';
  const clarify=run?.steps?.find(s=>s.id==='clarify');
  if(clarify)return 'clarify';
  return run?.steps?.[0]?.id||'';
}
function attachmentStepId(run,attachment) {
  if(attachment.stepId||attachment.metadata?.stepId)return attachment.stepId||attachment.metadata.stepId;
  if(attachment.source==='revision'||run.revisions?.some(revision=>revision.attachmentIds?.includes(attachment.id)))return 'develop';
  return intakeStepId(run);
}
function attachmentsForStep(run,stepId) {
  return stepId?(run.attachments||[]).filter(attachment=>attachmentStepId(run,attachment)===stepId):[];
}
function extractRecommendedBranch(cp) {
  if (typeof cp?.targetBranch === 'string' && cp.targetBranch.trim()) return cp.targetBranch.trim();
  const hay = `${cp?.message || ''}\n${typeof cp?.preview === 'string' ? cp.preview : ''}`;
  const m = hay.match(/(?:推荐(?:目标(?:分支)?)?[：:\s]*`?\*{0,2}|目标分支[：:\s]*`?)([A-Za-z0-9._/-]+)/)
    || hay.match(/\b(release_[A-Za-z0-9._-]+)\b/);
  return m?.[1]?.replace(/[`*，。；;]+$/g, '') || '';
}
const REWORK_MAX_FILES=8,REWORK_MAX_BYTES=8*1024*1024,REWORK_TOTAL_BYTES=24*1024*1024;
const reworkFileTypes={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',txt:'text/plain',md:'text/markdown',log:'text/plain',csv:'text/csv',json:'application/json',pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
function reworkDraft(runId) {
  if(!state.reworkDrafts.has(runId))state.reworkDrafts.set(runId,{open:false,text:'',files:[],reading:false,error:'',nextId:1});
  return state.reworkDrafts.get(runId);
}
function canReturnToDevelop(run) {
  if(!run||run.archived||run.status==='canceled')return false;
  const index=run.steps?.findIndex(step=>step.id==='develop')??-1;
  return index>=0&&run.steps[index].status==='succeeded'&&(run.status==='completed'||run.steps.findIndex(step=>step.id===run.currentStepId)>index);
}
function reworkMarkup(run) {
  if(!canReturnToDevelop(run))return '';
  const draft=reworkDraft(run.id),active=['running','queued'].includes(run.status),busy=state.busy.has(run.id)||state.selecting||draft.reading;
  const branch=run.developmentContext?.branch||run.sourceContext?.branch||run.steps?.find(step=>step.id==='branch')?.result?.outputs?.branch||run.steps?.find(step=>step.id==='develop')?.attempts?.find(attempt=>attempt.status==='succeeded'&&attempt.result?.outputs?.branch)?.result.outputs.branch||run.outputs?.branch||'',disabled=active||busy||!branch;
  const hint=active?'请先暂停流程，再返回开发。':!branch?'无法确认原开发分支，请先核对工作目录和分支。':'根据验证或评审意见继续修改，后续检查将重新执行。';
  const entry=`<div class="fs-rework-head"><div><h3>需要继续修改？</h3><p>${escape(hint)}</p></div><button type="button" class="fs-button" data-action="rework-open" data-run-id="${escape(run.id)}" aria-expanded="${draft.open}" ${disabled?'disabled':''}>${icon('retry')}返回需求开发</button></div>`;
  if(!draft.open)return `<section class="fs-rework" aria-label="返回需求开发">${entry}</section>`;
  const files=draft.files.map(file=>`<div class="fs-rework-file">${isImageAttachment(file)?`<button type="button" class="fs-rework-thumb" data-action="rework-preview" data-run-id="${escape(run.id)}" data-file-id="${file.id}" aria-label="预览 ${escape(file.name)}"><img src="${escape(file.dataUrl)}" alt="${escape(file.name)}"></button>`:`<span class="fs-rework-thumb fs-file-preview">${icon('file')}</span>`}<span class="fs-rework-filename"><strong>${escape(file.name)}</strong><small>${formatBytes(file.size)}</small></span><button type="button" class="fs-textbutton" data-action="rework-remove" data-run-id="${escape(run.id)}" data-file-id="${file.id}" aria-label="移除 ${escape(file.name)}" ${busy?'disabled':''}>${icon('x')}</button></div>`).join('');
  return `<section class="fs-rework" aria-label="返回需求开发">${entry}<form id="rework-form" class="fs-rework-form" data-run-id="${escape(run.id)}"><p class="fs-rework-branch">继续使用分支 <code>${escape(branch)}</code></p><label class="fs-formfield" for="rework-text">修改意见<textarea id="rework-text" class="fs-input" name="feedback" rows="4" maxlength="40000" placeholder="描述验证未通过的问题、期望行为或补充要求，也可粘贴截图。" ${disabled?'disabled':''}>${escape(draft.text)}</textarea></label><div class="fs-rework-drop" data-rework-drop="${escape(run.id)}"><input id="rework-files" type="file" accept="${Object.keys(reworkFileTypes).map(ext=>'.'+ext).join(',')}" multiple hidden ${disabled?'disabled':''}><button type="button" class="fs-button fs-quiet" data-action="rework-pick" ${disabled?'disabled':''}>${icon('plus')}添加附件或图片</button><span>支持拖入文件、粘贴截图；最多 8 个，单个 8 MB，合计 24 MB。</span></div>${files?`<div class="fs-rework-files">${files}</div>`:''}<p class="fs-inline-error" role="status" ${draft.error?'':'hidden'}>${escape(draft.error)}</p><div class="fs-sheet-actions"><button type="button" class="fs-button fs-quiet" data-action="rework-close" data-run-id="${escape(run.id)}" ${busy?'disabled':''}>收起</button><button type="submit" class="fs-button fs-primary" ${disabled?'disabled':''}>${icon('retry')}${draft.reading?'正在读取附件…':'提交意见并继续开发'}</button></div></form></section>`;
}
function readReworkFile(file) {
  return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||''));reader.onerror=()=>reject(new Error(`无法读取「${file.name}」，请重新选择。`));reader.readAsDataURL(file);});
}
async function addReworkFiles(runId,files) {
  const draft=reworkDraft(runId);if(draft.reading||state.busy.has(runId))return;
  draft.reading=true;draft.error='';const errors=[];
  if(state.selectedRunId===runId)renderContent(true);
  try{for(const file of Array.from(files||[])){
    const ext=String(file.name||'').split('.').pop().toLowerCase(),mediaType=reworkFileTypes[ext];
    if(!mediaType){errors.push(`暂不支持「${file.name}」的文件类型。`);continue;}
    if(draft.files.length>=REWORK_MAX_FILES){errors.push('最多添加 8 个附件。');break;}
    if(!file.size||file.size>REWORK_MAX_BYTES){errors.push(`「${file.name}」为空或超过 8 MB。`);continue;}
    if(draft.files.reduce((sum,item)=>sum+item.size,0)+file.size>REWORK_TOTAL_BYTES){errors.push('附件合计不能超过 24 MB。');continue;}
    try{const dataUrl=await readReworkFile(file);draft.files.push({id:draft.nextId++,name:file.name,mediaType,size:file.size,dataUrl,dataBase64:dataUrl.slice(dataUrl.indexOf(',')+1)});}catch(error){errors.push(error.message);}
  }}finally{draft.reading=false;draft.error=errors.join(' ');if(state.selectedRunId===runId)renderContent(true);}
}
function checkpointKey(run) { const cp=run.checkpoint;return cp?`${run.id}:${cp.stepId}:${cp.digest||''}`:''; }
function checkpointMarkup(run) {
  const cp=run.checkpoint;
  if(cp.kind==='plan'){
    const key=checkpointKey(run);
    const candidates=(run.steps||[]).filter(s=>s.id!=='plan');
    const savedDraft=state.planDrafts.get(key);
    const initialList=Array.isArray(cp.selectedSteps)&&cp.selectedSteps.length?cp.selectedSteps:candidates.filter(s=>s.status!=='skipped').map(s=>s.id);
    const selectedSet=savedDraft?new Set(savedDraft):new Set(initialList);
    const busy=state.busy.has(run.id);
    const planGroups=groupsFor(run).map(g=>({name:g.name,steps:g.steps.filter(s=>s.id!=='plan')})).filter(g=>g.steps.length);
    const habitTag=cp.habitApplied?`<span class="fs-plan-habit">已按习惯预选 · 已记忆 ${Number(cp.habitUsageCount)||1} 次</span>`:'';
    const groupsHtml=planGroups.map(group=>`<div class="fs-plan-group"><div class="fs-plan-group-title">${escape(group.name)}</div><div class="fs-plan-grid">${group.steps.map(step=>{const checked=selectedSet.has(step.id);const label=stepDisplayName(step);return `<label class="fs-plan-chip ${checked?'is-selected':''}"><input type="checkbox" data-plan-step="${escape(step.id)}" value="${escape(step.id)}" ${checked?'checked':''}><span class="fs-plan-check" aria-hidden="true">${icon('check')}</span><span class="fs-plan-name">${escape(label)}</span>${step.optional?'<span class="fs-step-status">按需</span>':''}</label>`;}).join('')}</div></div>`).join('');
    return `<section class="fs-checkpoint fs-plan-checkpoint" aria-label="确认执行步骤"><div class="fs-plan-head"><div class="fs-plan-badges"><div class="fs-checkpoint-label">${icon('check')}<span>确认执行步骤</span></div>${habitTag}</div><div class="fs-plan-presets"><span class="fs-plan-counter" id="plan-selected-count">已选 ${selectedSet.size} / ${candidates.length} 步</span><button type="button" class="fs-filter-chip" data-plan-preset="all">全选</button><button type="button" class="fs-filter-chip" data-plan-preset="required">仅必选</button><button type="button" class="fs-filter-chip" data-plan-preset="default">恢复默认</button></div></div><form id="plan-form" data-run-id="${escape(run.id)}" data-key="${escape(key)}" data-digest="${escape(cp.digest||'')}">${groupsHtml}<div class="fs-plan-foot"><label class="fs-plan-remember"><input type="checkbox" id="plan-remember" name="rememberHabit" checked><span>记住本次选择作为我的默认习惯</span></label><button type="submit" class="fs-button fs-primary" ${busy?'disabled':''}>${icon('play')}确认并开始执行</button></div></form></section>`;
  }
  if(cp.kind==='verify'){
    const heading=cp.heading||(cp.stepId==='prod-writeback'?'确认正式环境验证情况':'确认测试环境验证情况');
    const actions=Array.isArray(cp.actions)&&cp.actions.length?cp.actions:(cp.stepId==='prod-writeback'
      ?[{id:'pass',label:'正式验证通过',primary:true},{id:'issue',label:'存在问题（无需回滚）'},{id:'rollback',label:'严重故障（需回滚）',danger:true}]
      :[{id:'pass',label:'测试验证通过',primary:true},{id:'fail',label:'测试验证未通过',danger:true}]);
    const busy=state.busy.has(run.id);
    const buttons=actions.map(act=>`<button type="button" class="fs-button ${act.primary?'fs-primary':act.danger?'fs-danger':''}" data-action="verify-confirm" data-choice="${escape(act.id)}" data-run-id="${escape(run.id)}" data-digest="${escape(cp.digest||'')}" ${busy?'disabled':''}>${act.primary?icon('check'):''}${escape(act.label)}</button>`).join('');
    return `<section class="fs-checkpoint fs-verify-checkpoint" aria-label="${escape(heading)}"><div class="fs-checkpoint-label">${icon('check')}<span>${escape(heading)}</span></div>${cp.message?`<p class="fs-checkpoint-message">${escape(cp.message)}</p>`:''}<div class="fs-verify-actions">${buttons}<button type="button" class="fs-button fs-quiet" data-control="skip" data-run-id="${escape(run.id)}" data-step-id="${escape(cp.stepId)}" ${busy?'disabled':''}>${icon('skip')}跳过此步骤</button></div></section>`;
  }
  const approval=cp.kind==='approval',key=checkpointKey(run),draft=state.checkpointDrafts.get(key);
  if(approval&&cp.stepId==='mr'){
    const recommended=extractRecommendedBranch(cp);
    const value=draft!==undefined?draft:recommended;
    const busy=state.busy.has(run.id)||state.selecting;
    return `<section class="fs-checkpoint fs-mr-checkpoint" aria-label="确认目标分支"><div class="fs-checkpoint-label">${icon('check')}<span>确认合入目标分支</span></div><form id="checkpoint-form" class="fs-mr-form" data-run-id="${escape(run.id)}" data-key="${escape(key)}" data-digest="${escape(cp.digest||'')}" data-kind="approval"><input type="text" class="fs-input fs-mr-branch-input" id="checkpoint-answer" name="answer" value="${escape(value)}" required maxlength="256" autocomplete="off" placeholder="输入目标发布分支（如 release_20261208）" aria-label="合入目标分支"><button type="submit" class="fs-button fs-primary" ${busy?'disabled':''}>${icon('check')}确认</button></form></section>`;
  }
  const draftText=draft||'';
  const preview=typeof cp.preview==='string'?cp.preview:cp.preview?JSON.stringify(cp.preview,null,2):'';
  const questions=Array.isArray(cp.questions)?cp.questions.map(question=>typeof question==='string'?question:question.prompt||question.question||JSON.stringify(question)).filter(Boolean):[];
  const isClarify=cp.stepId==='clarify',isMr=cp.stepId==='mr';
  const qaBlock=questions.length
    ? `<ol class="fs-qa-list">${questions.map((q,index)=>{
      const qDraft=state.checkpointDrafts.get(`${key}:q:${index}`)||'';
      return `<li class="fs-qa-item"><div class="fs-qa-q"><span class="fs-qa-num">Q${index+1}</span><span>${escape(q)}</span></div><textarea class="fs-input fs-qa-input" rows="2" data-qa-index="${index}" data-qa-question="${escape(q)}" maxlength="8000" placeholder="填写该问题的回答（选填）…">${escape(qDraft)}</textarea></li>`;
    }).join('')}</ol>`
    : '';
  const heading=approval?(isMr?'发布分支 MR · 请确认目标分支':'需要你的确认'):isClarify&&questions.length?'需求澄清 · 请确认以下问题':'需要补充信息';
  const fieldLabel=approval?(isMr?'修改目标分支或补充说明':'修改说明或补充意见'):questions.length?'补充说明':'补充信息';
  const optionalTag=approval||questions.length?' <span class="fs-optional">选填</span>':'';
  const placeholder=approval?(isMr?'如需修改合入的目标分支（如指定其他 release 分支），填写说明后选择「提交修改意见」。':'如需修改，填写说明后选择「提交修改意见」。'):questions.length?'如有额外补充，可在此一并说明；也可直接在上方逐题回复。':'填写本步骤需要的信息，随后继续执行。';
  return `<section class="fs-checkpoint" aria-label="${escape(heading)}"><div class="fs-checkpoint-label">${icon(approval?'check':'alert')}<span>${escape(heading)}</span></div>${cp.message?`<p class="fs-checkpoint-message">${escape(cp.message)}</p>`:''}${preview?`<div class="fs-checkpoint-preview fs-markdown">${markdown(preview)}</div>`:''}<form id="checkpoint-form" data-run-id="${escape(run.id)}" data-key="${escape(key)}" data-digest="${escape(cp.digest||'')}" data-kind="${approval?'approval':'input'}">${qaBlock}<label class="fs-formfield" for="checkpoint-answer">${fieldLabel}${optionalTag}<textarea class="fs-input" rows="3" id="checkpoint-answer" name="answer" ${approval||questions.length?'':'required'} maxlength="30000" placeholder="${placeholder}">${escape(draftText)}</textarea></label><div class="fs-sheet-actions"><button type="button" class="fs-button fs-quiet" data-control="skip" data-run-id="${escape(run.id)}" data-step-id="${escape(cp.stepId)}" ${state.busy.has(run.id)?'disabled':''}>${icon('skip')}跳过此步骤</button>${approval?'<button type="button" class="fs-button" data-action="checkpoint-revise">提交修改意见</button>':''}<button type="submit" class="fs-button fs-primary" ${state.busy.has(run.id)?'disabled':''}>${approval?'确认以上内容并继续':questions.length?'提交答复并继续':'补充并继续'}</button></div></form></section>`;
}
function mrRetryMarkup(run,step) {
  if(step?.id!=='mr'||run.currentStepId!=='mr'||run.archived||!['awaiting_input','paused','failed','interrupted'].includes(run.status)||['succeeded','skipped'].includes(step.status))return '';
  const busy=state.busy.has(run.id)||state.selecting;
  const digest=run.checkpoint?.stepId==='mr'?run.checkpoint.digest:'';
  return `<button type="button" class="fs-button fs-quiet fs-skip-btn" data-control="retry" data-run-id="${escape(run.id)}" data-step-id="mr"${digest?` data-digest="${escape(digest)}"`:''} ${busy?'disabled':''}>${icon('retry')}重试此步骤</button>`;
}
function mrStatusMarkup(run) {
  const url=currentMrUrl(run);if(!url)return '';
  const status=currentMrStatus(run),loading=Boolean(status?.refreshing||mrStatusRequests.has(run.id));
  const knownState=Boolean(status?.state&&status?.checkedAt),label=knownState?mrStateLabel(status.state):loading?'正在同步 MR 状态':'MR 状态待同步';
  const sameSource=Boolean(status?.sourceSha&&(!run.outputs?.headSha||status.sourceSha===run.outputs.headSha));
  const ciLabel=sameSource?{success:'必要检查已通过',pending:'必要检查进行中',failure:'必要检查未通过',error:'必要检查出错',need_approve:'必要检查等待批准',unknown:'必要检查状态未知'}[status?.ciState]:'';
  const date=status?.checkedAt?`最近同步：${textDate(status.checkedAt)} ${clock(status.checkedAt)}`:'尚未同步最新状态';
  const note=status?.error?`<p class="fs-mr-sync-error" role="status">同步失败：${escape(status.error)}${knownState?'；当前显示上次同步结果。':''}</p>`:status?.sourceSha&&!sameSource?'<p class="fs-mr-sync-note">源提交已更新，正在核对最新检查结果。</p>':'';
  return `<section class="fs-mr-status" aria-label="MR 最新状态" data-mr-state="${escape(knownState?status.state:'unknown')}"><div class="fs-mr-status-head"><div><span class="fs-mr-status-caption">MR 最新状态</span><h3>${icon(knownState&&status.state==='merged'?'check':loading?'clock':'link')}${escape(label)}</h3></div><button type="button" class="fs-button fs-quiet" data-action="mr-status-refresh" data-run-id="${escape(run.id)}" ${loading||state.selecting?'disabled':''}>${icon('retry')}${loading?'正在同步…':'刷新状态'}</button></div><div class="fs-mr-status-meta"><span>${escape(date)}</span>${ciLabel?`<span>${escape(ciLabel)}</span>`:''}${status?.targetBranch?`<span>目标分支 <code>${escape(status.targetBranch)}</code></span>`:''}<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">查看 MR ${icon('link')}</a></div>${status?.mergeCommitSha&&knownState&&status.state==='merged'?`<p class="fs-mr-sync-note">合并提交 <code>${escape(status.mergeCommitSha.slice(0,12))}</code></p>`:''}${note}</section>`;
}
function smurfsCookieMarkup(run,step) {
  if(!['changelog','test-writeback','prod-writeback'].includes(step?.id)||run.archived)return '';
  const ready=Boolean(run.smurfsAuthReady),busy=state.busy.has(run.id)||state.selecting;
  const canResume=run.status==='awaiting_input'&&run.checkpoint?.stepId===step.id&&run.checkpoint?.kind==='input';
  return `<section class="fs-cookie-card" aria-label="蓝绿访问凭证"><div class="fs-cookie-head"><div class="fs-cookie-title"><span class="fs-checkpoint-label">蓝绿 Cookie</span><span class="fs-cookie-status ${ready?'is-ready':''}">${ready?'已临时配置（仅存内存）':'未配置'}</span></div>${ready?`<button type="button" class="fs-textbutton" data-action="clear-smurfs-cookie" data-run-id="${escape(run.id)}" ${busy?'disabled':''}>清除</button>`:''}</div><p class="fs-cookie-hint">从 Chrome DevTools → Network 复制 smurfs.123.woa.com 任意 /api/ 请求头中的 Cookie（支持带 Cookie: 前缀），仅存内存不落盘。</p><form id="smurfs-cookie-form" class="fs-cookie-form" data-run-id="${escape(run.id)}" data-resume="${canResume?'true':'false'}"><input type="password" class="fs-input fs-cookie-input" id="smurfs-cookie-input" name="cookie" autocomplete="off" maxlength="16384" placeholder="${ready?'已临时配置，粘贴新 Cookie 可覆盖更新…':'粘贴 smurfs.123.woa.com 请求的 Cookie…'}" aria-label="蓝绿访问 Cookie"><button type="submit" class="fs-button fs-primary" ${busy?'disabled':''}>${canResume?'保存并继续':'保存凭证'}</button></form></section>`;
}
function stepDetailMarkup(run, step) {
  if(!step)return '<div class="fs-empty"><h2>流程尚未准备完成</h2></div>';
  const result=latestResult(step),group=groupsFor(run).find(g=>g.steps.some(s=>s.id===step.id));
  const title=stepDisplayName(step);
  const canSkip=step.id!=='plan'&&!run.archived&&!['completed','canceled'].includes(run.status)&&!['succeeded','skipped'].includes(step.status);
  const busy=state.busy.has(run.id)||state.selecting;
  let html=`<div class="fs-sectionmeta"><span>${escape(group?.name||'工作流')} / 第 ${run.steps.findIndex(s=>s.id===step.id)+1} 步</span><span>${stepLabels[step.status]||escape(step.status)}${step.optional?' · 按需':''}</span></div><div class="fs-step-titlebar"><h2>${escape(title)}</h2>${mrRetryMarkup(run,step)}${canSkip?`<button type="button" class="fs-button fs-quiet fs-skip-btn" data-control="skip" data-run-id="${escape(run.id)}" data-step-id="${escape(step.id)}" ${busy?'disabled':''}>${icon('skip')}跳过此步骤</button>`:''}</div><p class="fs-detail-intro">${escape(step.description||stepDescriptions[step.id]||'')}</p>`;
  const tapdHref=step.id==='create'?safeUrl(result?.outputs?.tapdUrl||run.tapdUrl||''):'';
  if(tapdHref){
    html+=`<div class="fs-tapd-card"><div class="fs-tapd-meta"><span class="fs-tapd-badge">TAPD 需求</span><a class="fs-tapd-url" href="${escape(tapdHref)}" target="_blank" rel="noopener noreferrer">${escape(tapdHref)}</a></div><a class="fs-button fs-quiet fs-tapd-open" href="${escape(tapdHref)}" target="_blank" rel="noopener noreferrer">打开 TAPD ${icon('link')}</a></div>`;
  }
  html+=smurfsCookieMarkup(run,step);
  const cp=run.checkpoint;
  const showMrStatus=['ci','mr'].includes(step.id)&&Boolean(currentMrUrl(run));
  if(showMrStatus)html+=mrStatusMarkup(run);
  if(step.id==='ci'&&showMrStatus&&result)html+='<details class="fs-ci-history"><summary>上次 CI 检查报告</summary><p class="fs-mr-sync-note">以下为该次查询时保存的记录；MR 当前状态以上方最近同步结果为准。</p>';
  if(cp&&cp.stepId===step.id&&run.status==='awaiting_input')html+=checkpointMarkup(run);
  else if(result){
    html+=`<div class="fs-result-summary"><h3>${escape(result.summary || step.summary || stepLabels[step.status])}</h3>${result.details?`<div class="fs-markdown">${markdown(result.details)}</div>`:''}</div>`;
  }else{
    const message=step.status==='skipped'&&step.summary?step.summary:({pending:'前序步骤完成后开始。',running:'正在处理本步骤，执行记录会持续更新。',skipped:'本次需求范围未启用此步骤，已保留跳过记录。',paused:'本步骤已暂停，进度与日志已保留。',interrupted:'上次执行中断，恢复后会先核对已有结果。',canceled:'本次执行已取消，已有记录仍可查看。',awaiting_input:'等待补充本步骤所需的信息。',failed:'本步骤执行失败，请查看日志与错误信息。'}[step.status]||'本步骤的执行结果会保留在这里。');
    html+=`<div class="fs-test-block"><div class="fs-test-title">${icon(step.status==='running'?'play':step.status==='failed'?'alert':step.status==='skipped'?'minus':'clock')}<span>${escape(stepLabels[step.status]||step.status)}</span></div><p>${escape(message)}</p></div>`;
  }
  if(result?.evidence?.length)html+=`<div class="fs-evidence"><h3>验证依据</h3>${result.evidence.map(item=>`<dl><dt>${escape(item.label)}</dt><dd>${linkifyText(item.value)}</dd></dl>`).join('')}</div>`;
  if(step.id==='ci'&&showMrStatus&&result)html+='</details>';
  if(step.id==='develop')html+=reworkMarkup(run);
  html+=contextMarkup(run);return html;
}
function renderContent(force=false) {
  const run=state.run,panel=$('#fs-panel');
  for(const tab of root.querySelectorAll('[data-tab]'))tab.setAttribute('aria-selected',String(tab.dataset.tab===state.view));
  panel.setAttribute('aria-labelledby','fs-tab-'+state.view);
  if(!run){panel.innerHTML=`<div class="fs-empty"><div class="fs-empty-mark" aria-hidden="true"><img class="dora-bell-img" src="/doraemon-bell.svg" alt=""></div><h2>开始一个需求</h2><p>提供 TAPD 链接或一段描述，后续交给工作流继续。</p><button type="button" class="fs-button fs-primary" data-action="new">新建需求</button><button type="button" class="fs-button fs-quiet" data-action="history">查看需求管理</button></div>`;$('#recent-section').hidden=true;return;}
  const events=visibleEvents(run.id),artifacts=run.artifacts||[],step=stepById(state.selectedStepId)||currentStep();
  const activeStepId=step?.id||state.selectedStepId;
  const stepAttachments=attachmentsForStep(run,activeStepId);
  const stepArtifacts=activeStepId?artifacts.filter(a=>a.stepId===activeStepId):[];
  const logCountEl=$('#log-count');if(logCountEl)logCountEl.textContent=String(events.length);
  $('#artifact-count').textContent=String(stepAttachments.length+stepArtifacts.length);
  const active=document.activeElement,typing=active&&panel.contains(active)&&active.matches('textarea,input');
  if(typing&&!force){inputDeferred=true;return;}inputDeferred=false;
  let html='';
  if(state.view==='flow')html=stepDetailMarkup(run,step);
  if(state.view==='logs'){
    const scoped=state.logScope==='step'?events.filter(e=>e.stepId===state.selectedStepId||e.step===state.selectedStepId):events;
    const list=state.logType==='all'?scoped:scoped.filter(e=>eventCategoryLabel(e)===state.logType);
    const slice=list.slice(-state.visibleLogs).reverse(),cache=cacheFor(run.id);
    const typePills=LOG_TYPE_FILTERS.map(type=>`<button type="button" class="fs-filter-chip" data-log-type="${escape(type)}" aria-pressed="${state.logType===type}">${type==='all'?'全部':type}</button>`).join('');
    const tokenBar=tokenStatsMarkup(scoped,state.logScope==='step'?(stepDisplayName(step)||'当前步骤'):'全部步骤');
    html=`<div class="fs-log-tools"><div class="fs-log-heading"><h2>执行日志</h2>${streamStatusMarkup(run)}</div><div class="fs-segment" role="group" aria-label="日志范围"><button type="button" data-log-scope="step" aria-pressed="${state.logScope==='step'}">当前步骤</button><button type="button" data-log-scope="all" aria-pressed="${state.logScope==='all'}">全部步骤</button></div></div>${tokenBar}<div class="fs-log-subbar"><p class="fs-detail-intro">${state.logScope==='step'?'当前步骤：'+escape(stepDisplayName(step)):'本次需求的全部执行记录。'}${cache.loading?' 正在补齐历史日志…':''}</p><div class="fs-log-filters" role="group" aria-label="日志类型筛选">${typePills}</div></div>${cache.hasMore?'<button type="button" class="fs-button fs-load-more" data-action="load-logs">继续加载历史日志</button>':''}<div class="fs-loglist">${slice.length?eventRows(slice,true):`<p class="fs-log-empty">${state.logType==='all'?'当前范围暂无执行日志。':`暂无「${escape(state.logType)}」类型的执行日志。`}</p>`}</div>${list.length>slice.length?`<button type="button" class="fs-textbutton fs-load-more" data-action="older-logs">显示较早记录（还有 ${list.length-slice.length} 条）</button>`:''}`;
  }
  if(state.view==='artifacts'){
    const attSection=stepAttachments.length?`<div class="fs-att-section"><div class="fs-sectionmeta"><span>需求附件（已持久化 · 可追溯）</span><span>${stepAttachments.length} 个附件</span></div><div class="fs-att-grid">${stepAttachments.map(a=>`<button type="button" class="fs-att-card" data-attachment="${escape(a.id)}"><div class="fs-att-preview">${attachmentPreview(run.id,a)}</div><div class="fs-att-info"><strong>${escape(a.name)}</strong><small>${formatBytes(a.size)} · ${textDate(a.uploadedAt,true)}</small><small class="fs-att-hash">SHA-256 ${escape(String(a.sha256||'').slice(0,12))}</small></div></button>`).join('')}</div></div>`:'';
    const artSection=stepArtifacts.length?`<div class="fs-sectionmeta"><span>执行产出</span><span>${stepArtifacts.length} 份文件</span></div>${stepArtifacts.map(a=>`<button type="button" class="fs-artifact" data-artifact="${escape(a.id)}">${icon('file')}<span><strong>${escape(a.name)}</strong><small>${escape(stepDisplayName(stepById(a.stepId))||'执行产出')} · ${textDate(a.createdAt,true)}</small></span>${icon('chevron')}</button>`).join('')}`:(!stepAttachments.length?'<div class="fs-test-block"><p>当前步骤暂无附件或产出文件。</p></div>':'<p class="fs-log-empty">当前步骤暂无产出文件。</p>');
    html=`<h2>附件与产出</h2><p class="fs-detail-intro">当前步骤：${escape(stepDisplayName(step)||'未选择')}。仅展示本步骤的附件与产出文件。</p>${attSection}${artSection}`;
  }
  replaceIfChanged(panel,html);
  $('#recent-section').hidden=state.view!=='flow';
  const stepEvents=activeStepId?events.filter(e=>e.stepId===activeStepId||e.step===activeStepId):[];
  const streamEl=$('#recent-stream-status');if(streamEl)streamEl.innerHTML=activeStepId&&activeStepId===run.currentStepId?streamStatusMarkup(run):'';
  $('#recent-logs').innerHTML=stepEvents.length?eventRows(stepEvents.slice(-3).reverse()):'<p class="fs-log-empty">本步骤暂无执行记录。</p>';
  scheduleLens();
}
function render() { renderNav();renderHeader();renderContent();hydrateIcons();scheduleLens();maybeRefreshMrStatus(); }
async function selectRun(id,{preserveStep=false,stepId=''}={}) {
  const version=++state.selectVersion;state.selectedRunId=id;state.contentKey='';state.openEvents.clear();state.visibleLogs=200;state.selecting=true;renderHeader();
  try{
    const run=await api(`/api/runs/${encodeURIComponent(id)}`);if(version!==state.selectVersion)return;
    state.run=run;state.selecting=false;
    const requested=stepId||(preserveStep?state.selectedStepId:'');
    const validRequested=requested&&run.steps?.some(s=>s.id===requested)?requested:'';
    state.selectedStepId=validRequested||currentStep()?.id||run.steps?.[0]?.id||'';
    state.followCurrent=validRequested?validRequested===run.currentStepId:!preserveStep;
    state.expanded=new Set(groupsFor(run).filter(g=>g.steps.some(s=>s.id===state.selectedStepId)).map(g=>g.name));
    if(!state.expanded.size&&groupsFor(run)[0])state.expanded.add(groupsFor(run)[0].name);
    rememberSelection();render();catchUpLogs(id);
  }catch(error){if(version!==state.selectVersion)return;state.selecting=false;toast(error.message,true);if(error.status===404){state.run=null;state.selectedRunId='';location.replace('/requirements');return;}else{state.selectedRunId=state.run?.id||'';renderHeader();}}
}
async function refreshSelected() {
  const id=state.selectedRunId;if(!id)return;
  try{const run=await api(`/api/runs/${encodeURIComponent(id)}`);if(id!==state.selectedRunId)return;state.run=run;const prevStep=state.selectedStepId;const keepCiResult=state.followCurrent&&prevStep==='ci'&&run.status==='paused'&&run.steps?.some(step=>step.id==='ci'&&step.status==='succeeded');if(keepCiResult){state.followCurrent=false;rememberSelection();}else if(state.followCurrent||!stepById(state.selectedStepId)){state.selectedStepId=currentStep()?.id||'';const group=groupsFor(run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);if(state.selectedStepId!==prevStep)rememberSelection();}render();}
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
  source.addEventListener('ready',()=>{setConnection(true);refreshRunList();refreshSelected();if(state.selectedRunId)catchUpLogs(state.selectedRunId);void loadCapabilities().catch(error=>toast(error.message,true));});
}
const mrStatusRequests=new Map(),mrStatusRequestedAt=new Map();
async function refreshMrStatus({runId=state.selectedRunId,force=false}={}) {
  const run=state.run,url=currentMrUrl(run);
  if(!runId||run?.id!==runId||!url||mrStatusRequests.has(runId))return;
  const status=currentMrStatus(run);if(status?.refreshing)return;
  const key=`${runId}:${url}`,last=mrStatusRequestedAt.get(key)||0;
  if(!force&&Date.now()-last<60_000)return;
  mrStatusRequestedAt.set(key,Date.now());mrStatusRequests.set(runId,url);
  renderHeader();renderContent(force);
  try{
    const updated=await api(`/api/runs/${encodeURIComponent(runId)}/mr-status`,{method:'POST',body:{force}});
    if(state.selectedRunId!==runId||state.run?.id!==runId||currentMrUrl(state.run)!==url)return;
    const incoming=updated?.mrStatus;
    const existing=currentMrStatus(state.run);
    if(incoming&&safeUrl(incoming.url)===url&&(Date.parse(incoming.checkedAt)||0)>=(Date.parse(existing?.checkedAt)||0))state.run.mrStatus=incoming;
  }catch(error){
    if(state.selectedRunId===runId&&state.run?.id===runId&&currentMrUrl(state.run)===url){state.run.mrStatus={...(currentMrStatus(state.run)||{}),url,refreshing:false,error:error.message};if(force)toast(error.message,true);}
  }finally{mrStatusRequests.delete(runId);if(state.selectedRunId===runId&&state.run?.id===runId)render();}
}
function maybeRefreshMrStatus({onReturn=false}={}) {
  const run=state.run,status=currentMrStatus(run);
  if(!state.ready||state.selecting||run?.archived||!currentMrUrl(run)||typeof document!=='undefined'&&document.hidden)return;
  if(status?.refreshing||status?.state==='merged'&&!status.error)return;
  if(onReturn){
    const last=mrStatusRequestedAt.get(`${run.id}:${currentMrUrl(run)}`)||0;
    if(Date.now()-last>=15_000)void refreshMrStatus({force:true});
    return;
  }
  const checked=Date.parse(status?.checkedAt)||0;
  const changedSource=Boolean(status?.sourceSha&&run.outputs?.headSha&&status.sourceSha!==run.outputs.headSha);
  if(!changedSource&&Date.now()-checked<60_000)return;
  void refreshMrStatus();
}
function installMrStatusRefresh() {
  window.addEventListener('focus',()=>maybeRefreshMrStatus({onReturn:true}));
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)maybeRefreshMrStatus({onReturn:true});});
  setInterval(()=>maybeRefreshMrStatus(),60_000);
}
async function control(action,extra={},runId=state.run?.id) {
  const id=runId;if(!id||state.busy.has(id))return;state.busy.add(id);renderHeader();
  if(action==='return_to_develop'||action==='retry'&&extra.stepId==='mr')renderContent(true);
  try{const run=await api(`/api/runs/${encodeURIComponent(id)}/control`,{method:'POST',body:{action,...extra}});if(state.selectedRunId===id){state.run=run;if(['start','resume','retry','answer','approve','skip','confirm_plan','return_to_develop'].includes(action)){state.followCurrent=true;state.selectedStepId=currentStep()?.id||state.selectedStepId;const group=groupsFor(run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);rememberSelection();}}if(action==='archive')toast('需求已归档，可在历史记录中恢复。');if(action==='unarchive')toast('已恢复到需求列表。');if(action==='skip')toast('已跳过该步骤。');if(action==='confirm_plan')toast('步骤计划已确认并记录偏好习惯。');if(action==='return_to_develop'){state.reworkDrafts.delete(id);toast('已返回需求开发，将在原分支继续修改。');}if(action==='set_smurfs_cookie')toast(extra.clear?'已清除蓝绿临时凭证。':extra.resume?'已保存蓝绿 Cookie 并继续执行。':'已保存蓝绿 Cookie（仅存内存）。');await refreshRunList();return run;}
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
  $('#artifact-content').innerHTML=`${isImageAttachment(att)?`<div class="fs-att-modal-stage"><img src="${attachmentUrl(run.id,att.id)}" alt="${escape(att.name)}"></div>`:'<p class="fs-detail-intro">下载附件查看完整内容。</p>'}<dl class="fs-att-trace"><div><dt>附件 ID</dt><dd><code>${escape(att.id)}</code></dd></div><div><dt>文件类型</dt><dd>${escape(att.mediaType)}</dd></div><div><dt>上传时间</dt><dd>${escape(textDate(att.uploadedAt,true))}</dd></div><div><dt>SHA-256</dt><dd><code>${escape(att.sha256||'—')}</code></dd></div></dl><div class="fs-sheet-actions"><a class="fs-button fs-primary" href="${attachmentUrl(run.id,att.id,true)}" download="${escape(att.name||'attachment')}">下载附件</a></div>`;
  openDialog('artifact-dialog');
}
root.addEventListener('click',async event=>{
  const button=event.target.closest('button');if(!button||button.disabled)return;
  if(button.dataset.close){$('#'+button.dataset.close).close();return;}
  if(button.dataset.group){const name=button.dataset.group;state.expanded.has(name)?state.expanded.delete(name):state.expanded.add(name);renderNav();return;}
  if(button.dataset.step){state.selectedStepId=button.dataset.step;state.followCurrent=state.selectedStepId===state.run?.currentStepId;state.visibleLogs=200;rememberSelection();renderNav();renderContent(true);return;}
  if(button.dataset.tab){state.view=button.dataset.tab;state.visibleLogs=200;rememberSelection();renderContent(true);return;}
  if(button.dataset.logScope){state.logScope=button.dataset.logScope;state.visibleLogs=200;renderContent(true);return;}
  if(button.dataset.logType){state.logType=button.dataset.logType;state.visibleLogs=200;renderContent(true);return;}
  if(button.dataset.planPreset){
    const run=state.run,cp=run?.checkpoint;
    if(run&&cp?.kind==='plan'){
      const key=checkpointKey(run),candidates=(run.steps||[]).filter(s=>s.id!=='plan');
      const preset=button.dataset.planPreset;
      const next=preset==='all'?candidates.map(s=>s.id):preset==='required'?candidates.filter(s=>!s.optional).map(s=>s.id):(Array.isArray(cp.defaultSteps)&&cp.defaultSteps.length?cp.defaultSteps:candidates.filter(s=>!s.optional).map(s=>s.id));
      state.planDrafts.set(key,next);renderContent(true);
    }
    return;
  }
  if(button.dataset.control){await control(button.dataset.control,{...(button.dataset.stepId?{stepId:button.dataset.stepId}:{}),...(button.dataset.digest?{digest:button.dataset.digest}:{})},button.dataset.runId);return;}
  if(button.dataset.artifact){await openArtifact(button.dataset.artifact);return;}
  if(button.dataset.attachment){openAttachment(button.dataset.attachment);return;}
  switch(button.dataset.action){
    case 'mr-status-refresh':await refreshMrStatus({runId:button.dataset.runId,force:true});break;
    case 'rework-open':{const id=button.dataset.runId;if(id!==state.run?.id||!canReturnToDevelop(state.run))break;reworkDraft(id).open=true;renderContent(true);$('#rework-text')?.focus();break;}
    case 'rework-close':{const id=button.dataset.runId;if(id){reworkDraft(id).open=false;if(state.selectedRunId===id)renderContent(true);}break;}
    case 'rework-pick':$('#rework-files')?.click();break;
    case 'rework-remove':{const id=button.dataset.runId,draft=reworkDraft(id);draft.files=draft.files.filter(file=>file.id!==Number(button.dataset.fileId));draft.error='';if(state.selectedRunId===id)renderContent(true);break;}
    case 'rework-preview':{const id=button.dataset.runId,file=reworkDraft(id).files.find(item=>item.id===Number(button.dataset.fileId));if(!file)break;$('#artifact-title').textContent=file.name;$('#artifact-meta').textContent=`待提交附件 · ${formatBytes(file.size)}`;$('#artifact-content').innerHTML=`<div class="fs-att-modal-stage"><img src="${escape(file.dataUrl)}" alt="${escape(file.name)}"></div>`;openDialog('artifact-dialog');break;}
    case 'show-attachments':{const run=state.run,intakeId=intakeStepId(run);const targetStep=attachmentsForStep(run,state.selectedStepId).length?state.selectedStepId:attachmentsForStep(run,intakeId).length?intakeId:run?.attachments?.[0]?attachmentStepId(run,run.attachments[0]):intakeId;if(targetStep){state.selectedStepId=targetStep;state.followCurrent=targetStep===run?.currentStepId;const group=groupsFor(run).find(g=>g.steps.some(s=>s.id===targetStep));if(group)state.expanded.add(group.name);}state.view='artifacts';rememberSelection();render();break;}
    case 'new':location.assign('/');break;
    case 'duplicate':try{sessionStorage.setItem('flow.intakeDraft',state.run?.input||state.run?.tapdUrl||state.run?.description||'');}catch{}location.assign('/');break;
    case 'history':location.assign('/requirements');break;
    case 'capabilities':renderTools();openDialog('tools-dialog');break;
    case 'refresh-capabilities':button.disabled=true;try{await loadCapabilities(true);toast('工具状态已更新。');}catch(error){toast(error.message,true);}finally{button.disabled=false;}break;
    case 'all-logs':state.view='logs';state.logScope='step';state.logType='all';rememberSelection();renderContent(true);break;
    case 'back-current':state.view='flow';state.followCurrent=true;state.selectedStepId=currentStep()?.id||state.selectedStepId;{const group=groupsFor(state.run).find(g=>g.steps.some(s=>s.id===state.selectedStepId));if(group)state.expanded.add(group.name);}rememberSelection();render();break;
    case 'toggle-steps':{const open=$('.fs-sidebar').classList.toggle('is-open');button.setAttribute('aria-expanded',String(open));button.textContent=open?'收起步骤':'查看步骤';break;}
    case 'older-logs':state.visibleLogs+=200;renderContent(true);break;
    case 'load-logs':catchUpLogs(state.selectedRunId);break;
    case 'checkpoint-revise':{const form=button.closest('#checkpoint-form'),runId=form?.dataset.runId,text=form?.elements.answer.value.trim();if(!runId)return;if(!text){toast('请填写需要修改的内容。');form.elements.answer.focus();return;}await control('answer',{text,digest:form.dataset.digest},runId);break;}
    case 'verify-confirm':{const runId=button.dataset.runId,choice=button.dataset.choice,digest=button.dataset.digest;if(!runId||!choice)return;await control('answer',{choice,digest},runId);break;}
    case 'clear-smurfs-cookie':{const runId=button.dataset.runId;if(!runId)return;await control('set_smurfs_cookie',{clear:true},runId);break;}
  }
});
root.addEventListener('submit',async event=>{
  if(event.target.id==='smurfs-cookie-form'){
    event.preventDefault();
    const form=event.target,runId=form.dataset.runId,cookie=form.elements.cookie.value.trim();
    if(!runId||!cookie){toast('请粘贴蓝绿工具请求头中的 Cookie。',true);form.elements.cookie?.focus();return;}
    const resume=form.dataset.resume==='true';
    const updated=await control('set_smurfs_cookie',{cookie,resume},runId);
    if(updated&&form.elements.cookie)form.elements.cookie.value='';
    return;
  }
  if(event.target.id==='rework-form'){
    event.preventDefault();const form=event.target,id=form.dataset.runId;if(!id)return;
    const draft=reworkDraft(id);draft.text=form.elements.feedback.value;
    if(draft.reading||state.busy.has(id))return;
    const text=draft.text.trim();if(!text&&!draft.files.length){draft.error='请填写修改意见，或添加附件、图片。';renderContent(true);$('#rework-text')?.focus();return;}
    draft.error='';await control('return_to_develop',{text,attachments:draft.files.map(({name,mediaType,dataBase64})=>({name,mediaType,dataBase64}))},id);return;
  }
  if(event.target.id==='plan-form'){
    event.preventDefault();
    const form=event.target,runId=form.dataset.runId;
    const steps=typeof form.querySelectorAll==='function'?Array.from(form.querySelectorAll('[data-plan-step]:checked')).map(el=>el.value):[];
    if(!runId||!steps.length){toast('请至少勾选一个要执行的步骤。');return;}
    const rememberHabit=form.elements?.rememberHabit?Boolean(form.elements.rememberHabit.checked):true;
    await control('confirm_plan',{steps,rememberHabit,digest:form.dataset.digest},runId);
    return;
  }
  if(event.target.id!=='checkpoint-form')return;event.preventDefault();const form=event.target,runId=form.dataset.runId;
  const qaParts=typeof form.querySelectorAll==='function'?Array.from(form.querySelectorAll('[data-qa-index]')).map(el=>{const val=el.value.trim();return val?`Q${Number(el.dataset.qaIndex)+1}: ${el.dataset.qaQuestion||''}\nA${Number(el.dataset.qaIndex)+1}: ${val}`:'';}).filter(Boolean):[];
  const extra=form.elements.answer.value.trim();
  const text=qaParts.length?(extra?[...qaParts,`补充说明：${extra}`].join('\n\n'):qaParts.join('\n\n')):extra;
  if(!runId||(form.dataset.kind!=='approval'&&!text)){if(form.dataset.kind!=='approval'&&!text)toast('请至少回答一个问题或填写补充信息。');return;}
  await control(form.dataset.kind==='approval'?'approve':'answer',{text,digest:form.dataset.digest},runId);
});
root.addEventListener('input',event=>{
  if(event.target.id==='rework-text'){const form=event.target.closest('form');if(form)reworkDraft(form.dataset.runId).text=event.target.value;}
  else if(event.target.id==='checkpoint-answer'){const form=event.target.closest('form');state.checkpointDrafts.set(form.dataset.key,event.target.value);}
  else if(event.target.matches?.('[data-qa-index]')){const form=event.target.closest('form');if(form)state.checkpointDrafts.set(`${form.dataset.key}:q:${event.target.dataset.qaIndex}`,event.target.value);}
});
root.addEventListener('focusout',event=>{if(inputDeferred&&event.target.closest('#fs-panel'))setTimeout(()=>{if(!$('#fs-panel').contains(document.activeElement))renderContent();},0);});
root.addEventListener('toggle',event=>{const el=event.target;if(el.matches('details[data-event-seq]')){const seq=Number(el.dataset.eventSeq);el.open?state.openEvents.add(seq):state.openEvents.delete(seq);}},true);
root.addEventListener('change',event=>{
  if(event.target.id==='rework-files'){const form=event.target.closest('#rework-form');if(form)void addReworkFiles(form.dataset.runId,event.target.files);return;}
  if(!event.target.matches?.('[data-plan-step]'))return;
  const form=event.target.closest('#plan-form');if(!form)return;
  const chip=event.target.closest('.fs-plan-chip');if(chip)chip.classList.toggle('is-selected',event.target.checked);
  const all=Array.from(form.querySelectorAll('[data-plan-step]'));
  const selected=all.filter(el=>el.checked).map(el=>el.value);
  state.planDrafts.set(form.dataset.key,selected);
  const counter=$('#plan-selected-count');if(counter)counter.textContent=`已选 ${selected.length} / ${all.length} 步`;
});
root.addEventListener('paste',event=>{
  const form=event.target.closest?.('#rework-form');if(!form)return;
  const files=Array.from(event.clipboardData?.items||[]).filter(item=>item.kind==='file'&&item.type.startsWith('image/')).map(item=>item.getAsFile()).filter(Boolean);
  if(files.length){event.preventDefault();void addReworkFiles(form.dataset.runId,files);}
});
root.addEventListener('dragover',event=>{const form=event.target.closest?.('#rework-form');if(form&&Array.from(event.dataTransfer?.types||[]).includes('Files')){event.preventDefault();form.classList.add('is-dragover');}});
root.addEventListener('dragleave',event=>{const form=event.target.closest?.('#rework-form');if(form&&!form.contains(event.relatedTarget))form.classList.remove('is-dragover');});
root.addEventListener('drop',event=>{const form=event.target.closest?.('#rework-form');if(!form)return;event.preventDefault();form.classList.remove('is-dragover');void addReworkFiles(form.dataset.runId,event.dataTransfer?.files);});
root.addEventListener('keydown',event=>{
  if(event.target.matches('[data-tab]')&&['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();const tabs=Array.from(root.querySelectorAll('[data-tab]'));let index=tabs.indexOf(event.target);index=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;tabs[index].click();tabs[index].focus();}
});
for(const dialog of root.querySelectorAll('dialog'))dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();}});
window.addEventListener('popstate',()=>{const id=runIdFromLocation(),stepId=stepIdFromLocation();if(id&&id!==state.selectedRunId){selectRun(id,{stepId});}else if(stepId&&stepId!==state.selectedStepId&&stepById(stepId)){state.selectedStepId=stepId;state.followCurrent=stepId===state.run?.currentStepId;const group=groupsFor(state.run).find(g=>g.steps.some(s=>s.id===stepId));if(group)state.expanded.add(group.name);render();}});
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

installMrStatusRefresh();
hydrateIcons();
try{
  // Fast path: load session + runs + target workflow immediately (<10ms) without blocking on CLI/skill inspection.
  const [session,runs]=await Promise.all([api('/api/session'),api('/api/runs')]);
  state.token=session.token||'';state.runs=Array.isArray(runs)?runs:[];state.ready=true;
  let savedId='';try{savedId=localStorage.getItem('flow.selectedRun')||'';const view=localStorage.getItem('flow.view');if(['flow','logs','artifacts'].includes(view))state.view=view;}catch{}
  const urlRunId=runIdFromLocation();
  const selected=urlRunId||savedId||state.runs[0]?.id;
  const initialStep=urlRunId?stepIdFromLocation():'';
  if(selected)await selectRun(selected,{stepId:initialStep});else render();
  connectEvents();
  void loadCapabilities().catch(()=>{});
}catch(error){setConnection(false);toast(error.message,true);$('#fs-panel').innerHTML=`<div class="fs-empty"><div class="fs-empty-mark">${icon('alert')}</div><h2>暂时无法连接</h2><p>${escape(error.message)}</p><button class="fs-button fs-primary" type="button" data-action="reload">重新连接</button></div>`;root.addEventListener('click',event=>{if(event.target.closest('[data-action="reload"]'))location.reload();});}
