import test from 'node:test';import assert from 'node:assert/strict';
import {WorkQueue} from '../src/main/work-queue';
import {PlaybackIndex} from '../src/shared/playback-index';
import {ThumbnailCache} from '../src/renderer/thumbnail-cache';
import {sampleTime} from '../src/renderer/filmstrip-layout';
import type {Project,Clip} from '../src/shared/model';
const tick=()=>new Promise(r=>setTimeout(r,0));
test('Decoder queue merges consumers, skips abandoned work, and drains after failures',async()=>{
 const queue=new WorkQueue<number>(1);let finish!:(n:number)=>void,calls=0;
 const first=queue.run('active',()=>new Promise<number>(r=>finish=r));await tick();
 const cancel=new AbortController(),abandoned=queue.run('obsolete',async()=>{calls++;return 9},cancel.signal);const rejected=assert.rejects(abandoned,{name:'AbortError'});cancel.abort();await rejected;
 const a=new AbortController(),b=new AbortController();const sharedA=queue.run('visible',async()=>{calls++;return 42},a.signal),sharedB=queue.run('visible',async()=>{throw Error('duplicate')},b.signal);const oneCancelled=assert.rejects(sharedA,{name:'AbortError'});a.abort();await oneCancelled;finish(1);assert.equal(await first,1);assert.equal(await sharedB,42);await queue.idle();assert.equal(calls,1);
 await assert.rejects(queue.run('failure',async()=>{throw Error('bad')}),/bad/);await queue.idle();assert.equal(await queue.run('next',async()=>7),7);
 assert.equal(await queue.run('reentry',async()=>1).then(()=>queue.run('reentry',async()=>2)),2);
});
test('Playback lookup preserves gaps, exact cut boundaries and simultaneous tracks',()=>{
 const clip=(id:string,trackId:string,start:number,duration:number)=>({id,trackId,timelineStartUs:start,durationUs:duration} as Clip);
 const p={assets:[],tracks:[],clips:[clip('late','b',50,20),clip('early','b',0,10),clip('cut','b',10,20),clip('overlap','c',5,60)]} as unknown as Project;
 const index=new PlaybackIndex(p);assert.equal(index.at('b',9)?.id,'early');assert.equal(index.at('b',10)?.id,'cut');assert.equal(index.at('b',30),undefined);assert.equal(index.next('b',30)?.id,'late');assert.equal(index.at('c',50)?.id,'overlap');assert.equal(index.at('b',70),undefined);
});
test('Thumbnail memory reuse, bounded eviction and cancellation avoid duplicate network work',async()=>{
 const saved=globalThis.fetch;const calls:string[]=[];let release!:()=>void;
 globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{const key=String(input);calls.push(key);if(key==='slow')await new Promise<void>((resolve,reject)=>{release=resolve;init?.signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true})});return new Response(new Blob([key]))}) as typeof fetch;
 try{
  const cache=new ThumbnailCache(1,1000,1);let src:string|null=null;cache.setPaused(true);const pending=cache.acquire('paused-obsolete',()=>{});await tick();assert.equal(calls.length,0);pending();cache.setPaused(false);assert.equal(calls.length,0);
  const first=cache.acquire('same',s=>src=s);await tick();await tick();assert.ok((src as string|null)?.startsWith('blob:'));first();
  const again=cache.acquire('same',()=>{});await tick();assert.equal(calls.filter(k=>k==='same').length,1);again();
  const slow=cache.acquire('slow',()=>{}),obsolete=cache.acquire('never-start',()=>{});obsolete();release();await tick();await tick();slow();assert.ok(!calls.includes('never-start'));
  const retry=cache.acquire('same',()=>{});await tick();await tick();retry();assert.equal(calls.filter(k=>k==='same').length,2,'old unpinned image evicted');
 }finally{globalThis.fetch=saved}
});
test('Source sampling reuses a fixed grid while preserving clip inpoint and bounds',()=>{
 const samples=Array.from({length:20},(_,i)=>sampleTime(1234567,10000000,1500,i,20000000));assert.equal(samples[0],1234567);assert.ok(samples.every((t,i)=>!i||t>=samples[i-1]));assert.equal(sampleTime(1234567,10000000,1500,4,20000000),sampleTime(1234567,10000000,1501,4,20000000));assert.equal(sampleTime(1234567,10000000,1500,100,20000000),19999999);
});

test('A thumbnail completing during a scroll gesture waits to notify the view until release',async()=>{
 const saved=globalThis.fetch;let release!:()=>void;globalThis.fetch=(async()=>{await new Promise<void>(resolve=>release=resolve);return new Response(new Blob(['cached image']))}) as typeof fetch;
 try{const cache=new ThumbnailCache();let notifications=0;const stop=cache.acquire('in-flight',()=>notifications++);cache.setPaused(true);release();await tick();await tick();assert.equal(notifications,0);cache.setPaused(false);assert.equal(notifications,1);stop();let hot=0;cache.setPaused(true);const stopHot=cache.acquire('in-flight',()=>hot++);assert.equal(hot,0);cache.setPaused(false);assert.equal(hot,1);stopHot()}finally{globalThis.fetch=saved}
});

test('Temporary thumbnails use retained frames from the same media version and source range',async()=>{
 const saved=globalThis.fetch;
 globalThis.fetch=async()=>new Response(new Blob(['cached image']));
 const key=(time:number,version='original')=>`yh-media://frame/clip?us=${time}&v=${version}`;
 try{
  const cache=new ThumbnailCache(1);
  const unsubscribe=cache.acquire(key(120),()=>{});
  await tick();await tick();unsubscribe();
  const retained:number[]=[];
  const release=cache.holdNearby(key(100),90,130,(_src,time)=>retained.push(time));
  cache.holdNearby(key(100,'changed'),90,130,(_src,time)=>retained.push(time))();
  cache.holdNearby(key(100),90,110,(_src,time)=>retained.push(time))();
  const replacement=cache.acquire(key(160),()=>{});
  await tick();await tick();
  cache.holdNearby(key(100),90,130,(_src,time)=>retained.push(time))();
  assert.deepEqual(retained,[120,120]);
  release();
  cache.holdNearby(key(100),90,130,(_src,time)=>retained.push(time))();
  assert.deepEqual(retained,[120,120],'Unused fallback can be evicted after release');
  replacement();
 }finally{globalThis.fetch=saved}
});
