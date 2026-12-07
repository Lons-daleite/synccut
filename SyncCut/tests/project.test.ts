import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {MediaService} from '../src/main/media';
import {ProjectService} from '../src/main/project-service';
import {parseProject,atomicJson} from '../src/main/storage';
import {adjacentFrame,createProject} from '../src/shared/model';

const evidence=path.resolve('evidence/m1');const fixtures=path.join(evidence,'fixtures');
const base=path.join(evidence,'integration-'+Date.now());
const config={cacheDir:path.join(base,'media-cache'),ffprobe:'../runtime/ffmpeg/ffprobe.exe',ffmpeg:'../runtime/ffmpeg/ffmpeg.exe'};
const checks:Record<string,unknown>[]=[];
const record=(check:string,data:unknown)=>checks.push({check,data});

test('M1 real media, identity, project persistence and recovery',{timeout:120000},async t=>{
 await fs.mkdir(base,{recursive:true});const media=new MediaService(config),service=new ProjectService(media,path.join(base,'recovery'),()=>{},80);
 await service.initialize();await service.newProject('M1 多素材验证');
 const projectFile=path.join(base,'项目.bidui');
 await assert.rejects(()=>service.save(projectFile),/A 参考视频/);
 await service.importFiles('A',[path.join(fixtures,'A.mp4')],service.project!.revision);
 await assert.rejects(()=>service.importFiles('A',[path.join(fixtures,'A.mp4')],service.project!.revision),/已有 A/);
 const imported=await service.importFiles('B',[path.join(fixtures,'left/同名素材.mp4'),path.join(fixtures,'right/同名素材.mp4'),path.join(fixtures,'B24-no-audio.mp4')],service.project!.revision);
 assert.equal(imported.added,3);const sources=service.project!.assets.filter(a=>a.role==='B');
 assert.notEqual(sources[0].id,sources[1].id);assert.notEqual(sources[0].fingerprint.sha256,sources[1].fingerprint.sha256);assert.equal(sources[0].name,sources[1].name);
 const duplicate=await service.importFiles('B',[path.join(fixtures,'A.mp4'),sources[0].path],service.project!.revision);assert.equal(duplicate.added,0);
 service.updateNote(sources[0].id,'左目录原片',service.project!.revision);service.updateEnabled(sources[1].id,false,service.project!.revision);
 const revision=service.project!.revision;assert.throws(()=>service.updateNote(sources[0].id,'迟到的修改',revision-1),/发生变化/);
 await service.save(projectFile);const saved=JSON.parse(await fs.readFile(projectFile,'utf8'));
 assert.equal(saved.assets.length,4);assert.equal(saved.sourceAssetIds.length,3);assert.equal(service.dirty,false);
 const reopened=new ProjectService(media,path.join(base,'recovery'));await reopened.initialize();await reopened.open(projectFile);
 assert.equal(reopened.asset(sources[0].id).note,'左目录原片');assert.equal(reopened.asset(sources[1].id).enabled,false);
 assert.deepEqual(reopened.project!.sourceAssetIds,saved.sourceAssetIds);assert.ok(reopened.project!.assets.every(a=>a.status==='online'));
 record('A01 identity and save/reopen',{assetIds:saved.assets.map((a:any)=>({name:a.name,id:a.id,sha256:a.fingerprint.sha256})),projectFile});

 await t.test('real PTS: 24 fps, VFR, nonzero timestamps and no audio',async()=>{
  const b24=sources[2];assert.equal(b24.audioStreamIndex,null);assert.equal(b24.sampleRate,null);assert.equal(b24.frameCount,192);assert.equal(b24.fpsNum/b24.fpsDen,24);
  const p24=await media.frames(b24);assert.equal(p24[0],0);assert.ok(Math.abs(p24[1]-41667)<=1);
  const vfr=await media.probe(path.join(fixtures,'B-vfr.mp4'),'B'),vpts=await media.frames(vfr);assert.equal(vfr.frameCount,192);assert.equal(vfr.variableFrameRate,true);
  assert.equal(vpts[0],0);assert.ok(vpts.some((p,i)=>i>0&&p-vpts[i-1]>66000));assert.ok(vpts.some((p,i)=>i>0&&p-vpts[i-1]<34000));
  assert.equal(adjacentFrame(vpts,0,1),66667);assert.equal(adjacentFrame(vpts,66667,-1),0);assert.equal(adjacentFrame(vpts,66667,1),100000);
  const offset=await media.probe(path.join(fixtures,'B-offset.mp4'),'B');assert.equal(offset.sourceStartUs,2000000);assert.equal((await media.frames(offset))[0],0);assert.equal(offset.durationUs,8000000);
  const odd=await media.probe(path.join(fixtures,"B & [pause] $test's.mp4"),'B');assert.equal(odd.frameCount,240);
  await assert.rejects(()=>media.probe(path.join(fixtures,'damaged.mp4'),'B'),/媒体读取失败/);
  record('PTS model',{b24:{count:b24.frameCount,pts:p24.slice(0,6)},vfr:{count:vfr.frameCount,pts:vpts.slice(0,10)},offsetStartUs:offset.sourceStartUs,noAudio:true,specialFilename:true,damagedRejected:true});
 });
 await t.test('offline relink refuses wrong same-name file, accepts relocated identical bytes',async()=>{
  // Operate only on disposable fixture copies created for this test.
  const movable=path.join(base,'movable.mp4');await fs.copyFile(sources[0].path,movable);
  await reopened.importFiles('B',[movable],reopened.project!.revision);const asset=reopened.project!.assets.find(a=>a.path===movable)!;
  assert.ok(asset);await reopened.save(projectFile);const moved=path.join(base,'relocated.mp4');await fs.rename(movable,moved);
  await reopened.open(projectFile);assert.equal(reopened.asset(asset.id).status,'offline');
  const before=structuredClone(reopened.asset(asset.id));await assert.rejects(()=>reopened.relink(asset.id,sources[1].path,reopened.project!.revision),/不一致/);assert.deepEqual(reopened.asset(asset.id),before);
  await reopened.relink(asset.id,moved,reopened.project!.revision);assert.equal(reopened.asset(asset.id).id,asset.id);assert.equal(reopened.asset(asset.id).status,'online');
  await reopened.save(projectFile);await reopened.open(projectFile);assert.equal(reopened.asset(asset.id).path,moved);
  record('offline/relink',{id:asset.id,wrongFileRejected:true,relocatedPath:moved});
 });
 await t.test('backup, failure before replace, recovery after a new process-like service',async()=>{
  const oldText=await fs.readFile(projectFile,'utf8');reopened.updateNote(sources[0].id,'第二版备注',reopened.project!.revision);await reopened.save(projectFile);
  assert.equal(await fs.readFile(projectFile+'.bak','utf8'),JSON.stringify(JSON.parse(oldText),null,2));
  const good=await fs.readFile(projectFile,'utf8');const next=JSON.parse(good);next.name='不应写入';
  await assert.rejects(()=>atomicJson(projectFile,next,{backup:true,validate:parseProject,beforeRename:async()=>{throw Error('injected-before-rename')}}),/injected/);
  assert.equal(await fs.readFile(projectFile,'utf8'),good);
  reopened.updateNote(sources[0].id,'异常退出前未保存的备注',reopened.project!.revision);await reopened.autosave();
  const fresh=new ProjectService(media,path.join(base,'recovery'));await fresh.initialize();assert.ok(fresh.state().recoveries.some(r=>r.id===reopened.project!.id));
  await fresh.restore(reopened.project!.id);assert.equal(fresh.asset(sources[0].id).note,'异常退出前未保存的备注');assert.equal(fresh.dirty,true);assert.equal(await fs.readFile(projectFile,'utf8'),good);
  await fresh.save();assert.equal(fresh.state().recoveries.length,0);fresh.dispose();
  record('save failure and recovery',{previousFilePreserved:true,backupParsed:true,recoveryRequiresChoice:true,recoveredNote:'异常退出前未保存的备注'});
 });
 await t.test('relative paths follow a moved project folder',async()=>{
  const folder=path.join(base,'portable');await fs.mkdir(folder);const original=path.join(folder,'a.mp4');await fs.copyFile(path.join(fixtures,'A.mp4'),original);
  const portable=new ProjectService(media,path.join(base,'portable-recovery'));await portable.newProject('相对路径');await portable.importFiles('A',[original],0);await portable.save(path.join(folder,'项目.bidui'));
  const moved=path.join(base,'portable-moved');await fs.rename(folder,moved);await portable.open(path.join(moved,'项目.bidui'));assert.equal(portable.project!.assets[0].status,'online');assert.equal(portable.project!.assets[0].path,path.join(moved,'a.mp4'));portable.dispose();record('relative-path relocation',{passed:true});
 });
 await t.test('schema, invalid references and dirty state on failed save',async()=>{
  assert.throws(()=>parseProject('{bad'),/有效 JSON/);assert.throws(()=>parseProject(JSON.stringify({...saved,schemaVersion:4})),/不支持项目格式版本/);
  const bad=structuredClone(saved);bad.sourceAssetIds.push(bad.sourceAssetIds[0]);assert.throws(()=>parseProject(JSON.stringify(bad)),/B 引用/);
  assert.throws(()=>parseProject(JSON.stringify({...saved,id:'../outside'})),/项目结构/);
  const before=service.state();await assert.rejects(()=>service.open(path.join(fixtures,'damaged.mp4')),/JSON/);assert.deepEqual(service.state(),before);
  service.updateNote(sources[0].id,'保存失败应保留',service.project!.revision);const dir=path.join(base,'blocked.bidui');await fs.mkdir(dir);await assert.rejects(()=>service.save(dir));assert.equal(service.dirty,true);assert.equal(service.asset(sources[0].id).note,'保存失败应保留');
  record('invalid/failure handling',{schemaRejected:true,oldSessionKept:true,dirtyStateKept:true});
 });
 await t.test('damaged primary file can open its validated backup without overwriting it',async()=>{
  const damaged=path.join(base,'损坏项目.bidui');await fs.copyFile(projectFile,damaged+'.bak');await fs.writeFile(damaged,'{broken');
  const backup=new ProjectService(media,path.join(base,'backup-recovery'));await backup.openBackup(damaged);
  assert.equal(backup.filePath,null);assert.equal(backup.dirty,true);assert.equal(backup.project!.id,reopened.project!.id);assert.equal(await fs.readFile(damaged,'utf8'),'{broken');backup.dispose();record('backup recovery',{sourceUntouched:true,requiresSaveAs:true});
 });
 await t.test('missing frame cache regenerates, changed files stay unresolved',async()=>{
  const file=media.cachePath(sources[2].ptsIndexRef);await fs.rm(file);assert.equal((await media.frames(sources[2])).length,192);
  const changedFile=path.join(base,'changed.mp4');await fs.copyFile(sources[0].path,changedFile);await service.importFiles('B',[changedFile],service.project!.revision);const asset=service.project!.assets.find(a=>a.path===changedFile)!;
  await fs.appendFile(changedFile,'changed');await service.recheck();assert.equal(service.asset(asset.id).status,'changed');record('cache and changed media',{cacheRebuilt:true,changedFileBlocked:true});
 });
 await t.test('idle recovery timer writes real data',async()=>{
  service.updateNote(sources[0].id,'空闲自动保存',service.project!.revision);
  const deadline=Date.now()+3000;while(!service.recoveryAt&&Date.now()<deadline)await new Promise(r=>setTimeout(r,40));assert.ok(service.recoveryAt);record('idle recovery',{testIntervalMs:80,productionIntervalMs:30000,recoveryAt:service.recoveryAt});
 });
 service.dispose();reopened.dispose();
 await fs.writeFile(path.join(evidence,'integration.json'),JSON.stringify({scope:'Node service integration with real ffprobe/FFmpeg media and filesystem; not UI acceptance',checks},null,2));
});
