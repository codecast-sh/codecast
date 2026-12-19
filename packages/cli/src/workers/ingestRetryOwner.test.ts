import {expect,test} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TranscriptRetryOwner} from './ingestRetryOwner.js';
import {ORDINARY_RESERVATIONS,serializeTranscript} from './ingestClient.js';
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

test('normal-return retained work arms a due wake from cold and survives pause and stop',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-retained-')),file=path.join(root,'source');fs.writeFileSync(file,'unchanged');
  let now=0,allowed=true,retain=true,runs=0;
  const owner=new TranscriptRetryOwner({allowed:()=>allowed,retryable:()=>false,now:()=>now,wakeDelayMs:1}),map=new Map();
  try{
    const sync=owner.create(map,file,{file,sessionId:'full',client:'claude'},async()=>{runs++;if(retain)expect(owner.defer(file,'full')).toBe(true);},{maxRetries:1});
    expect(owner.defer(file,'other')).toBe(false);
    await sync.invalidateAndAwait();expect(runs).toBe(1);now++;
    allowed=false;expect(owner.drain()).toBe(0);allowed=true;retain=false;
    expect(owner.drain()).toBe(1);await sync.awaitQueue();expect(runs).toBe(2);expect(owner.drain()).toBe(0);
    retain=true;await sync.invalidateAndAwait();sync.stop();now++;expect(owner.defer(file,'full')).toBe(false);expect(owner.drain()).toBe(0);
    expect(runs).toBe(3);
  }finally{owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});

test('registered retry owners fairly recover past a wake slice and obey pause, disappearance and stop',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-owner-'));
  let allowed=true,healthy=false,now=100,executed=0,missing=0,stopped=0;
  const owner=new TranscriptRetryOwner({allowed:()=>allowed,retryable:()=>true,now:()=>now,wakeDelayMs:1,onMissing:()=>{missing++;},onStop:()=>{stopped++;}});
  const maps=Array.from({length:3},()=>new Map()),syncs:any[]=[],counts=new Map<string,number>();
  const warn=console.warn;console.warn=()=>{};
  try{
    for(let i=0;i<24;i++){
      const file=path.join(root,String(i));fs.writeFileSync(file,'source');
      const sync=owner.create(maps[i%3],file,{file,sessionId:'full-'+i,client:'claude'},async()=>{counts.set(file,(counts.get(file)??0)+1);if(!healthy)throw new Error('outage');executed++;},{maxRetries:1});
      syncs.push(sync);await sync.invalidateAndAwait();
    }
    expect(executed).toBe(0);healthy=true;now++;
    allowed=false;expect(owner.drain()).toBe(0);allowed=true;
    const wakeCounts=[];
    for(let i=0;i<3;i++){wakeCounts.push(owner.drain());await Promise.all(syncs.map(s=>s.awaitQueue()));}
    expect(wakeCounts).toEqual([8,8,8]);expect(executed).toBe(24);expect([...counts.values()].every(n=>n===2)).toBe(true);expect(owner.drain()).toBe(0);
    healthy=false;await syncs[0].invalidateAndAwait();fs.unlinkSync(path.join(root,'0'));now++;
    owner.drain();await syncs[0].awaitQueue();expect(missing).toBe(1);
    fs.writeFileSync(path.join(root,'0'),'replaced');healthy=true;await syncs[0].invalidateAndAwait();expect(executed).toBe(25);
    healthy=false;await syncs[1].invalidateAndAwait();now++;owner.stop();healthy=true;expect(owner.drain()).toBe(0);syncs[1].invalidate();await turn();expect(executed).toBe(25);expect(stopped).toBe(24);
    expect(()=>owner.create(new Map(),'later',{client:'claude',file:'later',sessionId:'later'},async()=>{})).toThrow('stopped');
  }finally{console.warn=warn;owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});

test('an active stopped instance cannot rearm on its late failure and unrelated sources retain admission',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-late-')),file=path.join(root,'file');fs.writeFileSync(file,'source');
  let now=0,reject!:(error:Error)=>void,entered!:(value?:unknown)=>void;
  const active=new Promise<void>((_resolve,rejection)=>{reject=rejection;}),started=new Promise(resolve=>{entered=resolve;});
  const owner=new TranscriptRetryOwner({allowed:()=>true,retryable:()=>true,now:()=>now,wakeDelayMs:1});
  const map=new Map(),warn=console.warn;console.warn=()=>{};
  try{
    const sync=owner.create(map,file,{client:'claude',file,sessionId:'full'},async()=>{entered();await active;},{maxRetries:1});
    const pending=sync.invalidateAndAwait();await started;sync.stop();reject(new Error('late failure'));await pending;await turn();now=100;expect(owner.drain()).toBe(0);
    expect(()=>owner.create(map,file,{client:'claude',file,sessionId:'different-full'},async()=>{})).toThrow('mismatch');
    const other=owner.create(map,file+'other',{client:'claude',file,sessionId:'other-full'},async()=>{}, {maxRetries:1});await other.invalidateAndAwait();expect(owner.drain()).toBe(0);
  }finally{console.warn=warn;owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});

test('a live pass refused for capacity waits for a freed reservation instead of retrying in a loop',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-capacity-')),files=['a','b'].map(name=>path.join(root,name));
  for(const file of files)fs.writeFileSync(file,'x');
  let release!:()=>void;
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  const holders=Array.from({length:ORDINARY_RESERVATIONS},(_,i)=>serializeTranscript(`held-${i}`,()=>blocked));
  const owner=new TranscriptRetryOwner({allowed:()=>true,retryable:()=>true}),map=new Map();
  const attempts=[0,0],synced=[false,false],warn=console.warn;let warnings=0;console.warn=()=>{warnings++;};
  try{
    const syncs=files.map((file,i)=>owner.create(map,file,{file,sessionId:`s${i}`,client:'claude'},async()=>{attempts[i]++;await serializeTranscript(file,async()=>{synced[i]=true;});}));
    const done=syncs.map(sync=>sync.invalidateAndAwait());
    await new Promise(resolve=>setTimeout(resolve,50));
    expect(attempts).toEqual([1,1]);expect(synced).toEqual([false,false]);
    release();await Promise.all(holders);await Promise.all(done);
    expect(synced).toEqual([true,true]);expect(attempts).toEqual([2,2]);expect(warnings).toBe(0);
  }finally{console.warn=warn;owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});

// A transcript line that never parses failed every attempt of every burst, and each attempt put its whole stack on
// stderr, which systemd sends to syslog: 25,475 times on one line host, 15 GB of syslog (Dec 1).
test('a pass that fails every attempt is logged on one line, once a window, however many bursts it takes',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-quiet-')),file=path.join(root,'source');fs.writeFileSync(file,'torn');
  let now=1_000_000,runs=0;
  const owner=new TranscriptRetryOwner({allowed:()=>true,retryable:()=>true,now:()=>now,wakeDelayMs:30_000});
  const warned:unknown[][]=[],warn=console.warn,random=Math.random;
  console.warn=(...args:unknown[])=>{warned.push(args);};Math.random=()=>0;
  try{
    const sync=owner.create(new Map(),file,{file,sessionId:'torn',client:'claude'},async()=>{runs++;JSON.parse('{"type":"assistant"{"type":"user"}');},{maxRetries:20});
    await sync.invalidateAndAwait();
    now+=30_000;expect(owner.drain()).toBe(1);await sync.awaitQueue();
    expect(runs).toBe(40);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toHaveLength(1);
    expect(warned[0][0]).toStartWith(`transcript retry claude ${file}: `);
    expect(String(warned[0][0])).not.toContain('\n');
  }finally{console.warn=warn;Math.random=random;owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});

test('releasing a watcher\'s map frees its registry slot and stops its armed retries',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'f3-retry-release-'));
  let now=0,runs=0,stopped=0;
  const owner=new TranscriptRetryOwner({allowed:()=>true,retryable:()=>true,now:()=>now,wakeDelayMs:1,onStop:()=>{stopped++;}});
  const warn=console.warn;console.warn=()=>{};
  try{
    // Profile watchers come and go: 17 add/remove cycles on a 16-slot owner never reach its capacity.
    for(let i=0;i<17;i++){
      const file=path.join(root,'f'+i),map=new Map();fs.writeFileSync(file,'source');
      const sync=owner.create(map,file,{file,sessionId:'s'+i,client:'opencode'},async()=>{runs++;},{maxRetries:1});
      await sync.invalidateAndAwait();
      owner.release(map);
      expect(map.size).toBe(0);
    }
    expect(runs).toBe(17);expect(stopped).toBe(17);
    // A removed watcher's armed retry no longer fires, and a watcher that stays is untouched.
    const goneFile=path.join(root,'gone'),keptFile=path.join(root,'kept'),gone=new Map(),kept=new Map();
    fs.writeFileSync(goneFile,'source');fs.writeFileSync(keptFile,'source');
    let failing=true,goneRuns=0,keptRuns=0;
    const goneSync=owner.create(gone,goneFile,{file:goneFile,sessionId:'gone',client:'opencode'},async()=>{goneRuns++;if(failing)throw new Error('outage');},{maxRetries:1});
    const keptSync=owner.create(kept,keptFile,{file:keptFile,sessionId:'kept',client:'opencode'},async()=>{keptRuns++;if(failing)throw new Error('outage');},{maxRetries:1});
    await goneSync.invalidateAndAwait();await keptSync.invalidateAndAwait();
    expect([goneRuns,keptRuns]).toEqual([1,1]);
    owner.release(gone);failing=false;now+=10;
    expect(owner.drain()).toBe(1);await keptSync.awaitQueue();
    expect([goneRuns,keptRuns]).toEqual([1,2]);
    expect(owner.wake({client:'opencode',file:goneFile,sessionId:'gone'})).toBe(false);
    expect(owner.defer(goneFile,'gone')).toBe(false);
    // releasing a map the owner never saw changes nothing
    owner.release(new Map());expect(owner.defer(keptFile,'kept')).toBe(true);
  }finally{console.warn=warn;owner.stop();fs.rmSync(root,{recursive:true,force:true});}
});
