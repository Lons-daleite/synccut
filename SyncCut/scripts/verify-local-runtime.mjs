import {_electron as electron} from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const out=path.resolve('evidence/local-runtime/run-'+Date.now());
const executable=path.resolve(process.env.SYNCCUT_TEST_EXE??'release/independent/SyncCut.exe');
await fs.mkdir(path.join(out,'profile'),{recursive:true});
if(process.env.SYNCCUT_TEST_EXE===undefined)assert.ok(await fs.stat(path.join(path.dirname(executable),'runtime/python/python.exe')));
await fs.writeFile(path.join(out,'profile/runtime.json'),JSON.stringify({ffmpeg:'D:/Tool/video-similarity-detector/merge-env/ffmpeg.exe',ffprobe:'D:/Tool/video-similarity-detector/merge-env/ffprobe.exe',python:'D:/Tool/AutoClip/.venv/Scripts/python.exe',engine:'D:/Tool/AutoClip'}));
const env={...process.env,SYNCCUT_USER_DATA:path.join(out,'profile'),SYNCCUT_HIDE:'1'};
for(const key of ['ELECTRON_RUN_AS_NODE','SYNCCUT_FFMPEG','SYNCCUT_FFPROBE','SYNCCUT_PYTHON','SYNCCUT_AUTOCLIP','PYTHONHOME','PYTHONPATH'])delete env[key];
const pathKey=Object.keys(env).find(k=>k.toLowerCase()==='path');
env[pathKey]=env[pathKey].split(path.delimiter).filter(p=>!/(AutoClip|video-similarity-detector)/i.test(p)).join(path.delimiter);
let app;
const proof={date:new Date().toISOString(),checks:[]};
try{
 app=await electron.launch({executablePath:executable,env});
 const page=await app.firstWindow();await page.waitForSelector('.workspace');
 async function command(c){const r=await page.evaluate(c=>window.SyncCut.command(c),c);assert.ok(r.ok,r.message);return r.value}
 const state=async()=>(await page.evaluate(()=>window.SyncCut.state())).value;
 async function pick(files){await app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files})},files)}
 async function wait(fn){const end=Date.now()+180000;while(Date.now()<end){if(await fn())return;await page.waitForTimeout(100)}throw Error('Timed out')}
 const settings=await page.evaluate(()=>window.SyncCut.settings({type:'read'}));assert.ok(settings.ok);
 const cache=await page.evaluate(()=>window.SyncCut.settings({type:'cacheRead'}));assert.ok(cache.ok,cache.message);
 const mediaIndex=path.join(cache.value.cache.path,'shared','media-index');
 const paths=settings.value.state.active;assert.deepEqual(Object.keys(paths).sort(),['ffmpeg','ffprobe','python']);
 const runtime=path.join(path.dirname(executable),'runtime');
 for(const value of Object.values(paths))assert.ok(value.startsWith(runtime+path.sep),value);
 const check=await page.evaluate(paths=>window.SyncCut.settings({type:'check',paths}),paths);assert.ok(check.ok,check.message);assert.ok(check.value.checks.every(x=>x.ok),JSON.stringify(check));proof.checks.push({name:'Local paths, migration and actual component imports',paths,result:check.value.checks});
 if(process.env.SYNCCUT_TEST_LEGACY_PROJECT){
  await pick([path.resolve(process.env.SYNCCUT_TEST_LEGACY_PROJECT)]);await command({type:'open'});
  const legacy=(await state()).project;
  assert.ok(legacy.matchRuns.length>0&&legacy.drafts.length>0&&legacy.clips.some(c=>c.trackId==='video-b'));
  proof.checks.push('Saved legacy reports and drafts open in the portable build');
 }
 await command({type:'new',name:'本地运行环境验证'});
 await pick([path.resolve('evidence/m0/fixtures/A_gap.mp4')]);await command({type:'import',role:'A',expectedRevision:0});
 await pick([1,2,3].map(i=>path.resolve(`evidence/m0/fixtures/sources/B0${i}.mp4`)));await command({type:'import',role:'B',expectedRevision:(await state()).project.revision});
 assert.equal((await state()).project.assets.length,4);
 for(const asset of (await state()).project.assets){const meta=JSON.parse(await fs.readFile(path.join(mediaIndex,path.dirname(asset.ptsIndexRef),'metadata.json'),'utf8'));assert.equal(meta.indexRoute,'h264-metadata');}
 proof.checks.push('Packaged imports use the dedicated H264 metadata decoder');
 const matchSettings={frameSimilarity:95,segmentCoverage:90,maxGapUs:300000,minSegmentUs:500000,selectionStrategy:'wholePathRetimed'};
 async function match(){
  await command({type:'matchStart',expectedRevision:(await state()).project.revision,settings:matchSettings});
  await wait(async()=>['completed','failed'].includes((await state()).matchTask?.status));
  const result=await state();assert.equal(result.matchTask.status,'completed',result.matchTask.message);
  return result.project.matchRuns.at(-1);
 }
 const cold=await match();assert.equal(cold.engine.name,'Video Alignment CPU');assert.ok(cold.cache.frameMisses>0);
 const run=await match();assert.ok(run.cache.verificationHit);assert.notEqual(run.id,cold.id);
 assert.deepEqual(run.candidates.map(c=>c.mapping),cold.candidates.map(c=>c.mapping));
 const candidates=run.candidates.filter(c=>c.eligibleForDraft&&!c.reviewReasons.includes('alternative_candidate'));assert.equal(candidates.length,3);
 proof.checks.push('Warm matching reuses verified results and keeps frame mappings');
 await command({type:'reviewCandidates',runId:run.id,candidateIds:candidates.map(c=>c.id),decision:'accepted',expectedRevision:(await state()).project.revision});
 await command({type:'generateDraft',runId:run.id,expectedRevision:(await state()).project.revision});assert.equal((await state()).project.clips.filter(c=>c.trackId==='video-b').length,3);
 const output=path.join(out,'e2e-'+Date.now()+'.mp4');await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file})},output);
 await command({type:'exportStart',settings:{container:'mp4',codec:'h264',quality:'high'}});await wait(async()=>['completed','failed'].includes((await state()).exportTask?.status));assert.equal((await state()).exportTask.status,'completed',(await state()).exportTask.message);assert.ok((await fs.stat(output)).size>1000);
 proof.checks.push('Packaged application: import A + 3 B, CPU match, 3 candidate draft, real MP4 export');
 if(process.env.SYNCCUT_TEST_AV1){
 const av1=path.resolve(process.env.SYNCCUT_TEST_AV1);await pick([av1]);await command({type:'import',role:'B',expectedRevision:(await state()).project.revision});
 const imported=(await state()).project.assets.find(a=>a.path===av1);assert.ok(imported);assert.equal(imported.frameCount,1800);
 const index=JSON.parse(await fs.readFile(path.join(mediaIndex,path.dirname(imported.ptsIndexRef),'metadata.json'),'utf8'));assert.equal(index.indexRoute,'av1-nvdec');
 proof.checks.push('Packaged actual 4K60 AV1 sample uses NVDEC and imports all 1800 frames');}
 proof.date=new Date().toISOString();proof.success=true;
}catch(e){proof.success=false;proof.error=e.stack;process.exitCode=1}
finally{await app?.evaluate(({app})=>app.exit(0)).catch(()=>{});await fs.writeFile(path.join(out,'verification.json'),JSON.stringify(proof,null,2));await fs.writeFile('evidence/local-runtime/latest.json',JSON.stringify({out,...proof},null,2));console.log(JSON.stringify(proof,null,2))}
