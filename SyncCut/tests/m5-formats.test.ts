import test from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs/promises';import path from 'node:path';
import {MediaService,execute} from '../src/main/media';import {ProjectService} from '../src/main/project-service';import {ExportService} from '../src/main/export-service';
const root=path.resolve('evidence/m5/formats-'+Date.now()),bin='../runtime/ffmpeg',ffmpeg=bin+'/ffmpeg.exe',ffprobe=bin+'/ffprobe.exe';
test('M5 precise index parity across HEVC B frames and VFR; VFR/offset/rotation complete exports',{timeout:180000},async()=>{
 await fs.mkdir(root,{recursive:true});const media=new MediaService({ffmpeg,ffprobe,cacheDir:path.join(root,'cache')}),checks:any[]=[];
 const hevc=path.join(root,'hevc.mp4');await execute(ffmpeg,['-y','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30:duration=3','-c:v','libx265','-x265-params','pools=2:log-level=error','-threads','2',hevc]);
 const rotated=path.join(root,'rotated.mp4');await execute(ffmpeg,['-y','-v','error','-display_rotation:v:0','90','-i',path.resolve('evidence/m1/fixtures/A.mp4'),'-c','copy',rotated]);
 const negative=path.join(root,'negative.mkv');await execute(ffmpeg,['-y','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=4','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=4','-vf','setpts=PTS-1/TB','-af','asetpts=PTS-1/TB','-fps_mode','passthrough','-avoid_negative_ts','disabled','-c:v','libx264','-preset','ultrafast','-threads','2','-c:a','pcm_s16le',negative]);
 const badProbe=JSON.parse(await execute(ffprobe,['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-of','json',negative]));
 const missing=badProbe.frames.filter((f:any)=>f.best_effort_timestamp_time===undefined).length;assert.equal(missing,24);
 await assert.rejects(()=>media.probe(negative,'A'),/缺失时间戳/);
 checks.push({name:'missing timestamp fixture rejected',missingFrames:missing,automaticRepair:false});
 // A real TS with signed negative timestamps, unlike MKV's missing leading PTS above.
 const signed=path.join(root,'signed.ts');await execute(ffmpeg,['-y','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=4','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=4','-c:v','libx264','-preset','ultrafast','-threads','2','-c:a','aac','-output_ts_offset','-1','-mpegts_copyts','1','-muxdelay','0','-avoid_negative_ts','disabled',signed]);
 for(const file of [hevc,rotated,signed,path.resolve('evidence/m1/fixtures/B-vfr.mp4'),path.resolve('evidence/m1/fixtures/B-offset.mp4')]){
  const asset=await media.probe(file,'A');const frames=JSON.parse(await execute(ffprobe,['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-of','json',file])).frames.filter((f:any)=>f.best_effort_timestamp_time!==undefined).map((f:any)=>Math.round(Number(f.best_effort_timestamp_time)*1e6));
  assert.deepEqual(await media.frames(asset),frames.map((x:number)=>x-frames[0]));
  const p=new ProjectService(media,path.join(root,'recovery'));await p.newProject('格式回归');await p.importFiles('A',[file],0);const output=path.join(root,path.basename(file)+'.export.mp4');
  const exporter=new ExportService({root:path.join(root,'exports'),ffmpeg,ffprobe},()=>{});await exporter.start(p.project!,output,{container:'mp4',codec:'h264',quality:'high'});await exporter.settled();assert.equal(exporter.task!.status,'completed',exporter.task!.message);
  const exported=await media.probe(output,'A'),outFrames=await media.frames(exported);assert.equal(outFrames.length,frames.length);const sourcePts=await media.frames(asset);const maxPtsErrorUs=Math.max(...outFrames.map((v,i)=>Math.abs(v-sourcePts[i])));assert.ok(maxPtsErrorUs<=1000,String(maxPtsErrorUs));
  if(file===rotated)assert.equal(Math.abs(asset.rotation),90,'Fixture must contain actual display-matrix rotation');
  const expectedRotated=Math.abs(asset.rotation)%180===90,outRotated=Math.abs(exported.rotation)%180===90;assert.equal(outRotated?exported.height:exported.width,expectedRotated?asset.height:asset.width);assert.equal(outRotated?exported.width:exported.height,expectedRotated?asset.width:asset.height);if(exporter.task!.videoMode!=='copy')assert.equal(exported.rotation,0);
  // Compare actual decoded picture sequence, including automatic rotation.
  const imageFiles=[path.join(root,path.basename(file)+'.source.rgb'),path.join(root,path.basename(file)+'.out.rgb')];
  for(const [i,input] of [file,output].entries())await execute(ffmpeg,['-y','-v','error','-i',input,'-map','0:v:0','-vf','scale=32:18','-fps_mode','passthrough','-pix_fmt','rgb24','-f','rawvideo',imageFiles[i]]);
  const [a,b]=await Promise.all(imageFiles.map(f=>fs.readFile(f)));assert.equal(a.length,b.length);let sum=0;for(let i=0;i<a.length;i++)sum+=Math.abs(a[i]-b[i]);const mae=sum/a.length;assert.ok(mae<5,String(mae));
  checks.push({name:path.basename(file),frames:frames.length,sourceStartUs:asset.sourceStartUs,variable:asset.variableFrameRate,rotation:asset.rotation,maxPtsErrorUs,mae});p.dispose();
 }
 assert.ok(checks.find(x=>x.name==='signed.ts').sourceStartUs<0,'Fixture must have real negative presentation timestamps');
 await fs.writeFile(path.join(root,'acceptance.json'),JSON.stringify({success:true,checks,scope:'Real full exports and decoded PTS/picture comparison. HDR tone mapping and audio offset listening not covered.'},null,2));await fs.writeFile('evidence/m5/formats-latest.json',JSON.stringify({directory:root,success:true,checks},null,2));
});
