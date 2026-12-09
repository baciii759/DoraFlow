import test from 'node:test';
import assert from 'node:assert/strict';
import { RequirementsModel, matchesFilter, progress, workflowHref, createHistoryLiveUpdates } from '../public/requirements.js';

const response=(data,status=200)=>({ok:status>=200&&status<300,status,json:async()=>data});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('status views keep archives separate and progress uses actual settled steps',()=>{
  assert.equal(matchesFilter({status:'running'},'active'),true);
  assert.equal(matchesFilter({status:'awaiting_input'},'attention'),true);
  assert.equal(matchesFilter({status:'completed'},'completed'),true);
  assert.equal(matchesFilter({status:'running',archived:true},'active'),false);
  assert.equal(matchesFilter({status:'completed',archived:true},'all'),false);
  assert.equal(matchesFilter({status:'completed',archived:true},'archived'),true);
  assert.deepEqual(progress({steps:[{status:'succeeded'},{status:'skipped'},{status:'awaiting_input'}]}),{total:3,settled:2});
  assert.equal(workflowHref('requirement-A'),'/requirements/requirement-A');
});

test('an older search response cannot replace a newer search result',async()=>{
  const first=deferred(),second=deferred();
  const model=new RequirementsModel({fetcher:url=>url.includes('query=first')?first.promise:second.promise});
  const a=model.load('first'),b=model.load('second');
  second.resolve(response([{id:'B',title:'第二个需求'}]));await b;
  first.resolve(response([{id:'A',title:'第一个需求'}]));await a;
  assert.equal(model.query,'second');assert.equal(model.runs[0].id,'B');assert.equal(model.loading,false);
});

test('archive keeps the original requirement target while another view is selected',async()=>{
  const session=deferred(),calls=[];
  const model=new RequirementsModel({fetcher:async(url,options={})=>{
    calls.push({url,options});
    if(url==='/api/session')return session.promise;
    if(options.method==='POST')return response({id:'A',archived:true});
    return response([{id:'B',title:'另一个需求'}]);
  }});
  model.runs=[{id:'A'}];const action=model.control('A','archive');
  model.query='B';model.runs=[{id:'B'}];
  session.resolve(response({token:'session-token'}));await action;
  const writes=calls.filter(call=>call.options.method==='POST');
  assert.equal(writes.length,1);assert.equal(writes[0].url,'/api/runs/A/control');
  assert.deepEqual(JSON.parse(writes[0].options.body),{action:'archive'});
  assert.equal(model.runs[0].id,'B');assert.equal(model.pending.size,0);
});

test('a restarted service session is refreshed once before retrying the same archive',async()=>{
  const calls=[];let sessions=0,writes=0;
  const model=new RequirementsModel({fetcher:async(url,options={})=>{
    calls.push({url,options});
    if(url==='/api/session')return response({token:++sessions===1?'old-token':'new-token'});
    if(options.method==='POST')return ++writes===1?response({error:'页面会话已失效'},403):response({id:'A',archived:true});
    return response([]);
  }});
  await model.control('A','archive');
  const posts=calls.filter(call=>call.options.method==='POST');
  assert.equal(sessions,2);assert.equal(posts.length,2);
  assert.equal(posts[0].url,posts[1].url);
  assert.equal(posts[0].options.headers['X-Flow-Token'],'old-token');
  assert.equal(posts[1].options.headers['X-Flow-Token'],'new-token');
});

test('repeated clicks do not dispatch duplicate writes while an archive is pending',async()=>{
  const write=deferred();let writes=0;
  const model=new RequirementsModel({fetcher:async(url,options={})=>{
    if(url==='/api/session')return response({token:'token'});
    if(options.method==='POST'){writes++;return write.promise;}
    return response([]);
  }});
  const first=model.control('A','archive');await tick();
  assert.equal(await model.control('A','archive'),false);
  assert.equal(writes,1);
  write.resolve(response({id:'A',archived:true}));await first;
  assert.equal(model.pending.size,0);
});

test('a failed refresh retains already loaded history and reports the connection failure',async()=>{
  let failed=false;
  const model=new RequirementsModel({fetcher:async()=>{if(failed)throw new Error('offline');return response([{id:'A',title:'已保存需求'}]);}});
  await model.load();failed=true;await model.load();
  assert.equal(model.runs[0].id,'A');assert.match(model.error,/无法连接本机服务/);assert.equal(model.loading,false);
});

class FakeEvents {
  constructor(){this.handlers=new Map();this.closed=false;}
  addEventListener(name,handler){if(!this.handlers.has(name))this.handlers.set(name,new Set());this.handlers.get(name).add(handler);}
  removeEventListener(name,handler){this.handlers.get(name)?.delete(handler);}
  emit(name,event={}){for(const handler of this.handlers.get(name)||[])handler(event);}
  close(){this.closed=true;}
}

test('BFCache restore opens a new stream and immediately synchronizes history and session',async()=>{
  const page=new FakeEvents(),sources=[];let sessions=0,lists=0,pauses=0;
  const live=createHistoryLiveUpdates({eventTarget:page,createSource:()=>{const source=new FakeEvents();sources.push(source);return source;},refreshSession:()=>{sessions++;},refreshList:()=>{lists++;},onPause:()=>{pauses++;}});
  try{
    live.connect();sources[0].emit('ready');await tick();
    assert.equal(sessions,1);assert.equal(lists,1);
    page.emit('pagehide',{persisted:true});assert.equal(sources[0].closed,true);assert.equal(pauses,1);
    page.emit('pageshow',{persisted:true});await tick();
    assert.equal(sources.length,2);assert.equal(sources[1].closed,false);assert.equal(sessions,2);assert.equal(lists,2);
    sources[0].emit('ready');await tick();assert.equal(sessions,2);assert.equal(lists,2);
    sources[1].emit('ready');await tick();assert.equal(sessions,3);assert.equal(lists,3);
  }finally{live.dispose();}
});

test('ordinary pageshow does not create duplicate streams or refresh loops',async()=>{
  const page=new FakeEvents(),sources=[];let lists=0;
  const live=createHistoryLiveUpdates({eventTarget:page,createSource:()=>{const source=new FakeEvents();sources.push(source);return source;},refreshSession:()=>{},refreshList:()=>{lists++;}});
  try{
    live.connect();page.emit('pageshow',{persisted:false});await tick();
    assert.equal(sources.length,1);assert.equal(lists,0);
    page.emit('beforeunload');assert.equal(sources[0].closed,true);
    page.emit('pageshow',{persisted:true});await tick();assert.equal(sources.length,2);assert.equal(lists,1);
  }finally{live.dispose();}
});

test('a pre-navigation session response cannot overwrite the restored page session',async()=>{
  const old=deferred(),fresh=deferred();let calls=0;
  const model=new RequirementsModel({fetcher:()=>++calls===1?old.promise:fresh.promise});
  const before=model.session(),after=model.session(true);
  fresh.resolve(response({token:'restored-session'}));await after;
  old.resolve(response({token:'old-session'}));await before;
  assert.equal(model.token,'restored-session');assert.equal(await model.session(),'restored-session');assert.equal(calls,2);
});

test('the default fetcher preserves the browser global receiver for list and session requests',async()=>{
  const original=globalThis.fetch,calls=[];
  globalThis.fetch=async function(url,options){
    assert.equal(this,globalThis,'native browser fetch must receive the window/global receiver');
    calls.push({url,options});
    return url==='/api/session'?response({token:'browser-session'}):response([{id:'A',title:'浏览器需求'}]);
  };
  try{
    const model=new RequirementsModel();
    await model.load();await model.session();
    assert.equal(model.runs[0].id,'A');assert.equal(model.token,'browser-session');assert.equal(model.error,'');assert.equal(calls.length,2);
  }finally{globalThis.fetch=original;}
});
