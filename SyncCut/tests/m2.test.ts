import test from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs/promises';import path from 'node:path';
import {MediaService} from '../src/main/media';import {ProjectService} from '../src/main/project-service';import {MatchService} from '../src/main/match-service';import {defaultMatchSettings} from '../src/shared/match';import {parseProject} from '../src/main/storage';
const root=path.resolve('evidence/m2/service-'+Date.now()),fixture=path.resolve('evidence/m0/fixtures');
async function until(fn:()=>boolean,timeout=120000){const end=Date.now()+timeout;while(!fn()){if(Date.now()>end)throw Error('Timed out');await new Promise(r=>setTimeout(r,20))}}
test('M2 real worker, duplicate sources, drafts, stale revision, cancellation and resume',{timeout:180000},async()=>{
 await fs.mkdir(root,{recursive:true});const media=new MediaService({cacheDir:path.join(root,'media'),ffprobe:'../runtime/ffmpeg/ffprobe.exe',ffmpeg:'../runtime/ffmpeg/ffmpeg.exe'});
 const service=new ProjectService(media,path.join(root,'recovery'));await service.newProject('M2 服务验证');await service.importFiles('A',[path.join(fixture,'A_clean.mp4')],0);
 const duplicate=path.join(root,'重复源.mp4');await fs.copyFile(path.join(fixture,'sources/B03.mp4'),duplicate);
 await service.importFiles('B',[1,2,3].map(i=>path.join(fixture,`sources/B0${i}.mp4`)).concat(duplicate),service.project!.revision);
 const matcher=new MatchService(service,{root:path.join(root,'jobs'),python:'../runtime/python/python.exe',worker:path.resolve('worker/match_worker.py')});
 await matcher.start(service.project!.revision);await matcher.settled();assert.equal(service.matchTask!.status,'completed',service.matchTask!.message);
 const run=service.project!.matchRuns[0],alternates=run.candidates.filter(c=>c.aStartUs===0&&Math.abs(c.sourceInUs-3000000)<33334);assert.ok(new Set(alternates.map(c=>c.sourceAssetId)).size>=2,'Duplicate source must remain an alternative');assert.ok(run.cache?.trackedFrames!>0,'Default service matching uses the automatic continuous path');
 service.reviewCandidate(run.id,alternates[0].id,'accepted',service.project!.revision);service.reviewCandidate(run.id,alternates[1].id,'accepted',service.project!.revision);assert.equal(alternates[0].reviewState,'pending');
 service.generateDraft(run.id,service.project!.revision);const original=structuredClone(service.project!.clips),projectFile=path.join(root,'project.bidui');await service.save(projectFile);await service.open(projectFile);assert.deepEqual(service.project!.clips,original);
 const legacy=JSON.parse(await fs.readFile(projectFile,'utf8'));legacy.schemaVersion=1;legacy.clips=legacy.clips.filter((c:any)=>!c.trackId.endsWith('-b'));for(const t of legacy.tracks)if(t.role==='B')t.clipIds=[];delete legacy.matchRuns;delete legacy.drafts;delete legacy.activeDraftId;assert.equal(parseProject(JSON.stringify(legacy)).schemaVersion,3);
 service.project!.assets[0].status='changed';assert.throws(()=>service.generateDraft(run.id,service.project!.revision),/参考视频/);assert.deepEqual(service.project!.clips,original);service.project!.assets[0].status='online';
 await matcher.start(service.project!.revision);service.updateNote(service.project!.assets[0].id,'匹配期间修改修订号',service.project!.revision);await matcher.settled();assert.equal(service.matchTask!.status,'failed');assert.equal(service.project!.matchRuns.length,1);assert.deepEqual(service.project!.clips,original);
 // Cancel after a real completed extraction stage, then verify cached resume.
 await matcher.start(service.project!.revision,{...defaultMatchSettings,frameSimilarity:87});await until(()=>service.matchTask?.stage==='step2'||service.matchTask?.stage==='step3'||service.matchTask?.stage==='step4'||!matcher.active);if(matcher.active)await matcher.cancel();assert.equal(service.matchTask!.status,'cancelled');
 const job=service.matchTask!.id,frameCache=path.join(root,'media','matching-v1','frames');
 const [entry]=await fs.readdir(frameCache);await fs.writeFile(path.join(frameCache,entry,'compact_frames.npy'),'corrupted frame cache');
 const reports=path.join(root,'media','matching-v1','verification');
 for(const key of await fs.readdir(reports))await fs.writeFile(path.join(reports,key,'complete.json'),'corrupted receipt');
 await matcher.resume();await matcher.settled();assert.equal(service.matchTask!.status,'completed',service.matchTask!.message);assert.deepEqual(service.project!.clips,original);assert.equal(service.project!.matchRuns.length,2);assert.ok(service.project!.matchRuns.at(-1)!.cache!.frameMisses>0);
 await service.importFiles('B',[path.resolve('evidence/m1/fixtures/B24-no-audio.mp4')],service.project!.revision);const silent=service.project!.assets.at(-1)!;assert.equal(silent.audioStreamIndex,null);
 // A known first shot from B03, re-encoded to 24 fps with its audio removed.
 const silentRun={...structuredClone(run),id:'silent-run',revision:service.project!.revision,inputFingerprints:{[service.project!.referenceAssetId!]:service.project!.assets[0].fingerprint.sha256,[silent.id]:silent.fingerprint.sha256},candidates:[{...structuredClone(run.candidates[0]),id:'silent-candidate',matchRunId:'silent-run',sourceAssetId:silent.id,reviewState:'pending'}]};
 service.addMatchRun(silentRun,service.project!.id,service.project!.revision);service.reviewCandidate(silentRun.id,'silent-candidate','accepted',service.project!.revision);service.generateDraft(silentRun.id,service.project!.revision);assert.equal(service.project!.clips.filter(c=>c.trackId==='video-b').length,1);assert.equal(service.project!.clips.filter(c=>c.trackId==='audio-b').length,0);
 await fs.writeFile(path.join(root,'acceptance.json'),JSON.stringify({success:true,duplicateSources:alternates.map(c=>c.sourceAssetId),schemaMigration:true,staleResultRejected:true,changedReferenceRejected:true,noAudioSourceCreatesVideoOnly:true,corruptCacheRebuilt:true,cancelledJob:job,draftPreserved:true},null,2));service.dispose();
});
