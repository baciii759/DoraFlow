import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert.ok(a>=0&&b>a);return source.slice(a,b);}
const headerSource=section('function controls() {','function eventRows(');
const refreshSource=section('async function refreshSelected() {','async function refreshRunList() {');
const urlSource=section('function safeUrl(', 'function stepDisplayName(');
function run(overrides={}){
  return {id:'A',title:'需求',status:'running',currentStepId:'ci',workspacePath:'/repo',outputs:{},steps:[
    {id:'mr',status:'succeeded'},{id:'ci',status:'running'},{id:'changelog',status:'pending'},
  ],...overrides};
}
function harness(api=async()=>run()){
  const elements=new Map(),renders=[];
  const state={run:run(),runs:[],selectedRunId:'A',selectedStepId:'ci',followCurrent:true,busy:new Set(),expanded:new Set(),selecting:false};
  const context=vm.createContext({
    state,api,URL,encodeURIComponent,
    $:selector=>{if(!elements.has(selector))elements.set(selector,{hidden:false,textContent:'',innerHTML:'',style:{},setAttribute(){},querySelectorAll:()=>[]});return elements.get(selector);},
    replaceIfChanged:(element,markup)=>{element.innerHTML=markup;},
    icon:()=>'',escape:value=>String(value??'').replace(/[<>&"]/g,char=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[char])),
    basename:value=>value,textDate:()=>'',runLabels:{running:'正在执行',paused:'已暂停'},
    groupsFor:current=>[{name:'发布准备',steps:current.steps}],
    currentStep:()=>state.run.steps.find(step=>step.id===state.run.currentStepId),
    stepById:id=>state.run.steps.find(step=>step.id===id),rememberSelection(){},toast(){},
    render(){context.renderHeader();renders.push(state.selectedStepId);},
  });
  vm.runInContext(`${urlSource}\n${headerSource}\n${refreshSource}`,context);
  return {state,context,elements,renders,meta:()=>elements.get('#run-meta')?.innerHTML||''};
}

test('header exposes a safe current MR link next to the requirement links',()=>{
  const h=harness();
  const mrUrl='https://git.example/project/merge_requests/9?tab=changes&view=all';
  h.state.run=run({tapdUrl:'https://tapd.example/story/1',outputs:{mergeRequestUrl:mrUrl},mrStatus:{url:mrUrl,state:'merged',checkedAt:'2026-12-10T06:14:05.000Z'}});
  h.context.renderHeader();
  assert.match(h.meta(),/查看 TAPD.*<a class="fs-meta-pill" href="https:\/\/git.example\/project\/merge_requests\/9\?tab=changes&amp;view=all" target="_blank" rel="noopener noreferrer">查看 MR<span class="fs-mr-state" data-mr-state="merged">· 已合并<\/span>/);
  assert.doesNotMatch(h.meta(),/<\/a><span class="fs-mr-state"/);
  for(const value of [undefined,'','javascript:alert(1)','data:text/html,unsafe']){
    h.state.run=run({outputs:{mergeRequestUrl:value}});h.context.renderHeader();
    assert.doesNotMatch(h.meta(),/查看 MR/);
  }
});

test('legacy MR result is linked only while its current step is succeeded',()=>{
  const h=harness();
  const mr={id:'mr',status:'succeeded',result:{outputs:{mergeRequestUrl:'https://git.example/mr/8'}}};
  h.state.run=run({steps:[mr]});h.context.renderHeader();assert.match(h.meta(),/https:\/\/git.example\/mr\/8/);
  mr.status='pending';h.context.renderHeader();assert.doesNotMatch(h.meta(),/查看 MR/);
  mr.status='succeeded';mr.result.outputs.mergeRequestUrl='javascript:alert(1)';h.context.renderHeader();assert.doesNotMatch(h.meta(),/查看 MR/);
});

test('refresh shows the newly synchronized MR and retains a CI report when the workflow pauses',async()=>{
  const updated=run({status:'paused',currentStepId:'changelog',outputs:{mergeRequestUrl:'https://git.example/mr/10'},steps:[{id:'mr',status:'succeeded'},{id:'ci',status:'succeeded'},{id:'changelog',status:'pending'}]});
  const h=harness(async()=>updated);
  await h.context.refreshSelected();
  assert.match(h.meta(),/href="https:\/\/git.example\/mr\/10"/);
  assert.equal(h.state.selectedStepId,'ci');
  assert.equal(h.state.followCurrent,false);
  assert.deepEqual(h.renders,['ci']);
  await h.context.refreshSelected();
  assert.equal(h.state.selectedStepId,'ci');
});

test('a CI refresh respects a manual step choice made while the result is loading',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;});
  const h=harness(async()=>pending);
  const refreshing=h.context.refreshSelected();
  h.state.selectedStepId='mr';h.state.followCurrent=false;
  finish(run({status:'paused',currentStepId:'changelog',steps:[{id:'mr',status:'succeeded'},{id:'ci',status:'succeeded'},{id:'changelog',status:'pending'}]}));
  await refreshing;
  assert.equal(h.state.selectedStepId,'mr');
  assert.equal(h.state.followCurrent,false);
});

test('a delayed CI result cannot replace a different selected requirement or its MR link',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;});
  const h=harness(async()=>pending);
  const refreshing=h.context.refreshSelected();
  h.state.run=run({id:'B',outputs:{mergeRequestUrl:'https://git.example/mr/B'}});h.state.selectedRunId='B';h.context.renderHeader();
  finish(run({status:'paused',currentStepId:'changelog',outputs:{mergeRequestUrl:'https://git.example/mr/A'}}));
  await refreshing;
  assert.equal(h.state.run.id,'B');
  assert.match(h.meta(),/https:\/\/git.example\/mr\/B/);
  assert.doesNotMatch(h.meta(),/https:\/\/git.example\/mr\/A/);
});
