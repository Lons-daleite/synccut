import test from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs/promises';import path from 'node:path';
import {MediaService} from '../src/main/media';import {ProjectService} from '../src/main/project-service';import {MatchService} from '../src/main/match-service';
import {defaultMatchSettings} from '../src/shared/match';
const root=path.resolve('evidence/m5/cancel-'+Date.now());
const corrupt=process.env.M5_CANCEL_MODE!=='normal';
test(`M5 five real worker cancel/resume cycles (${corrupt?'immediate cache corruption':'normal resume'})`,{timeout:360000},async()=>{
 const media=new MediaService({cacheDir:path.join(root,'media'),ffprobe:'../runtime/ffmpeg/ffprobe.exe',ffmpeg:'../runtime/ffmpeg/ffmpeg.exe'}),service=new ProjectService(media,path.join(root,'recovery'));
 const results:any[]=[];let matcher:MatchService|undefined;try{
 await service.newProject('取消压力');await service.importFiles('A',[path.resolve('evidence/m0/fixtures/A_clean.mp4')],0);await service.importFiles('B',[1,2,3].map(n=>path.resolve(`evidence/m0/fixtures/sources/B0${n}.mp4`)),service.project!.revision);
 matcher=new MatchService(service,{root:path.join(root,'jobs'),python:'../runtime/python/python.exe',worker:path.resolve('worker/match_worker.py')});
 for(let i=0;i<5;i++){
  await matcher.start(service.project!.revision,{...defaultMatchSettings,frameSimilarity:85+i});const deadline=Date.now()+60000;
  while(!['step2','step3','step4'].includes(service.matchTask!.stage)&&matcher.active){if(Date.now()>deadline)throw Error('No extraction completion');await new Promise(r=>setTimeout(r,10))}
  assert.ok(matcher.active,'Task finished before cancellation trigger');const id=service.matchTask!.id,pid=service.matchTask!.workerPid,started=Date.now();await matcher.cancel();assert.equal(service.matchTask!.status,'cancelled');
  if(pid)assert.throws(()=>process.kill(pid,0));const file=path.join(root,'jobs',id,'artifacts/independent-v1/reference/compact_frames.npy');
  // Intentionally no retry: reproduce T13 rather than hiding an OS sharing failure.
  if(corrupt)await fs.writeFile(file,'damaged cache');await matcher.resume();await matcher.settled();assert.equal(service.matchTask!.status,'completed',service.matchTask!.message);
  results.push({iteration:i+1,id,pid,cancelAndResumeMs:Date.now()-started,cacheWritableImmediately:corrupt?true:null});
 }
 await fs.writeFile(path.join(root,'acceptance.json'),JSON.stringify({success:true,results,scope:corrupt?'5 cancel / immediate corruption / rebuild cycles, no retries':'5 normal cancel / resume cycles, no forced cache changes'},null,2));await fs.writeFile(`evidence/m5/cancel-${corrupt?'corrupt':'normal'}-latest.json`,JSON.stringify({directory:root,success:true,results},null,2));
 }finally{if(matcher?.active)await matcher.cancel();service.dispose()}
});
