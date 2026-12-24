import { expect, test } from 'bun:test';
import { IngestDeadline, IngestDeadlineExceeded, IngestCancelled } from './ingestDeadline.js';
import { validIngestPage, type IngestJob } from './ingestTypes.js';
import { validateIngestResult } from './ingestValidation.js';
import { IngestAssembler, ingestTokenPages } from './ingestTransport.js';
import { extractCodexSessionMetadata } from '../codexSessionMeta.js';

const job: IngestJob = {client:'claude',file:'/owned/source',sessionId:'full-session',generation:'generation',offset:0,identity:{dev:1,ino:2,birthtimeMs:3,ctimeMs:4,mtimeMs:5,size:100}};
const result = () => ({messages:[{role:'assistant' as const,content:'hello',timestamp:1}],bytesConsumed:100,fileSize:100,totalCount:1,maxRowId:0,signatures:['a'.repeat(64)],receiptSignatures:['b'.repeat(64)],receiptOccurrences:[0],messageTitles:[null],handoffParents:[null],metadata:{warnings:[]}});
test('parsed file attachments and empty attachment fields cross ingestion validation',async()=>{
  for (const files of [undefined,[],[{name:'report.md',localPath:'/project/report.md',toolUseId:'file-tool',caption:'Report',display:'render'}]]) {
    const value={...result(),messages:[{...result().messages[0],files}],metadata:{warnings:[],headMessages:[{...result().messages[0],files}]}};
    await expect(validateIngestResult(value,job)).resolves.toEqual(value);
  }
});
test('an image a Read returned carries its source size across ingestion validation; a malformed one is refused',async()=>{
  for (const source of [undefined,{bytes:137430,width:1100,height:1614},{bytes:0}]) {
    const value={...result(),messages:[{...result().messages[0],images:[{mediaType:'image/webp',data:'UklGR',toolUseId:'t',...(source ? {source} : {})}]}]};
    await expect(validateIngestResult(value,job)).resolves.toEqual(value);
  }
  for (const source of [{bytes:-1},{bytes:1,width:0},{bytes:1,extra:true},'big']) {
    const value={...result(),messages:[{...result().messages[0],images:[{mediaType:'image/webp',data:'UklGR',source}]}]};
    await expect(validateIngestResult(value,job)).rejects.toThrow('schema');
  }
});
test('ingestion rejects malformed file attachments',async()=>{
  for (const files of [{name:'report.md'},[{}],[{name:7}],[{name:'report.md',localPath:7}],[{name:'report.md',size:-1}],[{name:'report.md',unexpected:true}]]) {
    const value={...result(),messages:[{...result().messages[0],files}]};
    await expect(validateIngestResult(value,job)).rejects.toThrow('schema');
  }
});
test('one monotonic budget shrinks with every operation and refuses late completion',()=>{
  let now = 0;
  const deadline = new IngestDeadline(10,undefined,() => now);
  try {
    expect(deadline.remaining()).toBe(10);
    now=9; expect(deadline.remaining()).toBe(1);
    now=18; expect(()=>deadline.check()).toThrow(IngestDeadlineExceeded);
    expect(deadline.signal.aborted).toBe(true);
  } finally { deadline.dispose(); }
});
test('cancellation is distinct from expiry and empty final pages remain valid',()=>{
  const controller = new AbortController(), deadline = new IngestDeadline(100,controller.signal);
  try { controller.abort(); expect(()=>deadline.check()).toThrow(IngestCancelled); }
  finally { deadline.dispose(); }
  const page={cursor:'cursor',generation:'generation',sequence:0,tokens:[],done:false};
  expect(validIngestPage(page)).toBe(false);
  expect(validIngestPage({...page,done:true})).toBe(true);
});
test('shared schema enforces client counts, signatures, metadata and nested record types',async()=>{
  await expect(validateIngestResult(result(),job)).resolves.toEqual(result());
  for (const mutate of [
    (r:any)=>r.totalCount=0,
    (r:any)=>r.maxRowId=1,
    (r:any)=>r.signatures=[],
    (r:any)=>r.receiptSignatures=[],
    (r:any)=>r.receiptOccurrences=[],
    (r:any)=>r.receiptOccurrences=[100],
    (r:any)=>r.receiptOccurrences=[-1],
    (r:any)=>r.messages[0].uuid=17,
    (r:any)=>r.messages[0].toolCalls=[{id:'call',name:'tool',input:[]}],
    (r:any)=>r.messages[0].toolResults=[{toolUseId:'call',content:[]}],
    (r:any)=>r.messages[0].images=[{mediaType:'image/png',data:'a',localPath:'/both'}],
    (r:any)=>r.metadata.codex={source:{subagent:{thread_spawn:{depth:'invalid'}}}},
    (r:any)=>r.metadata.permissionPrompt={tool_name:'Bash'},
    (r:any)=>r.metadata.unexpected=true,
    ...[ 'x', 0, -5, null ].map(at=>(r:any)=>r.metadata.planTools=[{name:'ExitPlanMode',input:{plan:'p'},occurrence:'a'.repeat(64),toolUseId:'toolu_1',at}]),
  ]) {
    const value=result(); mutate(value);
    await expect(validateIngestResult(value,job)).rejects.toThrow('schema');
  }
  const plan=result(); (plan.metadata as any).planTools=[{name:'ExitPlanMode',input:{plan:'p'},occurrence:'a'.repeat(64),toolUseId:'toolu_1',at:1_700_000_000_000}];
  await expect(validateIngestResult(plan,job)).resolves.toEqual(plan);
  const cursor={...result(),receiptOccurrences:[5],rawBubbleCount:6,bytesConsumed:0,totalCount:3,maxRowId:9};
  await expect(validateIngestResult(cursor,{...job,client:'cursorDb',offset:2})).resolves.toEqual(cursor);
  await expect(validateIngestResult(cursor,{...job,client:'cursorDb',offset:1})).rejects.toThrow('schema');
  await expect(validateIngestResult({...cursor,receiptOccurrences:undefined},{...job,client:'cursorDb',offset:2})).rejects.toThrow('schema');
  await expect(validateIngestResult({...cursor,receiptOccurrences:[100]},{...job,client:'cursorDb',offset:2})).rejects.toThrow('schema');
});
test('Cursor raw ordinals use snapshot bubble extent across filtering and count windows',async()=>{
  const cursorJob={...job,client:'cursorDb' as const,offset:2};
  const cursor={...result(),bytesConsumed:0,totalCount:4,maxRowId:9,rawBubbleCount:10_002,
    messages:[result().messages[0],result().messages[0]],signatures:['a'.repeat(64),'a'.repeat(64)],
    receiptSignatures:['b'.repeat(64),'b'.repeat(64)],receiptOccurrences:[10_000,10_001],messageTitles:[null,null],handoffParents:[null,null]};
  await expect(validateIngestResult(cursor,cursorJob)).resolves.toEqual(cursor);
  await expect(validateIngestResult({...cursor,rawBubbleCount:Infinity},cursorJob)).rejects.toThrow('invalid ingest value');
  for(const rawBubbleCount of [undefined,-1,3,10_000,1.5,128*1024*1024+1,'10002']){
    await expect(validateIngestResult({...cursor,rawBubbleCount},cursorJob)).rejects.toThrow('schema');
  }
  for(const receiptOccurrences of [[10_000,10_000],[10_001,10_000],[-1,10_000],[10_000,10_002],[10_000,1.5]]){
    await expect(validateIngestResult({...cursor,receiptOccurrences},cursorJob)).rejects.toThrow('schema');
  }
  await expect(validateIngestResult({...result(),rawBubbleCount:1},job)).rejects.toThrow('schema');
});
test('local validation and transported validation refuse the same excessive nesting',async()=>{
  const value:any=result();
  let input:any={};
  for(let i=0;i<130;i++) input={nested:input};
  value.messages[0].toolCalls=[{id:'call',name:'tool',input}];
  await expect(validateIngestResult(value,job)).rejects.toThrow('nesting');
  const assembler=new IngestAssembler();
  await expect((async()=>{for await(const page of ingestTokenPages(value)) assembler.push(page);return assembler.finish();})()).rejects.toThrow('nesting');
});
test('schema validation yields and refuses a deadline expiring during validation',async()=>{
  let now=0;
  const deadline=new IngestDeadline(10,undefined,()=>now);
  const value:any=result();value.messages[0].content='x'.repeat(8192*3);
  setImmediate(()=>{now=11;});
  try { await expect(validateIngestResult(value,job,()=>deadline.check())).rejects.toThrow(IngestDeadlineExceeded); }
  finally { deadline.dispose(); }
});
test('a Codex session_meta with fields Codex added later still crosses ingestion validation',async()=>{
  const head=JSON.stringify({type:'session_meta',payload:{id:'child',originator:'codex-tui',source:{subagent:{thread_spawn:{parent_thread_id:'parent',depth:1,agent_path:'/root/x',agent_nickname:'Kant',agent_role:'explorer'},future:true},custom:'c'}}});
  const codex=extractCodexSessionMetadata(head);
  expect(codex).toEqual({id:'child',originator:'codex-tui',source:{subagent:{thread_spawn:{parent_thread_id:'parent',depth:1,agent_path:'/root/x',agent_nickname:'Kant'}},custom:'c'}});
  const value={...result(),metadata:{warnings:[],codex}};
  await expect(validateIngestResult(value,job)).resolves.toEqual(value);
});
