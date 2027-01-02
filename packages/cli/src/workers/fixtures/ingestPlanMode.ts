import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {SyncService} from '../../syncService.js';
import {planModeSynced,planModeVersions,loadPlanModeCache,savePlanModeCache} from '../../planMode/state.js';
import {backfillPlanVersions} from '../../planMode/versions.js';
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
  const planService:any={apiToken:'plan-token',client:{query:async(name:string,args:any)=>{assert.equal(name,'docs:get');return t.query(api.docs.get,args);}},throttle:async()=>{},guarded:async(run:()=>Promise<unknown>)=>run(),mutate:async(name:string,args:any)=>{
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
  // A tool call's id belongs to the call, not the session: a copy of the transcript keeps it.
  // ... and the time of the call comes from the entry, later for each one written.
  let clock=Date.UTC(2026,11,20);
  const exit=(tag:string,n:number,input:object)=>JSON.stringify({type:'assistant',uuid:`${tag}-a${n}`,timestamp:new Date(clock+=60_000).toISOString(),message:{role:'assistant',content:[{type:'tool_use',id:`toolu_${tag}_${n}`,name:'ExitPlanMode',input}]}})+'\n';
  const plan=(title:string)=>`# ${title}\n\nGoal: ${title}.\n\n- step one\n- step two\n`;
  const rows=(table:string)=>t.run((ctx:any)=>ctx.db.query(table).collect());
  const docOf=async(session:string)=>(await rows('docs')).find((x:any)=>x.source_file===`exitplan/${cache[session]}/`);
  const review:any={};
  // Row counts of every table and the scheduled functions: what a save may add is named, anything else (a notification, a scheduled push) would show.
  const counts=async()=>{const out:any={};await t.run(async(ctx:any)=>{for(const n of Object.keys(schema.tables))out[n]=(await ctx.db.query(n).collect()).length;out._scheduled=(await ctx.db.system.query('_scheduled_functions').collect()).filter((x:any)=>x.name.split(':')[0]!=='syncOutbox').length;});return out;};
  const sameCounts=(base:any,now:any,allowed:string[])=>assert.deepEqual(Object.keys(base).filter(n=>!allowed.includes(n)&&now[n]!==base[n]).map(n=>`${n} ${base[n]} -> ${now[n]}`),[]);

  // 1. a first version makes one doc and one plan, and tells no one
  const a=await mk('plan-a');
  fs.writeFileSync(a,claudeLine('a-user','plan please')+exit('plan-a',1,{plan:plan('One')}));
  await run(a,'plan-a');
  assert.equal((await rows('docs')).length,1);assert.equal((await rows('plans')).length,1);
  const planId=(await rows('plans'))[0]._id,shortId=(await rows('plans'))[0].short_id;
  assert.equal(creates.length,1);assert.equal(creates[0].source_file,`exitplan/${cache['plan-a']}/`);assert.ok(creates[0].source_file.endsWith('/'));
  assert.equal(planModeSynced.has('plan-a'),true);
  // The call is sent with its tool call id and the time of the entry, and the server keeps it as a row.
  assert.equal(creates[0].tool_use_id,'toolu_plan-a_1');assert.equal(creates[0].called_at,Date.UTC(2026,11,20)+60_000);
  assert.deepEqual((await rows('plan_versions')).map((r:any)=>[r.tool_use_id,r.kind,r.called_at]),[['toolu_plan-a_1','agent',creates[0].called_at]]);
  review.first=true;
  const baseline=await counts();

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
  // _scheduled leaves out syncOutbox:drain, the sync log's own delivery job. Anything else a save scheduled would show.
  // plan_versions: one row for each version sent. doc_snapshots: the doc's text; sync_actions and sync_heads: the log that moves an open client's copy of the doc and plan. plan_rounds: one round for each version. None of them tells a person anything.
  sameCounts(baseline,await counts(),['doc_snapshots','sync_actions','sync_heads','plan_versions','plan_rounds']);
  assert.deepEqual((await rows('plan_rounds')).map((r:any)=>r.round),(await rows('plan_versions')).map((_:any,i:number)=>i+1));
  assert.equal(baseline._scheduled,(await counts())._scheduled);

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
  fs.writeFileSync(a2,fs.readFileSync(a,'utf8'));
  await run(a2,'plan-a2');
  assert.equal(creates.length,5);assert.equal((await rows('docs')).length,1);
  review.remap=true;

  // 7. a fork: its copy of the history makes no plan and does not touch the parent's, its own version is its own plan
  const fork=await mk('plan-fork');
  fs.writeFileSync(fork,fs.readFileSync(a,'utf8'));
  await run(fork,'plan-fork');
  assert.equal(creates.length,5);assert.equal((await rows('docs')).length,1);
  fs.appendFileSync(fork,exit('fork',9,{plan:plan('Fork own')}));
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

  // The sweep reads transcripts under HOME/.claude/projects; the ingest reads the same files.
  const projects=path.join(home,'.claude','projects','-work-app');fs.mkdirSync(projects,{recursive:true});
  const inProjects=async(id:string,conversation?:string)=>{await mk(id,conversation);return path.join(projects,id+'.jsonl');};
  const sweep=()=>backfillPlanVersions({save:(p:any)=>sync.syncPlanFromPlanMode(p),log:()=>{},conversationIdOf:(id:string)=>cache[id],home,decodeProjectDirName:()=>'/work/app',extractCwd:()=>undefined});

  // 10. a sweep that saved A then B, and an agent that then really goes back to A: A is sent
  const sw=await inProjects('plan-sweep');
  fs.writeFileSync(sw,exit('sw',1,{plan:plan('A')})+exit('sw',2,{plan:plan('B')}));
  const docsBefore=(await rows('docs')).length,swCalls=creates.length;
  await sweep();
  assert.equal(creates.length,swCalls+1);assert.equal((await docOf('plan-sweep')).content,plan('B'));
  await run(sw,'plan-sweep');assert.equal(creates.length,swCalls+1);
  fs.appendFileSync(sw,exit('sw',3,{plan:plan('A')}));await run(sw,'plan-sweep');
  assert.equal((await docOf('plan-sweep')).content,plan('A'));assert.equal((await rows('docs')).length,docsBefore+1);
  review.sweepReturn=true;

  // 11. a plan an older CLI saved, then a session id remap: the conversation gets no second plan
  const lgOld=await inProjects('plan-lg-old');
  fs.writeFileSync(lgOld,exit('lg',1,{plan:plan('Legacy')}));
  planModeSynced.add('plan-lg-old');savePlanModeCache();loadPlanModeCache();
  const lgNew=await mk('plan-lg-new',cache['plan-lg-old']);
  fs.writeFileSync(lgNew,fs.readFileSync(lgOld,'utf8')+exit('lg',2,{plan:plan('Legacy two')}));
  const plansBefore=(await rows('plans')).length,lgCalls=creates.length;
  await run(lgNew,'plan-lg-new');
  assert.equal(creates.length,lgCalls);assert.equal((await rows('plans')).length,plansBefore);
  review.olderRemap=true;

  // 12. a plan an older CLI saved, then a fork that copies its history: the copy is not the fork's plan, its own version is
  const lp=await inProjects('plan-lp');
  fs.writeFileSync(lp,exit('lp',1,{plan:plan('Parent')}));
  planModeSynced.add('plan-lp');savePlanModeCache();loadPlanModeCache();
  await sweep();
  const lf=await mk('plan-lf');
  fs.writeFileSync(lf,fs.readFileSync(lp,'utf8'));
  const lfCalls=creates.length;await run(lf,'plan-lf');
  assert.equal(creates.length,lfCalls);
  fs.appendFileSync(lf,exit('lf',2,{plan:plan('Fork of an older plan')}));await run(lf,'plan-lf');
  assert.equal(creates.length,lfCalls+1);assert.equal((await docOf('plan-lf')).content,plan('Fork of an older plan'));assert.equal(await docOf('plan-lp'),undefined);
  review.olderFork=true;

  // 13. a plan doc a person deleted or archived stays that way
  const gone=await mk('plan-gone');fs.writeFileSync(gone,exit('gone',1,{plan:plan('G1')}));await run(gone,'plan-gone');
  const archived=await mk('plan-archived');fs.writeFileSync(archived,exit('arch',1,{plan:plan('R1')}));await run(archived,'plan-archived');
  const goneDoc=await docOf('plan-gone'),archivedDoc=await docOf('plan-archived');
  await t.run((ctx:any)=>ctx.db.delete(goneDoc._id));
  await t.run((ctx:any)=>ctx.db.patch(archivedDoc._id,{archived_at:Date.now()}));
  const docsNow=(await rows('docs')).length,plansNow=(await rows('plans')).length;
  fs.appendFileSync(gone,exit('gone',2,{plan:plan('G2')}));await run(gone,'plan-gone');
  fs.appendFileSync(archived,exit('arch',2,{plan:plan('R2')}));await run(archived,'plan-archived');
  assert.equal((await rows('docs')).length,docsNow);assert.equal((await rows('plans')).length,plansNow);
  assert.equal((await rows('docs')).find((x:any)=>x._id===archivedDoc._id).content,plan('R1'));
  assert.equal(planModeVersions.get(cache['plan-gone'])?.gone,true);assert.equal(planModeVersions.get(cache['plan-archived'])?.gone,true);
  review.docGone=true;

  // the whole run made one plan per conversation that made one, and told no one: no table but the plans' own grew, nothing was scheduled
  const end=await counts();
  assert.equal((await rows('plans')).find((x:any)=>x._id===planId).short_id,shortId);
  assert.equal(end._scheduled,baseline._scheduled);assert.equal(end.notifications,baseline.notifications);
  review.noNotification=true;
  // every version a conversation sent is a row of its own, none was changed, and each id is held once
  const held=(await rows('plan_versions')).filter((r:any)=>r.kind==='agent').map((r:any)=>r.tool_use_id);
  assert.equal(new Set(held).size,held.length);assert.ok(held.includes('toolu_plan-a_6'));
  review.versionRows=true;
  return review;
}
