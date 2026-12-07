import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {CacheManagement} from '../src/main/cache-management';
import {migrateLegacyCache} from '../src/main/cache-migration';
import {atomicJson,legacyProjectExtension,projectFileName} from '../src/main/storage';
import {exists} from '../src/main/cache-layout';
import {prepareBrowserCache} from '../src/main/browser-cache';
import {userDataPath} from '../src/main/user-data';
import {legacyBrand,legacyBrandKey} from '../src/shared/legacy-brand';

async function write(file:string,value:string){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,value);return file}

test('legacy migration keeps hard links, requests and reports, and can run again',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'SyncCut-cache-test-'));
 try{
  const data=path.join(root,'profile'),old=path.join(data,'match-jobs'),cache=new CacheManagement(data);
  const contents='staged original';const sha=createHash('sha256').update(contents).digest('hex');
  const blob=await write(path.join(data,'media-cache','matching-v1','inputs',sha+'.mp4'),contents);
  const job=path.join(old,'job-a');await fs.mkdir(path.join(job,'inputs'),{recursive:true});
  await fs.link(blob,path.join(job,'inputs','reference.mp4'));
  await atomicJson(path.join(old,'job-a.request.json'),{jobId:'job-a',projectId:'project-a',revision:8,payload:{reference:{sha256:sha,path:path.join(root,'offline.mp4')},sources:[]}});
  await atomicJson(path.join(old,'job-a-a.pts.json'),[0,50000]);
  await atomicJson(path.join(job,'step1.complete.json'),{protected:true});
  await atomicJson(path.join(old,'report-only','match-run.json'),{id:'report-only',projectId:'project-a',revision:4,status:'completed',inputFingerprints:{a:sha}});
  await write(path.join(data,'media-cache','filmstrip-v1',sha,'0.jpg'),'filmstrip');
  await write(path.join(data,'media-cache','matching-v1','frames','old-key','cover'),'legacy derivative');
  await cache.initialize();const result=await migrateLegacyCache(cache.layout);
  assert.equal(result.manifests.length,2);assert.equal(await exists(old),false);
  const unresolved=(await cache.layout.jobs('project-a')).find(j=>j.manifest.jobId==='job-a')!;
  assert.equal(unresolved.manifest.status,'interrupted');
  assert.equal(await fs.readFile(path.join(unresolved.resume,'step1.complete.json'),'utf8'),'{\n  "protected": true\n}');
  assert.equal(JSON.parse(await fs.readFile(unresolved.request,'utf8')).jobId,'job-a');
  const relocated=path.join(cache.layout.inputs,sha,sha+'.mp4');
  assert.equal((await fs.stat(relocated,{bigint:true})).ino,(await fs.stat(path.join(unresolved.inputs,'reference.mp4'),{bigint:true})).ino);
  assert.equal(JSON.parse(await fs.readFile(cache.layout.report('report-only'),'utf8')).projectId,'project-a');
  assert.equal((await migrateLegacyCache(cache.layout)).done,true);
  assert.equal((await cache.plan({kinds:['thumbnails','matching','inputs','artifacts']},null)).preview.files,0);
  const destination=path.join(root,'selected');await fs.mkdir(destination);
  await cache.move(destination);
  const restarted=new CacheManagement(data);await restarted.initialize();await migrateLegacyCache(restarted.layout);
  assert.equal(restarted.layout.root,await fs.realpath(path.join(destination,'SyncCut-cache')));
  assert.equal(await fs.readFile(path.join(restarted.layout.inputs,sha,sha+'.mp4'),'utf8'),contents);
  assert.equal(await exists(restarted.layout.report('report-only')),true);
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test('cleanup protects another project, an interrupted job and external hard links',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'SyncCut-cache-refs-'));
 try{
  const cache=new CacheManagement(path.join(root,'profile'));await cache.initialize();await migrateLegacyCache(cache.layout);
  const a=await cache.layout.createJob('a',1,[]),b=await cache.layout.createJob('b',1,[]),paused=await cache.layout.createJob('a',2,[]);
  for(const job of [a,b]){
   await job.update('completed');
   await atomicJson(cache.layout.report(job.manifest.jobId),{id:job.manifest.jobId,status:'completed',projectId:job.manifest.projectId});
   await atomicJson(job.refs,['matching/frames/used-by-two']);
  }
  await paused.update('interrupted');await atomicJson(paused.refs,['matching/frames/used-by-paused']);
  const shared=await write(path.join(cache.layout.matching,'frames','used-by-two','index'),'shared');
  const pausedShared=await write(path.join(cache.layout.matching,'frames','used-by-paused','index'),'paused');
  const intermediate=await write(path.join(a.artifacts,'data'),'hardlinked');
  const external=path.join(root,'original');await fs.link(intermediate,external);
  const eligible=await cache.plan({kinds:['artifacts','matching'],projects:['a']},null);
  assert.equal(eligible.preview.files,1);assert.equal(eligible.preview.bytes,0);
  assert.deepEqual(await cache.clear(eligible),{files:1,bytes:0,failed:0});
  assert.equal(await exists(shared),true);assert.equal(await exists(pausedShared),true);
  assert.equal(await fs.readFile(external,'utf8'),'hardlinked');assert.equal(await exists(cache.layout.report(a.manifest.jobId)),true);
  const global=await cache.plan({kinds:['matching']},null);assert.equal(global.preview.files,1);
  const sharedOnly=await cache.plan({kinds:['shared']},null);
  assert.equal(sharedOnly.preview.files,1);
  const changed=await write(path.join(path.dirname(shared),'changed'),'before');
  const both=await cache.plan({kinds:['matching','shared']},null);
  assert.equal(both.preview.files,2);
  assert.equal(both.preview.bytes,Buffer.byteLength('sharedbefore'));
  await fs.writeFile(changed,'modified after the cleanup plan');
  const seen:number[]=[];
  assert.deepEqual(await cache.clear(both,event=>seen.push(event.processed)),{files:1,bytes:6,failed:1});
  assert.deepEqual(seen,[0,1,2]);
  assert.equal(await exists(shared),false);assert.equal(await exists(pausedShared),true);assert.equal(await exists(changed),true);
  assert.equal(projectFileName('example' + legacyProjectExtension),'example.bidui');
  assert.equal(projectFileName('example.bidui'),'example.bidui');
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test('Existing installs reuse the profile and browser cache owned by the previous release',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'SyncCut-profile-'));
 try{
  assert.equal(userDataPath(root,{}),path.join(root,'SyncCut'));
  assert.equal(userDataPath(root,{SYNCCUT_PROFILE:'independent'}),path.join(root,'SyncCut-Independent'));
  const previous=path.join(await fs.realpath(root),legacyBrand);
  const session=path.join(previous,'video-cache','browser-session');
  await write(path.join(session,`.${legacyBrandKey}-owner`),previous);
  await write(path.join(session,'Local Storage','fixture'),'existing preferences');
  assert.equal(userDataPath(root,{}),previous);
  assert.equal(prepareBrowserCache(previous).directory,session);
  assert.equal(await fs.readFile(path.join(session,'.synccut-owner'),'utf8'),previous);
  assert.equal(await fs.readFile(path.join(session,'Local Storage','fixture'),'utf8'),'existing preferences');
 }finally{await fs.rm(root,{recursive:true,force:true})}
});
