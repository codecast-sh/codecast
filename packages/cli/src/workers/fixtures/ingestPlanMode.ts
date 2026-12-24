import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {SyncService} from '../../syncService.js';
import {planModeSynced,planModeVersions,loadPlanModeCache} from '../../planMode/state.js';
const backend=path.resolve(import.meta.dir,'../../../../convex/convex');
const {convexTest}=await import(Bun.resolveSync('convex-test',backend));
const {api}=await import(path.join(backend,'_generated/api.js'));
const {allModules}=await import(path.join(backend,'testModules.testkit.ts'));
const schema=(await import(path.join(backend,'schema.ts'))).default;
const {hashToken}=await import(path.join(backend,'apiTokens.ts'));

// ExitPlanMode versions through the daemon's real ingest and the server's real docs.create (convex-test).
export async function planReplay({d,home,getPosition,setPosition,claudeLine}:any) {
  const t=convexTest(schema,allModules);
  const user=await t.run(async (ctx:any)=>{
    const u=await ctx.db.insert('users',{name:'Riley'});
    await ctx.db.insert('api_tokens',{user_id:u,token_hash:await hashToken('plan-token'),name:'mac',created_at:Date.now(),last_used_at:Date.now()});
    return u;
  });
  const creates:any[]=[],sent:any[]=[];
  const planService:any={apiToken:'plan-token',throttle:async()=>{},guarded:async(run:()=>Promise<unknown>)=>run(),mutate:async(name:string,args:any)=>{
    assert.equal(name,'docs:create');creates.push(args);
    return t.mutation(api.docs.create,args);
  }};
  const sync:any=new Proxy({
    syncPlanFromPlanMode:(p:any)=>SyncService.prototype.syncPlanFromPlanMode.call(planService,p),
    offloadImages:async()=>{},
    addMessages:async(p:any)=>{sent.push(p);return {ids:p.messages.map((_:any,i:number)=>String(i))};},
  },{get:(target,key)=>key in target?(target as any)[key]:async()=>true});
  const cache:any={},pending:any={};
  const queue:any={hasPendingConversation:()=>false,getPendingOperations:()=>[],add:()=> 'memory-only'};
  const run=(p:string,id:string)=>d.processSessionFile(p,id,home,sync,user,undefined,cache,queue,pending,{},()=>{});
  const mk=async(id:string,conversation?:string)=>{
    cache[id]=conversation??await t.run((ctx:any)=>ctx.db.insert('conversations',{user_id:user,agent_type:'claude_code',session_id:id,started_at:Date.now(),updated_at:Date.now(),message_count:0,status:'active'}));
    return path.join(home,id+'.jsonl');
  };
  const exit=(id:string,n:number,input:object)=>JSON.stringify({type:'assistant',uuid:`${id}-a${n}`,message:{role:'assistant',content:[{type:'tool_use',id:`${id}-t${n}`,name:'ExitPlanMode',input}]}})+'\n';
  const plan=(title:string)=>`# ${title}\n\nGoal: ${title}.\n\n- step one\n- step two\n`;
  const rows=(table:string)=>t.run((ctx:any)=>ctx.db.query(table).collect());
  const docOf=async(session:string)=>(await rows('docs')).find((x:any)=>x.source_file===`plan-mode/${cache[session]}.md`);
  const review:any={};

  // 1. a first version makes one doc and one plan, and tells no one
  const a=await mk('plan-a');
  fs.writeFileSync(a,claudeLine('a-user','plan please')+exit('plan-a',1,{plan:plan('One')}));
  await run(a,'plan-a');
  assert.equal((await rows('docs')).length,1);assert.equal((await rows('plans')).length,1);
  const planId=(await rows('plans'))[0]._id,shortId=(await rows('plans'))[0].short_id;
  assert.equal(creates.length,1);assert.equal(creates[0].source_file,`plan-mode/${cache['plan-a']}.md`);
  assert.equal(planModeSynced.has('plan-a'),true);
  review.first=true;

  // 2. later versions replace the doc's text through the same plan
  for(const [n,title] of [[2,'Two'],[3,'One']] as const){
    fs.appendFileSync(a,exit('plan-a',n,{plan:plan(title)}));
    await run(a,'plan-a');
  }
  assert.equal((await rows('docs')).length,1);assert.equal((await rows('plans')).length,1);
  assert.equal((await docOf('plan-a')).content,plan('One'));
  assert.equal((await rows('plans'))[0]._id,planId);assert.equal(creates.length,3);
  review.versions=true;

  // 3. two versions in one read send the newest only
  fs.appendFileSync(a,exit('plan-a',4,{plan:plan('Four')})+exit('plan-a',5,{plan:plan('Five')}));
  await run(a,'plan-a');
  assert.equal(creates.length,4);assert.equal((await docOf('plan-a')).content,plan('Five'));
  review.batch=true;

  // 4. the transcript read again, in this process and after a restart, sends nothing
  setPosition(a,0);await run(a,'plan-a');
  const cacheFile=path.join(home,'.codecast','plan-mode-cache.json');
  assert.ok(fs.existsSync(cacheFile));loadPlanModeCache();
  setPosition(a,0);await run(a,'plan-a');
  assert.equal(creates.length,4);
  review.replay=true;

  // 5. a lost cache finds the same doc by its key, so there is no second plan, and the doc ends at the newest version
  fs.rmSync(cacheFile);loadPlanModeCache();
  setPosition(a,0);await run(a,'plan-a');
  assert.equal(creates.length,5);assert.equal((await rows('docs')).length,1);assert.equal((await rows('plans')).length,1);
  assert.equal((await docOf('plan-a')).content,plan('Five'));
  review.lostCache=true;

  // 6. a remap: the same conversation under a new session id, history copied in
  const a2=await mk('plan-a2',cache['plan-a']);
  fs.writeFileSync(a2,fs.readFileSync(a,'utf8').replaceAll('plan-a','plan-a2'));
  await run(a2,'plan-a2');
  assert.equal(creates.length,5);assert.equal((await rows('docs')).length,1);
  review.remap=true;

  // 7. a fork: its copy of the history makes no plan and does not touch the parent's, its own version is its own plan
  const fork=await mk('plan-fork');
  fs.writeFileSync(fork,fs.readFileSync(a,'utf8').replaceAll('plan-a','plan-fork'));
  await run(fork,'plan-fork');
  assert.equal(creates.length,5);assert.equal((await rows('docs')).length,1);
  fs.appendFileSync(fork,exit('plan-fork',9,{plan:plan('Fork own')}));
  await run(fork,'plan-fork');
  assert.equal((await rows('docs')).length,2);assert.equal((await rows('plans')).length,2);
  assert.equal((await docOf('plan-a')).content,plan('Five'));assert.equal((await docOf('plan-fork')).content,plan('Fork own'));
  review.fork=true;

  // 8. a doc a person is typing in refuses the write: the transcript goes on, and the version is saved once they stop
  const doc=await docOf('plan-a');
  const presence=await t.run((ctx:any)=>ctx.db.insert('doc_presence',{doc_id:String(doc._id),user_id:user,user_name:'Ann',user_color:'#fff',cursor_pos:3,updated_at:Date.now()}));
  fs.appendFileSync(a,exit('plan-a',6,{plan:plan('Six')})+claudeLine('a-after','still ingested'));
  await run(a,'plan-a');
  assert.equal(getPosition(a),fs.statSync(a).size);
  assert.ok(sent.some(p=>p.messages.some((m:any)=>m.content==='still ingested')));
  assert.equal((await docOf('plan-a')).content,plan('Five'));
  const waiting=planModeVersions.get(cache['plan-a'])!;assert.equal(waiting.pending?.attempts,1);
  const refused=creates.length;
  fs.appendFileSync(a,claudeLine('a-later','before the wait is over'));await run(a,'plan-a');
  assert.equal(creates.length,refused);
  await t.run((ctx:any)=>ctx.db.delete(presence));
  waiting.pending!.notBefore=0;
  fs.appendFileSync(a,claudeLine('a-last','after the wait'));await run(a,'plan-a');
  assert.equal((await docOf('plan-a')).content,plan('Six'));assert.equal(planModeVersions.get(cache['plan-a'])?.pending,undefined);
  review.refused=true;

  // 9. a plan an older CLI saved is left as it is; a tool call without plan text names no version
  const old=await mk('plan-old');planModeSynced.add('plan-old');
  fs.writeFileSync(old,exit('plan-old',1,{plan:plan('Old')}));
  const none=await mk('plan-none');
  fs.writeFileSync(none,exit('plan-none',1,{planFilePath:'/home/u/.claude/plans/x.md'}));
  const before=creates.length;await run(old,'plan-old');await run(none,'plan-none');
  assert.equal(creates.length,before);
  review.older=true;

  // the whole run made one plan per conversation that made one, and no notification
  assert.equal((await rows('plans')).length,2);
  assert.equal((await rows('notifications')).length,0);
  assert.equal((await rows('plans')).find((x:any)=>x._id===planId).short_id,shortId);
  review.noNotification=true;
  return review;
}
