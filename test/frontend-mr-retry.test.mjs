import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert.ok(a>=0&&b>a);return source.slice(a,b);}
const retrySource=section('function mrRetryMarkup(', 'function stepDetailMarkup(');
const checkpointSource=section('function checkpointMarkup(', 'function mrRetryMarkup(');
const controlSource=section('async function control(', 'function openDialog(');
const clickSource=section("root.addEventListener('click',async event=>{", "root.addEventListener('submit',async event=>{");
function run(id='A',status='awaiting_input'){
  return {id,status,currentStepId:'mr',steps:[{id:'mr',name:'发布分支 MR',status:'awaiting_input'}],checkpoint:{kind:'approval',stepId:'mr',digest:'preview-A',targetBranch:'release_20261210'}};
}
function harness(api=async()=>run()){
  const handlers={},renders=[],notices=[];
  const state={run:run(),selectedRunId:'A',busy:new Set(),selecting:false,checkpointDrafts:new Map(),expanded:new Set(),selectedStepId:'mr'};
  const context=vm.createContext({
    state,api,root:{addEventListener:(type,fn)=>{handlers[type]=fn;}},
    renderHeader(){},renderContent:()=>renders.push('content'),render:()=>renders.push('all'),refreshRunList:async()=>{},
    currentStep:()=>state.run.steps.find(step=>step.id===state.run.currentStepId),
    groupsFor:current=>[{name:'发布准备',steps:current.steps}],rememberSelection(){},
    toast:message=>notices.push(message),icon:()=>'',escape:value=>String(value??''),
    checkpointKey:current=>`${current.id}:${current.checkpoint.digest}`,
    extractRecommendedBranch:checkpoint=>checkpoint.targetBranch,
  });
  vm.runInContext(`${retrySource}\n${checkpointSource}\n${controlSource}\n${clickSource}`,context);
  return {state,context,handlers,renders,notices};
}

test('MR retry is available at a current inactive MR step, including target confirmation',()=>{
  const h=harness();
  for(const status of ['awaiting_input','paused','failed','interrupted']){
    const current=run('A',status),markup=h.context.mrRetryMarkup(current,current.steps[0]);
    assert.match(markup,/重试此步骤/);
    assert.match(markup,/data-control="retry" data-run-id="A" data-step-id="mr" data-digest="preview-A"/);
    assert.doesNotMatch(markup,/disabled/);
  }
  const current=run();
  h.state.busy.add('A');
  assert.match(h.context.mrRetryMarkup(current,current.steps[0]),/disabled/);
  assert.match(h.context.checkpointMarkup(current),/type="submit"[^>]*disabled/);
  h.state.busy.clear();h.state.selecting=true;
  assert.match(h.context.mrRetryMarkup(current,current.steps[0]),/disabled/);
  assert.match(h.context.checkpointMarkup(current),/type="submit"[^>]*disabled/);
});

test('running, archived and historical MR steps do not offer retry',()=>{
  const h=harness();
  for(const status of ['running','queued','draft','completed','canceled']){
    const current=run('A',status);
    assert.equal(h.context.mrRetryMarkup(current,current.steps[0]),'');
  }
  for(const overrides of [{archived:true},{currentStepId:'ci'}]){
    const current={...run(),...overrides};
    assert.equal(h.context.mrRetryMarkup(current,current.steps[0]),'');
  }
  for(const status of ['succeeded','skipped'])assert.equal(h.context.mrRetryMarkup(run(),{id:'mr',status}),'');
  assert.equal(h.context.mrRetryMarkup(run(),{id:'develop',status:'failed'}),'');
});

test('retry carries the rendered requirement and preview, suppresses duplicates and preserves another selection',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;}),posts=[];
  const h=harness(async(url,options)=>{posts.push({url,body:JSON.parse(JSON.stringify(options.body))});return pending;});
  h.state.run=run('B');h.state.selectedRunId='B';
  const button={disabled:false,dataset:{control:'retry',runId:'A',stepId:'mr',digest:'preview-A'}};
  const event={target:{closest:()=>button}};
  const submitting=h.handlers.click(event);
  await h.handlers.click(event);
  assert.deepEqual(posts,[{url:'/api/runs/A/control',body:{action:'retry',stepId:'mr',digest:'preview-A'}}]);
  assert.equal(h.state.busy.has('A'),true);
  assert.ok(h.renders.includes('content'));
  finish(run('A','queued'));await submitting;
  assert.equal(h.state.run.id,'B');
  assert.equal(h.state.selectedRunId,'B');
  assert.equal(h.state.busy.size,0);
});
