import test from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs/promises';import path from 'node:path';
import {SettingsService} from '../src/main/settings';import {MediaService} from '../src/main/media';
const root=path.resolve('evidence/m5/settings-'+Date.now()),runtime=path.resolve('../runtime'),defaults={ffmpeg:path.join(runtime,'ffmpeg/ffmpeg.exe'),ffprobe:path.join(runtime,'ffmpeg/ffprobe.exe'),python:path.join(runtime,'python/python.exe')};

test('legacy default paths migrate to local components while custom paths remain',async()=>{
 await fs.mkdir(root,{recursive:true});const file=path.join(root,'legacy.json');
 await fs.writeFile(file,JSON.stringify({ffmpeg:'D:\\Tool\\video-similarity-detector\\merge-env\\ffmpeg.exe',ffprobe:'E:/custom/ffprobe.exe',python:'D:/Tool/AutoClip/.venv/Scripts/python.exe',engine:'D:/Tool/AutoClip'}));
 const settings=new SettingsService(file,defaults);await settings.initialize({});
 assert.deepEqual(settings.active,{...defaults,ffprobe:'E:/custom/ffprobe.exe'});
});
test('M5 environment selection persists; actual CPU modules checked; invalid save preserves settings',{timeout:120000},async()=>{
 await fs.mkdir(root,{recursive:true});const file=path.join(root,'runtime.json'),settings=new SettingsService(file,defaults);await settings.initialize({});assert.deepEqual(settings.active,defaults);
 const checks=await settings.check(defaults);assert.ok(checks.every(c=>c.ok),JSON.stringify(checks));await settings.save(defaults);const saved=await fs.readFile(file,'utf8');
 await assert.rejects(()=>settings.save({...defaults,ffprobe:path.join(root,'missing.exe')}));assert.equal(await fs.readFile(file,'utf8'),saved);
 const next=new SettingsService(file,{...defaults,python:'missing'});await next.initialize({});assert.deepEqual(next.active,defaults);
 const overridden=new SettingsService(file,defaults);await overridden.initialize({SYNCCUT_PYTHON:'explicit-test-python'});assert.equal(overridden.active.python,'explicit-test-python');assert.equal(overridden.saved.python,defaults.python);
 await fs.writeFile(file,'broken json');await next.initialize({});assert.ok(next.warning);assert.equal(next.active.python,'missing');assert.equal(await fs.readFile(file,'utf8'),'broken json');
 await fs.writeFile(path.join(root,'environment.json'),JSON.stringify({success:true,checks,invalidSavePreserved:true,corruptConfigReported:true},null,2));
});
test('M5 cache clearing preserves source, projects, recovery, match cache, unknown entries and rebuilds frames',{timeout:120000},async()=>{
 const cache=path.join(root,'media'),media=new MediaService({...defaults,cacheDir:cache});const source=path.resolve('evidence/m1/fixtures/A.mp4');const asset=await media.probe(source,'A');const original=await media.frames(asset);await media.filmstrip(asset,0);
 const sentinels=['project.bidui','recovery/keep.json','match-jobs/step1.complete.json','media/unknown/keep.txt'];for(const name of sentinels){const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'keep')}
 const usage=await media.cacheUsage();assert.ok(usage.indexBytes>0&&usage.thumbnailBytes>0);
 await media.clearCache('thumbnails');assert.equal((await media.cacheUsage()).thumbnailBytes,0);assert.deepEqual(await media.frames(asset),original);
 await media.clearCache('media');assert.equal((await media.cacheUsage()).indexBytes,0);assert.deepEqual(await media.frames(asset),original);assert.ok(await media.filmstrip(asset,100000));
 for(const name of sentinels)assert.equal(await fs.readFile(path.join(root,name),'utf8'),'keep');
 const matching=path.join(cache,'matching-v1');await fs.mkdir(matching);await fs.writeFile(path.join(matching,'owned'),'matching');assert.ok((await media.cacheUsage()).matchingBytes!>0);await media.clearCache('matching');assert.equal((await media.cacheUsage()).matchingBytes,0);assert.deepEqual(await media.frames(asset),original);for(const name of sentinels)assert.equal(await fs.readFile(path.join(root,name),'utf8'),'keep');
 // A junction named like an owned cache directory must not delete its target.
 const external=path.join(root,'external');await fs.mkdir(external);await fs.writeFile(path.join(external,'keep'),'keep');const junction=path.join(cache,'v1-000000000000-'+'0'.repeat(64));await fs.symlink(external,junction,'junction');await media.clearCache('media');assert.equal(await fs.readFile(path.join(external,'keep'),'utf8'),'keep');
 await fs.writeFile(path.join(root,'cache.json'),JSON.stringify({success:true,before:usage,sentinelsPreserved:true,junctionTargetPreserved:true,framesRebuilt:original.length},null,2));
});
