import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProject,type Clip} from '../src/shared/model';
import {clipRate,sourceDuration} from '../src/shared/clip-timing';
import {applyTimeline,gestureDelta,sourceTime,syncDraft} from '../src/shared/timeline';
import {parseProject} from '../src/main/storage';
import {MediaService,execute} from '../src/main/media';
import {ExportService} from '../src/main/export-service';

test('Precision speed changes linked clips and stays aligned through edits, reload and real export',{timeout:60000},async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'SyncCut-rate-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const ffmpeg=path.resolve('../runtime/ffmpeg/ffmpeg.exe'),ffprobe=path.resolve('../runtime/ffmpeg/ffprobe.exe');
 const source=path.join(root,'source.mp4');
 const colors=['red','lime','blue','white'];
 const pictures=colors.map((color,i)=>`color=c=${color}:s=320x180:r=30:d=1[c${i}]`).join(';');
 await execute(ffmpeg,['-v','error','-f','lavfi','-i',pictures+';[c0][c1][c2][c3]concat=n=4:v=1:a=0',
  '-f','lavfi','-i',"aevalsrc=0.2*sin(2*PI*440*t)*(between(t\\,0.2\\,0.65)+between(t\\,1.2\\,1.45)):s=48000:d=4",
  '-c:v','libx264','-c:a','aac',source]);
 const media=new MediaService({cacheDir:path.join(root,'cache'),ffmpeg,ffprobe});
 const a=await media.probe(source,'A'),b={...a,id:'source-b',role:'B' as const};
 const p=createProject('Speed test');
 p.assets=[a,b];p.referenceAssetId=a.id;p.sourceAssetIds=[b.id];
 const first:Clip={id:'first-b',trackId:'video-b',sourceAssetId:b.id,groupId:'first',linkGroupId:'first-link',timelineStartUs:0,sourceInUs:990000,durationUs:2000000,gain:1,note:''};
 const second:Clip={...first,id:'second-b',groupId:'second',linkGroupId:'second-link',timelineStartUs:2000000,sourceInUs:0};
 p.clips=[first,{...first,id:'first-audio',trackId:'audio-b'},second,{...second,id:'second-audio',trackId:'audio-b'}];
 syncDraft(p);
 assert.equal(clipRate(parseProject(JSON.stringify(p)).clips[0]),1);
 const range=(c:Clip,rate:number)=>({clipId:c.id,sourceAssetId:c.sourceAssetId,sourceInUs:c.sourceInUs,durationUs:c.durationUs,playbackRate:rate});
 const edited=applyTimeline(p,{kind:'precisePair',ranges:[range(first,.5),range(second,2)]});
 assert.deepEqual(edited.clips.map(clipRate),[.5,.5,2,2]);
 assert.deepEqual(p.clips.map(clipRate),[1,1,1,1]);
 assert.deepEqual(edited.clips.map(c=>[c.timelineStartUs,c.durationUs]),p.clips.map(c=>[c.timelineStartUs,c.durationUs]));
 assert.equal(sourceTime(edited.clips[2],2750000),1500000);
 assert.throws(()=>applyTimeline(edited,{kind:'precisePair',ranges:[{...range(second,2),sourceInUs:500000}]}),/超出源素材/);
 const reset=applyTimeline(edited,{kind:'precisePair',ranges:[range(second,1)]});
 assert.deepEqual(reset.clips.slice(2),p.clips.slice(2));
 const trimmed=applyTimeline(edited,{kind:'trim',clipId:first.id,edge:'in',deltaUs:500000});
 assert.equal(trimmed.clips[0].sourceInUs,1240000);
 assert.equal(trimmed.clips[0].sourceInUs+sourceDuration(trimmed.clips[0]),1990000);
 const split=applyTimeline(edited,{kind:'split',clipId:second.id,atUs:2750000});
 assert.deepEqual(split.clips.filter(c=>c.timelineStartUs===2750000).map(c=>[c.sourceInUs,clipRate(c)]),[[1500000,2],[1500000,2]]);
 assert.equal(gestureDelta(edited,edited.clips[2],'out',1000),0);
 const saved=parseProject(JSON.stringify(edited));
 assert.deepEqual(saved.clips,edited.clips);
 const output=path.join(root,'output.mp4'),service=new ExportService({ffmpeg,ffprobe,root:path.join(root,'jobs')},()=>{});
 await service.start(saved,output,{container:'mp4',codec:'h264',quality:'standard',videoMode:'cpu'});await service.settled();
 assert.equal(service.task!.status,'completed',service.task!.message);
 assert.equal(service.task!.durationUs,4000000);
 for(const [time,channel] of [[0,0],[1.5,1],[2.75,1],[3.25,2]]){
  const raw=path.join(root,`video-${time}.rgb`);
  await execute(ffmpeg,['-v','error','-ss',String(time),'-i',output,'-frames:v','1','-vf','scale=2:2','-pix_fmt','rgb24','-f','rawvideo',raw]);
  const rgb=await fs.readFile(raw);
  assert.ok(rgb[channel]>200&&[0,1,2].filter(i=>i!==channel).every(i=>rgb[i]<30),`Wrong frame at ${time}: ${[...rgb.slice(0,3)]}`);
 }
 for(const [time,audible] of [[.12,false],[.65,true],[2.19,true],[2.8,false]] as const){
  const raw=path.join(root,`audio-${time}.f32`);
  await execute(ffmpeg,['-v','error','-ss',String(time),'-i',output,'-t','0.05','-map','0:a:0','-f','f32le',raw]);
  const pcm=await fs.readFile(raw);assert.ok(pcm.length>0);
  let peak=0;for(let i=0;i<pcm.length;i+=4)peak=Math.max(peak,Math.abs(pcm.readFloatLE(i)));
  assert.ok(audible?peak>.05:peak<.01,`Unexpected audio peak at ${time}: ${peak}`);
 }
});
