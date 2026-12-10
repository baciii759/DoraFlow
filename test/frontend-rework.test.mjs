import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert.ok(a>=0&&b>a);return source.slice(a,b);}
const reworkSource=section('const REWORK_MAX_FILES=', 'function checkpointKey(');
const controlSource=section('async function control(', 'function openDialog(');
const submitSource=section("root.addEventListener('submit',async event=>{", "root.addEventListener('input',event=>{");
const attachmentSource=section('function isImageAttachment(', 'function inlineText(');
const attachmentRoutingSource=section('function intakeStepId(', 'function extractRecommendedBranch(');
function run(id='A',status='awaiting_input'){
  return {id,status,currentStepId:'mr',outputs:{branch:'codex/original'},steps:[{id:'develop',status:'succeeded'},{id:'push',status:'succeeded'},{id:'mr',status:'awaiting_input'}]};
}
function harness(api=async()=>run()){
  const handlers={},notices=[],renders=[];
  const state={run:run(),selectedRunId:'A',busy:new Set(),reworkDrafts:new Map(),expanded:new Set(),selectedStepId:'develop',selecting:false};
  class Reader {
    readAsDataURL(file){this.result=`data:${file.type||'application/octet-stream'};base64,${Buffer.from(file.contents||'content').toString('base64')}`;queueMicrotask(()=>this.onload());}
  }
  const context=vm.createContext({
    state,api,FileReader:Reader,root:{addEventListener:(type,fn)=>{handlers[type]=fn;}},
    renderHeader(){},renderContent:()=>renders.push('content'),render:()=>renders.push('all'),refreshRunList:async()=>{},
    currentStep:()=>state.run.steps.find(step=>step.id===state.run.currentStepId),
    groupsFor:current=>[{name:'development',steps:current.steps}],rememberSelection(){},
    toast:message=>notices.push(message),$:()=>({focus(){}}),formatBytes:size=>`${size} B`,
    icon:()=>'',escape:value=>String(value??'').replace(/[<>&"]/g,char=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[char])),
  });
  vm.runInContext(`${attachmentSource}\n${attachmentRoutingSource}\n${reworkSource}\n${controlSource}\n${submitSource}`,context);
  return {state,context,handlers,notices,renders};
}
function form(id,text=''){return {id:'rework-form',dataset:{runId:id},elements:{feedback:{value:text}}};}

test('return entrance allows completed workflows and requires pausing active workflows',()=>{
  const h=harness();
  assert.equal(h.context.canReturnToDevelop(run()),true);
  assert.equal(h.context.canReturnToDevelop({...run(),status:'completed',currentStepId:''}),true);
  assert.equal(h.context.canReturnToDevelop({...run(),archived:true}),false);
  assert.equal(h.context.canReturnToDevelop(run('A','canceled')),false);
  assert.equal(h.context.canReturnToDevelop({...run(),currentStepId:'develop'}),false);
  const markup=h.context.reworkMarkup(run('A','running'));
  assert.match(markup,/请先暂停流程/);
  assert.match(markup,/data-action="rework-open"[^>]*disabled/);
});

test('feedback submission remains bound to its original workflow after selection changes',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve;});const posts=[];
  const h=harness(async(url,options)=>{posts.push({url,body:JSON.parse(JSON.stringify(options.body))});return pending;});
  const draft=h.context.reworkDraft('A');draft.open=true;draft.files.push({id:1,name:'failure.png',mediaType:'image/png',dataBase64:'aW1hZ2U=',size:5});
  const submitting=h.handlers.submit({preventDefault(){},target:form('A','fix validation')});
  h.state.run=run('B');h.state.selectedRunId='B';h.context.reworkDraft('B').text='Keep B';
  finish({...run('A','queued'),currentStepId:'develop'});await submitting;
  assert.deepEqual(posts,[{url:'/api/runs/A/control',body:{action:'return_to_develop',text:'fix validation',attachments:[{name:'failure.png',mediaType:'image/png',dataBase64:'aW1hZ2U='}]}}]);
  assert.equal(h.state.run.id,'B');
  assert.equal(h.state.reworkDrafts.has('A'),false);
  assert.equal(h.context.reworkDraft('B').text,'Keep B');
});

test('request failure preserves feedback and attachments, with no duplicate write while pending',async()=>{
  let fail;const pending=new Promise((_resolve,reject)=>{fail=reject;});let writes=0;
  const h=harness(async()=>{writes++;return pending;});
  const draft=h.context.reworkDraft('A');draft.open=true;draft.files.push({name:'log.txt',mediaType:'text/plain',dataBase64:'bG9n',size:3});
  const event={preventDefault(){},target:form('A','Original feedback')};
  const first=h.handlers.submit(event);await h.handlers.submit(event);assert.equal(writes,1);
  fail(new Error('Service unavailable'));await first;
  assert.equal(h.context.reworkDraft('A').text,'Original feedback');
  assert.equal(h.context.reworkDraft('A').files.length,1);
  assert.equal(h.context.reworkDraft('A').open,true);
  assert.equal(h.state.busy.size,0);
  assert.deepEqual(h.notices,['Service unavailable']);
});

test('empty feedback cannot submit while attachments can be submitted alone',async()=>{
  const posts=[];const h=harness(async(_url,options)=>{posts.push(options.body);return {...run('A','queued'),currentStepId:'develop'};});
  await h.handlers.submit({preventDefault(){},target:form('A','  ')});
  assert.equal(posts.length,0);assert.match(h.context.reworkDraft('A').error,/请填写修改意见/);
  h.context.reworkDraft('A').files.push({name:'case.md',mediaType:'text/markdown',dataBase64:'Y2FzZQ==',size:4});
  await h.handlers.submit({preventDefault(){},target:form('A','')});
  assert.equal(posts.length,1);assert.equal(posts[0].text,'');
  assert.equal(h.state.selectedStepId,'develop');assert.equal(h.state.followCurrent,true);
});

test('file input accepts documents and images, rejects unsupported and oversized uploads',async()=>{
  const h=harness();
  await h.context.addReworkFiles('A',[
    {name:'note.md',size:4,contents:'note'},
    {name:'screen.png',size:5,type:'image/png'},
    {name:'script.exe',size:10},
    {name:'large.pdf',size:8*1024*1024+1},
  ]);
  const draft=h.context.reworkDraft('A');
  assert.equal(draft.files.length,2);assert.equal(draft.files[0].mediaType,'text/markdown');
  assert.equal(draft.files[0].dataBase64,'bm90ZQ==');assert.match(draft.error,/script\.exe/);assert.match(draft.error,/8 MB/);
  assert.equal(draft.reading,false);
  draft.open=true;draft.text='<img onerror="bad">';
  const markup=h.context.reworkMarkup(h.state.run);
  assert.match(markup,/&lt;img/);assert.match(markup,/data-action="rework-preview"/);
  assert.match(markup,/fs-file-preview/);assert.match(markup,/codex\/original/);
});

test('feedback upload respects both count and combined size limits',async()=>{
  const h=harness();const draft=h.context.reworkDraft('A');
  await h.context.addReworkFiles('A',Array.from({length:9},(_,i)=>({name:`case-${i}.txt`,size:1})));
  assert.equal(draft.files.length,8);assert.match(draft.error,/最多添加 8/);
  draft.files=[];
  await h.context.addReworkFiles('A',Array.from({length:4},(_,i)=>({name:`case-${i}.pdf`,size:8*1024*1024})));
  assert.equal(draft.files.length,3);assert.match(draft.error,/24 MB/);
});

test('revision attachments stay under development, including records created before step metadata',()=>{
  const h=harness();
  const workflow={...run(),steps:[{id:'create',status:'succeeded'},{id:'clarify',status:'succeeded'},...run().steps],revisions:[{attachmentIds:['legacy-revision']}],attachments:[
    {id:'intake',source:'intake'},
    {id:'revision',source:'revision',stepId:'develop'},
    {id:'legacy-revision'},
    {id:'source-only-revision',source:'revision'},
    {id:'nested-metadata',metadata:{stepId:'develop'}},
    {id:'explicit-step',source:'revision',stepId:'mr'},
  ]};
  assert.deepEqual(Array.from(h.context.attachmentsForStep(workflow,'develop'),item=>item.id),['revision','legacy-revision','source-only-revision','nested-metadata']);
  assert.deepEqual(Array.from(h.context.attachmentsForStep(workflow,'create'),item=>item.id),['intake']);
  assert.deepEqual(Array.from(h.context.attachmentsForStep(workflow,'mr'),item=>item.id),['explicit-step']);
  workflow.steps[0].status='skipped';
  assert.deepEqual(Array.from(h.context.attachmentsForStep(workflow,'clarify'),item=>item.id),['intake']);
  assert.deepEqual(Array.from(h.context.attachmentsForStep(workflow,'create'),item=>item.id),[]);
});
