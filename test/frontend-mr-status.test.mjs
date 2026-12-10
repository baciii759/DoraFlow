import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert.ok(a>=0&&b>a,`Missing boundary ${start}`);return source.slice(a,b);}
const headerHelpers=section('function currentMrUrl(', 'function renderHeader(');
const liveMarkup=section('function mrStatusMarkup(', 'function stepDetailMarkup(');
const detailMarkup=section('function stepDetailMarkup(', 'function renderContent(');
const refreshSource=section('const mrStatusRequests=', 'function installMrStatusRefresh(');
const installSource=section('function installMrStatusRefresh(', 'async function control(');
const url='https://git.example/project/merge_requests/2083';
const checkedAt='2026-12-10T06:14:05.000Z';
function run(id='A',overrides={}){
  return {id,status:'paused',currentStepId:'changelog',outputs:{mergeRequestUrl:url,headSha:'current-sha'},steps:[
    {id:'mr',name:'发布分支 MR',status:'succeeded'},
    {id:'ci',name:'CI 检查结果',status:'succeeded',result:{summary:'必要检查 1/1 通过；MR 未合并。',details:'查询时 MR 保持 opened。',evidence:[{label:'原检查',value:'success'}]}},
    {id:'changelog',status:'pending'},
  ],...overrides};
}
function harness(api=async()=>run()){
  const state={run:run(),selectedRunId:'A',selectedStepId:'ci',ready:true,selecting:false,busy:new Set()};
  const renders=[],notices=[],listeners={},now={value:Date.parse(checkedAt)+120_000};
  class Clock extends Date {static now(){return now.value;}}
  const context=vm.createContext({
    state,api,Date:Clock,URL,encodeURIComponent,
    window:{addEventListener:(type,fn)=>{listeners[type]=fn;}},
    document:{hidden:false,addEventListener:(type,fn)=>{listeners[type]=fn;}},
    setInterval(){},
    safeUrl:value=>{try{const parsed=new URL(String(value));return ['http:','https:'].includes(parsed.protocol)?parsed.href:'';}catch{return '';}},
    escape:value=>String(value??'').replace(/[<>&\"]/g,char=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[char])),
    icon:()=>'',textDate:()=> '12/10',clock:()=> '14:14:05',
    renderHeader(){},renderContent(){},render:()=>renders.push(state.run?.id),toast:message=>notices.push(message),
    latestResult:step=>step.result,groupsFor:current=>[{name:'发布准备',steps:current.steps}],stepDisplayName:step=>step.name,
    stepDescriptions:{},stepLabels:{succeeded:'已完成'},mrRetryMarkup:()=>'',contextMarkup:()=>'',
    markdown:value=>String(value),linkifyText:value=>String(value),checkpointMarkup:()=>'',reworkMarkup:()=>'',
  });
  vm.runInContext(`${headerHelpers}\n${liveMarkup}\n${detailMarkup}\n${refreshSource}\n${installSource}`,context);
  return {state,context,renders,notices,listeners,now};
}
function deferred(){let resolve,reject;const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});return {promise,resolve,reject};}

test('merged MR status replaces the current CI claim while retaining its original report as collapsed history',()=>{
  const h=harness();
  h.state.run.mrStatus={url,state:'merged',checkedAt,sourceSha:'current-sha',ciState:'success',mergeCommitSha:'8778989f207f233d',targetBranch:'release_20261210'};
  const markup=h.context.stepDetailMarkup(h.state.run,h.state.run.steps[1]);
  assert.match(markup,/MR 已合并/);
  assert.match(markup,/最近同步：12\/10 14:14:05/);
  assert.match(markup,/必要检查已通过/);
  assert.match(markup,/<details class="fs-ci-history"><summary>上次 CI 检查报告<\/summary>/);
  assert.ok(markup.indexOf('MR 已合并')<markup.indexOf('MR 未合并'));
  assert.ok(markup.indexOf('<details class="fs-ci-history">')<markup.indexOf('MR 未合并'));
  assert.doesNotMatch(markup,/<details class="fs-ci-history" open/);
  assert.equal(h.state.run.status,'paused');
  assert.equal(h.state.run.currentStepId,'changelog');
});

test('a status from a previous MR or source SHA cannot appear as the current successful check',()=>{
  const h=harness();
  h.state.run.mrStatus={url:'https://git.example/other/merge_requests/1',state:'merged',checkedAt,sourceSha:'current-sha',ciState:'success'};
  assert.equal(h.context.currentMrStatus(h.state.run),null);
  assert.doesNotMatch(h.context.mrStatusMarkup(h.state.run),/MR 已合并|必要检查已通过/);
  h.state.run.mrStatus={url,state:'opened',checkedAt,sourceSha:'old-sha',ciState:'success'};
  assert.doesNotMatch(h.context.mrStatusMarkup(h.state.run),/必要检查已通过/);
  assert.match(h.context.mrStatusMarkup(h.state.run),/源提交已更新/);
  h.state.run.outputs={};h.state.run.steps[0].status='pending';
  assert.equal(h.context.mrStatusMarkup(h.state.run),'');
});

test('refresh is bound to its original requirement and cannot overwrite another selection or workflow progress',async()=>{
  const request=deferred(),posts=[];
  const h=harness(async(path,options)=>{posts.push({path,body:options.body});return request.promise;});
  const refreshing=h.context.refreshMrStatus({force:true});
  h.state.run=run('B');h.state.selectedRunId='B';
  request.resolve(run('A',{status:'running',currentStepId:'ci',mrStatus:{url,state:'merged',checkedAt}}));
  await refreshing;
  assert.equal(posts.length,1);
  assert.equal(posts[0].path,'/api/runs/A/mr-status');
  assert.equal(posts[0].body.force,true);
  assert.equal(h.state.run.id,'B');
  assert.equal(h.state.run.mrStatus,undefined);
  assert.deepEqual(h.renders,[]);
});

test('refresh applies only newer MR metadata and preserves a concurrent workflow update',async()=>{
  const request=deferred();const h=harness(async()=>request.promise);
  const refreshing=h.context.refreshMrStatus({force:true});
  h.state.run.status='awaiting_input';h.state.run.currentStepId='changelog';
  request.resolve(run('A',{status:'paused',currentStepId:'ci',mrStatus:{url,state:'merged',checkedAt,sourceSha:'current-sha'}}));
  await refreshing;
  assert.equal(h.state.run.status,'awaiting_input');
  assert.equal(h.state.run.currentStepId,'changelog');
  assert.equal(h.state.run.mrStatus.state,'merged');
  const older=deferred();h.context.api=async()=>older.promise;
  const next=h.context.refreshMrStatus({force:true});
  h.state.run.mrStatus={url,state:'merged',checkedAt:'2026-12-10T06:20:00.000Z'};
  older.resolve(run('A',{mrStatus:{url,state:'opened',checkedAt}}));await next;
  assert.equal(h.state.run.mrStatus.state,'merged');
});

test('automatic refresh is throttled, skipped while hidden, and never dispatches duplicate or workflow control writes',async()=>{
  const request=deferred(),posts=[];
  const h=harness(async(path,options)=>{posts.push({path,body:options.body});return request.promise;});
  h.context.maybeRefreshMrStatus();h.context.maybeRefreshMrStatus();
  await h.context.refreshMrStatus({force:true});
  assert.equal(posts.length,1);
  request.resolve(run('A',{mrStatus:{url,refreshing:true}}));
  await new Promise(resolve=>setImmediate(resolve));
  h.state.run.mrStatus={url,state:'opened',checkedAt:new Date(h.now.value).toISOString()};
  h.context.maybeRefreshMrStatus();assert.equal(posts.length,1);
  h.now.value+=120_000;h.context.document.hidden=true;h.context.maybeRefreshMrStatus();assert.equal(posts.length,1);
  h.context.document.hidden=false;h.state.run.mrStatus={url,state:'merged',checkedAt};h.context.maybeRefreshMrStatus();assert.equal(posts.length,1);
  assert.ok(posts.every(post=>post.path.endsWith('/mr-status')));
});

test('returning to the visible page forces a fresh query after 15 seconds without bypassing duplicate guards',async()=>{
  const posts=[];let finish;
  const h=harness(async(path,options)=>{
    posts.push({path,force:options.body.force});
    if(posts.length===2)return new Promise(resolve=>{finish=resolve;});
    return run('A',{mrStatus:{url,state:'opened',checkedAt:new Date(h.now.value).toISOString()}});
  });
  h.context.installMrStatusRefresh();
  await h.context.refreshMrStatus({force:true});
  h.now.value+=14_999;h.listeners.focus();h.listeners.visibilitychange();
  assert.equal(posts.length,1);
  h.now.value+=1;h.listeners.focus();h.listeners.visibilitychange();
  assert.equal(posts.length,2);
  assert.equal(posts[1].force,true);
  assert.equal(posts[1].path,'/api/runs/A/mr-status');
  h.now.value+=20_000;h.listeners.focus();
  assert.equal(posts.length,2);
  finish(run('A',{mrStatus:{url,state:'opened',checkedAt:new Date(h.now.value).toISOString()}}));
  await new Promise(resolve=>setImmediate(resolve));
  h.context.maybeRefreshMrStatus();assert.equal(posts.length,2);
  h.now.value+=20_000;h.context.document.hidden=true;h.listeners.visibilitychange();
  assert.equal(posts.length,2);
  h.context.document.hidden=false;h.state.run.mrStatus={url,state:'merged',checkedAt};h.listeners.focus();
  assert.equal(posts.length,2);
});

test('failed sync retains the previous state with a visible stale notice and permits a manual retry',async()=>{
  const h=harness(async()=>{throw new Error('查询暂不可用');});
  h.state.run.mrStatus={url,state:'opened',checkedAt,sourceSha:'current-sha',ciState:'success'};
  await h.context.refreshMrStatus({force:true});
  const markup=h.context.mrStatusMarkup(h.state.run);
  assert.match(markup,/MR 未合并/);
  assert.match(markup,/查询暂不可用/);
  assert.match(markup,/当前显示上次同步结果/);
  assert.equal(h.state.run.status,'paused');
  assert.equal(h.state.run.mrStatus.refreshing,false);
  assert.deepEqual(h.notices,['查询暂不可用']);
});
