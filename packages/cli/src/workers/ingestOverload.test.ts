// Transcript sync on a machine too loaded to keep up: every attempt has to
// leave something behind, and one transcript running out of time must cost the
// others nothing. Before, thirty passes shared one worker and one deadline each,
// every expiry killed that worker under the rest, and all of them began again.
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureDaemonWorkers, closeDaemonWorkers, ingestWorkerHost } from './bridge.js';
import { WorkerHost } from './host.js';
import { nextTranscriptWindow, readTranscriptIngest, serializeTranscript } from './ingestClient.js';
import { IngestDeadline, IngestDeadlineExceeded, checkTranscriptDeadline, loopFrozenMs } from './ingestDeadline.js';
import { ingestTokens } from './ingestTransport.js';
import { encodeFrame, MAX_INFLIGHT } from './protocol.js';

const hosts: WorkerHost[] = [];
afterEach(() => { hosts.splice(0).forEach(host => host.close()); closeDaemonWorkers(); });
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve,ms));
/** Hold the event loop the way a starved machine does. */
const freeze = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);

function ingestHost() {
  const children: any[] = [];
  let kills = 0;
  const host = new WorkerHost('ingest',{
    invocation: {command:'owned-fixture',args:[]},
    spawnChild() {
      const child = Object.assign(new EventEmitter(),{pid:910000+children.length,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
      children.push(child); return child as unknown as ChildProcess;
    },
    killChild() { kills++; },
  });
  hosts.push(host);
  const asked: any[] = [];
  const received = () => {
    for (let chunk; (chunk = children[0].stdin.read());) asked.push(...String(chunk).trim().split('\n').map(line => JSON.parse(line)));
    return asked;
  };
  const answer = (request: any, done = true) => children[0].stdout.write(encodeFrame({v:1,kind:'ingest',type:'result',id:request.id,operation:'ingest',result:{cursor:request.id,generation:'generation',sequence:0,tokens:[['v',1]],done}}));
  return {host,children,received,answer,kills:() => kills};
}
const open = (sessionId: string) => ({action:'open',job:{client:'claude',file:'/x/'+sessionId,sessionId,generation:'generation',offset:0,identity:{dev:1,ino:1,birthtimeMs:1,mtimeMs:1,ctimeMs:1,size:1}}});

test('a read that runs out of time leaves the worker and every other read alone',async () => {
  const h = ingestHost(), stop = new AbortController(), late: unknown[] = [];
  const expired = h.host.request('ingest',open('expired'),{timeoutMs:30}).catch((error: Error) => error) as Promise<Error>;
  const cancelled = h.host.request('ingest',open('cancelled'),{timeoutMs:5_000,signal:stop.signal,onLate:page => late.push(page)}).catch((error: Error) => error) as Promise<Error>;
  const healthy = h.host.request('ingest',open('healthy'),{timeoutMs:5_000});
  stop.abort();
  expect((await cancelled).message).toBe('cancelled');
  expect((await expired).message).toBe('worker deadline');
  expect(h.kills()).toBe(0);
  const [first,second,third] = h.received();
  h.answer(first); h.answer(second,false); h.answer(third);
  expect(await healthy).toMatchObject({done:true});
  expect(late).toHaveLength(1);
  expect(h.kills()).toBe(0); expect(h.children).toHaveLength(1); expect(h.host.state.pending).toBe(0);
});

test('an abandoned read still counts against what the worker is asked to do at once',async () => {
  const h = ingestHost(), stop = new AbortController();
  const given = Array.from({length:MAX_INFLIGHT},(_,i) => h.host.request('ingest',open('given-'+i),{timeoutMs:5_000,signal:stop.signal}).catch(error => error));
  const next = h.host.request('ingest',open('next'),{timeoutMs:5_000});
  stop.abort(); await Promise.all(given);
  expect(h.received()).toHaveLength(MAX_INFLIGHT);
  h.answer(h.received()[0]); await tick(5);
  expect(h.received()).toHaveLength(MAX_INFLIGHT+1);
  h.answer(h.received()[MAX_INFLIGHT]);
  expect(await next).toMatchObject({done:true});
});

test('a kind that crashed three times is tried again once its crashes are old',async () => {
  let now = 0;
  const children: any[] = [];
  const host = new WorkerHost('probe',{invocation:{command:'owned-fixture',args:[]},backoffMs:[0],killChild() {},clock:{wall:() => now,mono:() => now},spawnChild() {
    const child = Object.assign(new EventEmitter(),{pid:920000+children.length,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
    children.push(child); return child as unknown as ChildProcess;
  }});
  hosts.push(host);
  for (let i=0;i<3;i++) { const ping = host.request('ping',null).catch(() => {}); children[i].emit('exit',1); await ping; }
  expect(host.state.disabled).toBe(true);
  await expect(host.request('ping',null)).rejects.toThrow('unavailable');
  for (; now < 600_000; now += 500) await host.request('ping',null).catch(() => {});
  void host.request('ping',null).catch(() => {});
  expect(host.state.disabled).toBe(false); expect(children).toHaveLength(4);
});

test('time the loop stood still is not taken from a deadline, and time it ran is',async () => {
  const frozenBefore = loopFrozenMs();
  const deadline = new IngestDeadline(600);
  try {
    await tick(20);
    freeze(1_800);
    expect(() => deadline.check()).not.toThrow();
    await tick(50);
    expect(deadline.signal.aborted).toBe(false);
    expect(loopFrozenMs()-frozenBefore).toBeGreaterThan(1_000);
    while (!deadline.signal.aborted) await tick(20);
    expect(() => deadline.check()).toThrow(IngestDeadlineExceeded);
  } finally { deadline.dispose(); }
});

test('a flood of transcripts works a few at a time, and waiting for a turn costs no deadline',async () => {
  let working = 0, most = 0;
  const passes = Array.from({length:30},(_,i) => serializeTranscript('flood-'+i,async () => {
    most = Math.max(most,++working);
    await tick(60);
    checkTranscriptDeadline();
    working--;
    return i;
  },{timeoutMs:400}));
  // Four rounds of 60 ms and more: on one deadline from the start, the last would be near or past 400 ms on a busy machine.
  expect(await Promise.all(passes)).toEqual(Array.from({length:30},(_,i) => i));
  expect(most).toBe(4*MAX_INFLIGHT);
});

test('each committed window starts the deadline again, and lets a waiting transcript in first',async () => {
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const holders = Array.from({length:4*MAX_INFLIGHT-1},(_,i) => serializeTranscript('holder-'+i,() => held));
  const long = serializeTranscript('long',async () => {
    for (let window=0;window<5;window++) { await tick(150); order.push('long '+window); await nextTranscriptWindow(); }
  },{timeoutMs:500});
  const short = serializeTranscript('short',async () => { order.push('short'); });
  await Promise.all([long,short]);
  expect(order).toEqual(['long 0','short','long 1','long 2','long 3','long 4']);
  release(); await Promise.all(holders);
});

test('a pass hung past its deadline gives its place to others',async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const hung = Array.from({length:4*MAX_INFLIGHT},(_,i) => serializeTranscript('hung-'+i,() => held,{timeoutMs:30}).catch(error => error));
  await expect(serializeTranscript('healthy',async () => 'synced')).resolves.toBe('synced');
  release();
  expect((await Promise.all(hung)).every(error => error instanceof IngestDeadlineExceeded)).toBe(true);
});

test('reads beyond what the worker holds open wait instead of being refused',async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ingest-overload-'));
  try {
    const files = Array.from({length:12},(_,i) => path.join(dir,i+'.jsonl'));
    for (const file of files) fs.writeFileSync(file,JSON.stringify({type:'assistant',uuid:'row',timestamp:'2026-09-05T00:00:00Z',message:{role:'assistant',content:'tiny'}})+'\n');
    const input = (file: string) => ({client:'claude' as const,file,sessionId:path.basename(file,'.jsonl'),offset:0});
    const result = await readTranscriptIngest(input(files[0]));
    await configureDaemonWorkers(true);
    const host = ingestWorkerHost()!;
    Object.defineProperty(host,'state',{get:() => ({closed:false,generation:1,pid:123,pending:0})});
    let reading = 0, most = 0;
    host.request = (async (_operation: any,payload: any) => {
      if (payload.action === 'open') most = Math.max(most,++reading);
      await tick(5);
      if (payload.action === 'open') return {cursor:'cursor',generation:payload.job.generation,sequence:0,tokens:[...ingestTokens(result)],done:false};
      reading--;
      return {cursor:'cursor',generation:payload.generation,sequence:payload.sequence,tokens:[],done:true};
    }) as typeof host.request;
    const reads = await Promise.all(files.map(file => readTranscriptIngest(input(file))));
    expect(reads.map(read => read.messages.length)).toEqual(files.map(() => 1));
    expect(most).toBe(MAX_INFLIGHT);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('a windowed read stops at the rows it was asked for, so each window is saved after a few batches',async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ingest-overload-'));
  try {
    const file = path.join(dir,'transcript.jsonl');
    const line = (i: number) => JSON.stringify({type:'assistant',uuid:'row-'+i,timestamp:'2026-09-05T00:00:00Z',message:{role:'assistant',content:'row '+i}})+'\n';
    fs.writeFileSync(file,Array.from({length:10},(_,i) => line(i)).join(''));
    const seen: Array<string | undefined> = [];
    let offset = 0, windows = 0;
    while (offset < fs.statSync(file).size) {
      const read = await readTranscriptIngest({client:'claude',file,sessionId:'rows',offset,rows:4});
      seen.push(...read.messages.map(message => message.uuid));
      offset += read.bytesConsumed; windows++;
    }
    expect(windows).toBe(3);
    expect(seen).toEqual(Array.from({length:10},(_,i) => 'row-'+i));
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
